import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectDatabase, type Database } from '../src/db/database.js';
import { RunStore } from '../src/db/store.js';
import { JobStore, IdempotencyConflict, LeaseLost } from '../src/jobs/store.js';
import { JobWorker } from '../src/jobs/worker.js';
import type { Claim } from '../src/jobs/types.js';
import type { Run } from '../src/core/types.js';
import { executeFixture } from '../src/jobs/executor.js';
import { runScenario } from '../src/core/runner.js';
import { createApp } from '../src/api/app.js';

let db: Database;
let jobs: JobStore;
let runs: RunStore;
const input = { scenario: 'timeout-after-commit', strategy: 'resilient' } as const;
before(async () => {
  db = await connectDatabase({ memory: true });
  runs = new RunStore(db); await runs.migrate(); jobs = new JobStore(db, runs);
});
beforeEach(async () => { await db.query('TRUNCATE job_attempts, jobs, trace_events, refunds, assertions, runs'); });
after(async () => { await db?.close(); });

test('duplicate submissions share one job; changed input with the same key is rejected', async () => {
  const results = await Promise.all([jobs.enqueue(input, 'request-1'), jobs.enqueue(input, 'request-1')]);
  assert.equal(results[0]!.job.id, results[1]!.job.id);
  assert.equal(results.filter(result => result.created).length, 1);
  await assert.rejects(() => jobs.enqueue({ ...input, strategy: 'naive' }, 'request-1'), IdempotencyConflict);
  assert.equal((await jobs.list()).length, 1);
});
test('only one worker claims an eligible job', async () => {
  await jobs.enqueue(input);
  const claims = await Promise.all([jobs.claim(), jobs.claim(), jobs.claim()]);
  assert.equal(claims.filter(Boolean).length, 1);
  const claimed = claims.find(Boolean)!;
  assert.equal(claimed.job.attempts, 1);
  assert.equal((await jobs.get(claimed.job.id))!.history.length, 1);
});
test('expired workers are replaced, and stale completion cannot create orphan evidence', async () => {
  const { job } = await jobs.enqueue(input);
  const old = (await jobs.claim())!;
  await db.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [job.id]);
  const next = (await jobs.claim())!;
  assert.notEqual(next.token, old.token);
  assert.equal(next.job.attempts, 2);
  const staleRun = await runScenario(input);
  await assert.rejects(() => jobs.complete(old, staleRun), LeaseLost);
  assert.equal(await runs.get(staleRun.id), undefined);
  assert.equal(await jobs.renew(old), false);
  const validRun = await runScenario(input);
  await jobs.complete(next, validRun);
  const saved = (await jobs.get(job.id))!;
  assert.equal(saved.status, 'completed');
  assert.deepEqual(saved.history.map(attempt => attempt.status), ['expired', 'completed']);
  assert.equal(saved.runId, validRun.id);
});
test('completing a job twice stores only one run', async () => {
  const { job } = await jobs.enqueue(input);
  const claim = (await jobs.claim())!;
  await jobs.complete(claim, await runScenario(input));
  await assert.rejects(async () => jobs.complete(claim, await runScenario(input)), LeaseLost);
  assert.equal((await runs.list()).length, 1);
  assert.equal((await jobs.get(job.id))!.status, 'completed');
});
test('result and completed job state roll back together if evidence is invalid', async () => {
  const { job } = await jobs.enqueue(input);
  const claim = (await jobs.claim())!;
  const run = await runScenario(input); run.events.push(run.events[0]!);
  await assert.rejects(() => jobs.complete(claim, run));
  assert.equal(await runs.get(run.id), undefined);
  assert.equal((await jobs.get(job.id))!.status, 'running');
});
test('execution errors retry with a bound and retain every attempt', async () => {
  const { job } = await jobs.enqueue(input);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const claim = (await jobs.claim())!;
    assert.equal(claim.job.attempts, attempt);
    assert.equal(await jobs.fail(claim, `crash ${attempt}`, 0), true);
  }
  assert.equal(await jobs.claim(), undefined);
  const saved = (await jobs.get(job.id))!;
  assert.equal(saved.status, 'errored');
  assert.equal(saved.error, 'crash 3');
  assert.deepEqual(saved.history.map(attempt => attempt.status), ['errored', 'errored', 'errored']);
});
test('backoff prevents immediate retry and an expired final attempt becomes terminal', async () => {
  const { job } = await jobs.enqueue(input);
  const first = (await jobs.claim())!;
  await jobs.fail(first, 'temporary outage', 60_000);
  assert.equal(await jobs.claim(), undefined);
  await db.query("UPDATE jobs SET available_at = now(), max_attempts = 2 WHERE id = $1", [job.id]);
  await jobs.claim();
  await db.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [job.id]);
  assert.equal(await jobs.claim(), undefined);
  const saved = (await jobs.get(job.id))!;
  assert.equal(saved.status, 'errored');
  assert.equal(saved.history[1]!.status, 'expired');
});
test('real worker executes a failed fixture without treating a test failure as infrastructure failure', async () => {
  const { job } = await jobs.enqueue({ ...input, strategy: 'naive' });
  const worker = new JobWorker(jobs);
  assert.equal(await worker.tick(), true);
  const completed = (await jobs.get(job.id))!;
  assert.equal(completed.status, 'completed');
  assert.equal(completed.attempts, 1);
  assert.equal((await runs.get(completed.runId!))!.status, 'failed');
});
test('fixture subprocess has a real wall-clock deadline', async () => {
  await assert.rejects(() => executeFixture(input, new AbortController().signal, 1), { message: 'Execution exceeded 1ms deadline' });
});
test('worker records an execution error and requeues for retry', async () => {
  const { job } = await jobs.enqueue(input);
  const worker = new JobWorker(jobs, async () => { throw new Error('Fixture process crashed'); });
  await worker.tick();
  const result = (await jobs.get(job.id))!;
  assert.equal(result.status, 'queued');
  assert.equal(result.history[0]!.status, 'errored');
  assert.equal(result.history[0]!.error, 'Fixture process crashed');
});
test('job API accepts work without executing it and preserves idempotency', async () => {
  const app = createApp(runs);
  try {
    const request = { method: 'POST' as const, url: '/api/jobs', payload: input, headers: { 'idempotency-key': 'api-job' } };
    const response = await app.inject(request);
    assert.equal(response.statusCode, 202);
    assert.equal(response.json().status, 'queued');
    assert.equal((await runs.list()).length, 0);
    const duplicate = await app.inject(request);
    assert.equal(duplicate.statusCode, 200);
    assert.equal(duplicate.json().id, response.json().id);
    const conflict = await app.inject({ ...request, payload: { ...input, strategy: 'naive' } });
    assert.deepEqual([conflict.statusCode, conflict.json()], [409, { error: 'This idempotency key was already used for a different test configuration.' }]);
    const unknown = await app.inject({ method: 'GET', url: '/api/jobs/00000000-0000-4000-8000-000000000000' });
    assert.deepEqual([unknown.statusCode, unknown.json()], [404, { error: 'Job not found' }]);
    assert.equal((await app.inject({ method: 'GET', url: '/api/jobs/not-a-uuid' })).statusCode, 400);
    const status = await app.inject({ method: 'GET', url: response.headers.location as string });
    assert.equal(status.statusCode, 200);
    assert.deepEqual(status.json().history, []);
    // a key is a short plain token: anything else is turned away before it is stored
    for (const key of ['two words', 'k'.repeat(129)]) assert.equal((await app.inject({ ...request, headers: { 'idempotency-key': key } })).statusCode, 400, key);
    assert.equal((await app.inject({ ...request, headers: { 'idempotency-key': 'k'.repeat(128) } })).statusCode, 202);
  } finally { await app.close(); }
});
test('queued jobs survive closing and reopening disk-backed PostgreSQL', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'faultline-jobs-'));
  let disk: Database | undefined;
  try {
    disk = await connectDatabase({ directory });
    await new RunStore(disk).migrate();
    const { job } = await new JobStore(disk).enqueue(input);
    await disk.close(); disk = undefined;
    disk = await connectDatabase({ directory });
    const recovered = new JobStore(disk);
    assert.equal((await recovered.get(job.id))!.status, 'queued');
    assert.equal((await recovered.claim())!.job.id, job.id);
  } finally { await disk?.close(); await rm(directory, { recursive: true, force: true }); }
});

test('the fixture subprocess runs only the built-in fixtures, and stops when its worker does', async () => {
  const run = await executeFixture(input, new AbortController().signal);
  assert.deepEqual([run.scenario, run.status], ['timeout-after-commit', 'passed']);
  // what the message names is looked up, never run
  for (const unknown of [{ ...input, scenario: 'rm -rf' }, { ...input, strategy: '../../evil.js' }]) {
    await assert.rejects(executeFixture(unknown as never, new AbortController().signal), { message: 'Unsupported fixture' });
  }
  const gone = new AbortController();
  gone.abort();
  await assert.rejects(executeFixture(input, gone.signal), { name: 'AbortError' });
});

test('a fixture process sees none of the worker\'s secrets and has a small heap, is killed for good when the worker lets go, and is reported when it dies', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'faultline-child-'));
  const note = join(folder, 'note');
  /** Runs the fixture process with `code` loaded into it first: a child takes its parent's node flags. */
  const loadedWith = (code: string, signal = new AbortController().signal, job = input) => {
    const file = join(folder, `${randomUUID()}.cjs`);
    writeFileSync(file, `const note = ${JSON.stringify(note)}; ${code}`);
    process.execArgv.push('--require', file);
    try { return executeFixture(job, signal); } finally { process.execArgv.splice(-2); }
  };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** Whether the process is gone within two seconds: long before the deadline that would kill it anyway. */
  const gone = async (pid: number) => {
    for (let waited = 0; alive(pid) && waited < 100; waited++) await new Promise(resolve => setTimeout(resolve, 20));
    return !alive(pid);
  };
  const saysItsPid = `require('fs').writeFileSync(note, String(process.pid))`;
  process.env.FAULTLINE_TEST_SECRET = 'postgres://user:password@host/db';
  let stuck: number | undefined;
  try {
    const run = await loadedWith(`require('fs').writeFileSync(note, JSON.stringify({ pid: process.pid, names: Object.keys(process.env), heap: require('v8').getHeapStatistics().heap_size_limit }))`);
    assert.equal(run.status, 'passed');
    const { pid, names, heap } = JSON.parse(readFileSync(note, 'utf8')) as { pid: number; names: string[]; heap: number };
    // once it has answered it leaves by itself, with a result or with an error
    assert.equal(await gone(pid), true);
    await assert.rejects(loadedWith(saysItsPid, undefined, { ...input, scenario: 'rm -rf' } as never), { message: 'Unsupported fixture' });
    assert.equal(await gone(Number(readFileSync(note, 'utf8'))), true);
    assert.deepEqual(['FAULTLINE_TEST_SECRET', 'PATH', 'HOME'].filter(name => names.includes(name)), []);
    // 128MB of old space and a little for the young: far under what node takes by default
    assert.ok(heap < 256 * 2 ** 20, String(heap));

    // stuck, and deaf to a polite request to stop
    const leaving = new AbortController();
    writeFileSync(note, '');
    const hung = loadedWith(`process.on('SIGTERM', () => {}); ${saysItsPid}; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)`, leaving.signal);
    while (!(stuck = Number(readFileSync(note, 'utf8')))) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(alive(stuck), true);
    leaving.abort();
    await assert.rejects(hung, { name: 'AbortError' });
    assert.equal(await gone(stuck), true);

    await assert.rejects(loadedWith('process.exit(3)'), { message: 'Fixture process exited without a result (3)' });
    await assert.rejects(loadedWith(`process.kill(process.pid, 'SIGTERM')`), { message: 'Fixture process exited without a result (SIGTERM)' });
  } finally {
    delete process.env.FAULTLINE_TEST_SECRET;
    if (stuck) try { process.kill(stuck, 'SIGKILL'); } catch { /* gone, as it should be */ }
    await rm(folder, { recursive: true, force: true });
  }
});

// a store that records what the worker asks of it, and answers a renewal however the test says
function fakeStore(renewed: () => Promise<boolean> = async () => true) {
  const asked: unknown[][] = [];
  const store = {
    renew: async () => { asked.push(['renew']); return renewed(); },
    complete: async (_: Claim, run: Run) => { asked.push(['complete', run.id]); },
    fail: async (_: Claim, message: string, backoffMs: number) => { asked.push(['fail', message, backoffMs]); },
  };
  return { store: store as never as JobStore, asked };
}
const claimOf = (attempts: number): Claim => ({ token: 'lease', job: { ...input, id: 'job', status: 'running', attempts, maxAttempts: 12, createdAt: '', updatedAt: '', runId: null, error: null } });
const turn = () => new Promise(resolve => setImmediate(resolve));

test('a worker keeps its lease while a job runs, and records nothing once the lease is lost', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const result = { id: 'run-1' } as Run;
  /** Runs one job whose execution ends when `finish` is called, with the lease renewed as `renewed` says. */
  const working = (renewed?: () => Promise<boolean>) => {
    let finish!: () => void, signal!: AbortSignal;
    const { store, asked } = fakeStore(renewed);
    const done = new JobWorker(store, (_, given) => { signal = given; return new Promise<Run>(resolve => { finish = () => resolve(result); }); }).process(claimOf(1));
    return { asked, done, finish: () => finish(), aborted: () => signal.aborted };
  };

  // renewed every five seconds, and the run is stored
  const kept = working();
  t.mock.timers.tick(4999);
  assert.deepEqual(kept.asked, []);
  t.mock.timers.tick(1);
  await turn();
  t.mock.timers.tick(5000);
  await turn();
  kept.finish();
  await kept.done;
  assert.deepEqual([kept.asked, kept.aborted()], [[['renew'], ['renew'], ['complete', 'run-1']], false]);
  // no renewal after the job is done
  t.mock.timers.tick(5000);
  assert.equal(kept.asked.length, 3);

  // the lease went to another worker, or the database could not be asked: the execution is told, and its run is dropped
  for (const renewed of [async () => false, async () => { throw new Error('connection lost'); }]) {
    const lost = working(renewed);
    t.mock.timers.tick(5000);
    await turn();
    assert.equal(lost.aborted(), true);
    lost.finish();
    await lost.done;
    assert.deepEqual(lost.asked, [['renew']]);
  }

  // an execution that fails because it was told to stop is not a failed attempt
  const told = fakeStore(async () => false);
  const stopped = new JobWorker(told.store, (_, signal) => new Promise<Run>((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('stopped'))); })).process(claimOf(1));
  t.mock.timers.tick(5000);
  await stopped;
  assert.deepEqual(told.asked, [['renew']]);

  // a renewal that is slow is not asked again on top of itself, and has to land before the run is stored
  let answer!: (owned: boolean) => void;
  const slow = working(() => new Promise<boolean>(resolve => { answer = resolve; }));
  t.mock.timers.tick(5000);
  t.mock.timers.tick(5000);
  slow.finish();
  await turn();
  assert.deepEqual(slow.asked, [['renew']]);
  answer(false);
  await slow.done;
  assert.deepEqual(slow.asked, [['renew']]);
});

test('a failed execution is retried later and later, up to half a minute apart', async () => {
  const failing = async (attempts: number, thrown: unknown) => {
    const { store, asked } = fakeStore();
    await new JobWorker(store, async () => { throw thrown; }).process(claimOf(attempts));
    return asked;
  };
  assert.deepEqual(await failing(1, new Error('Fixture process crashed')), [['fail', 'Fixture process crashed', 1000]]);
  assert.deepEqual(await failing(3, new Error('Fixture process crashed')), [['fail', 'Fixture process crashed', 4000]]);
  assert.deepEqual(await failing(9, 'thrown as text'), [['fail', 'Execution failed', 30_000]]);
});

test('a started worker takes the next job at once, rests when there is none, backs off after an error, and stops when told', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const errors: unknown[] = [];
  let claims = 0;
  const answers: Array<() => Claim | null> = [() => claimOf(1), () => null, () => { throw new Error('database is down'); }, () => null, () => null];
  const { store } = fakeStore();
  Object.assign(store, { claim: async () => answers[claims++]!() });
  const worker = new JobWorker(store, async () => ({ id: 'run-1' }) as Run, error => errors.push(error));
  const after = async (ms: number) => { t.mock.timers.tick(ms); await turn(); return claims; };

  worker.start();
  // started twice is started once
  worker.start();
  assert.equal(await after(0), 1);
  // it worked, so it looks again at once. nothing there, so a quarter of a second
  assert.equal(await after(0), 2);
  assert.deepEqual([await after(249), await after(1)], [2, 3]);
  // the claim failed: said, and a second before the next
  assert.deepEqual(errors.map(String), ['Error: database is down']);
  assert.deepEqual([await after(999), await after(1)], [3, 4]);
  await worker.stop();
  assert.equal(await after(10_000), 4);
  // and it can be started again
  worker.start();
  assert.equal(await after(0), 5);
  await worker.stop();
});

test('stopping a worker waits for the job in hand and looks for no other, and a worker left to itself says what went wrong', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let claims = 0, finish!: () => void, stopped = false;
  const { store, asked } = fakeStore();
  Object.assign(store, { claim: async () => { claims++; return claimOf(1); } });
  const worker = new JobWorker(store, () => new Promise<Run>(resolve => { finish = () => resolve({ id: 'run-1' } as Run); }));
  worker.start();
  t.mock.timers.tick(0);
  await turn();
  const stopping = worker.stop().then(() => { stopped = true; });
  await turn();
  assert.deepEqual([stopped, asked], [false, []]);
  finish();
  await stopping;
  t.mock.timers.tick(10_000);
  await turn();
  assert.deepEqual([claims, asked], [1, [['complete', 'run-1']]]);

  const said = t.mock.method(console, 'error', () => {});
  const down = new Error('database is down');
  Object.assign(store, { claim: async () => { throw down; } });
  const alone = new JobWorker(store);
  alone.start();
  t.mock.timers.tick(0);
  await turn();
  assert.deepEqual(said.mock.calls.map(call => call.arguments), [['Worker error:', down]]);
  // the failed look is over: stopping has nothing to wait for and nothing to throw
  await alone.stop();
});

test('a job reads back as plain values, and an error too long to keep is cut', async () => {
  const stamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
  const { job } = await jobs.enqueue(input);
  assert.match(job.createdAt, stamp);
  assert.match(job.updatedAt, stamp);
  const first = (await jobs.claim())!;
  const running = (await jobs.get(job.id))!;
  assert.deepEqual(running.history.map(attempt => [attempt.attempt, attempt.status, attempt.finishedAt, attempt.error]), [[1, 'running', null, null]]);
  assert.match(running.history[0]!.startedAt, stamp);
  assert.equal(await jobs.fail(first, 'x'.repeat(3000), 0), true);
  assert.equal((await jobs.get(job.id))!.error!.length, 2000);
  await jobs.claim();
  const retried = (await jobs.get(job.id))!;
  assert.deepEqual(retried.history.map(attempt => [attempt.attempt, attempt.status, attempt.error?.length]), [[1, 'errored', 2000], [2, 'running', undefined]]);
  assert.match(retried.history[0]!.finishedAt!, stamp);
  // the times are the stored ones, whenever they are read
  await new Promise(resolve => setTimeout(resolve, 20));
  const later = (await jobs.get(job.id))!;
  assert.deepEqual([later.createdAt, later.history], [job.createdAt, retried.history]);
  assert.ok(later.updatedAt > job.updatedAt && later.updatedAt === retried.updatedAt);
});

test('the store refuses a lease it could not keep, a key reused for another scenario, and a result for another job', async () => {
  for (const lease of [99, 300_001, 1500.5]) await assert.rejects(jobs.claim(lease), { message: 'Invalid lease duration' });
  assert.deepEqual([await jobs.claim(100), await jobs.claim(300_000)], [undefined, undefined]);

  const { job } = await jobs.enqueue(input, 'request-2');
  await assert.rejects(jobs.enqueue({ ...input, scenario: 'baseline' }, 'request-2'),
    (error: Error) => error instanceof IdempotencyConflict && error.message === 'This idempotency key was already used for a different test configuration.');

  const claim = (await jobs.claim())!;
  for (const other of [{ ...input, scenario: 'baseline' }, { ...input, strategy: 'naive' }] as const) {
    await assert.rejects(jobs.complete(claim, await runScenario(other)), { message: 'Execution result does not match the claimed job' });
  }
  assert.deepEqual([(await jobs.get(job.id))!.status, (await runs.list()).length], ['running', 0]);
});

test('a worker whose lease went to another can neither fail nor complete the job', async () => {
  const { job } = await jobs.enqueue(input);
  const stale = (await jobs.claim())!;
  await db.query(`UPDATE jobs SET lease_until = now() - interval '1 second'`);
  const current = (await jobs.claim())!;
  assert.equal(await jobs.fail(stale, 'too late'), false);
  await assert.rejects(jobs.complete(stale, await runScenario(input)), (error: Error) => error instanceof LeaseLost && error.message === 'Worker no longer owns this job');
  // the first attempt stays as the lease left it
  assert.deepEqual((await jobs.get(job.id))!.history.map(attempt => [attempt.attempt, attempt.status, attempt.error]), [[1, 'expired', 'Worker lease expired'], [2, 'running', null]]);
  assert.equal(await jobs.renew(stale), false);
  assert.equal(await jobs.renew(current), true);
});

test('the separate worker says it needs a PostgreSQL address, and starts nothing without one', () => {
  const started = spawnSync(process.execPath, ['--import', 'tsx', 'src/jobs/main.ts'], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: '' } });
  assert.equal(started.status, 1);
  assert.match(started.stderr, /A separate worker requires DATABASE_URL\. Embedded mode runs its worker inside the API process\./);
  assert.equal(started.stdout, '');
});
