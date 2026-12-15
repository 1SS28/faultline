import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connectDatabase, type Database } from '../src/db/database.js';
import { RunStore } from '../src/db/store.js';
import { runScenario } from '../src/core/runner.js';
import { scenarios, strategies } from '../src/core/types.js';
import { createApp } from '../src/api/app.js';

let db: Database;
let store: RunStore;
let app: ReturnType<typeof createApp>;
before(async () => {
  db = await connectDatabase({ memory: true });
  store = new RunStore(db);
  await store.migrate();
  app = createApp(store);
});
after(async () => { await app?.close(); await db?.close(); });

test('SQL stores and reconstructs the execution evidence', async () => {
  // as the API would send it: a refund made without a key has none, not an empty one
  const sent = (value: unknown) => JSON.parse(JSON.stringify(value));
  // one with a key on its refund, one with two refunds and no key
  for (const [scenario, strategy] of [['timeout-after-commit', 'resilient'], ['timeout-no-key', 'naive']] as const) {
    const run = await runScenario({ scenario, strategy });
    await store.save(run);
    const saved = (await store.get(run.id))!;
    assert.deepEqual(sent({ ...saved, assertions: [] }), sent({ ...run, assertions: [] }));
    assert.deepEqual(saved.assertions, [...run.assertions].sort((a, b) => a.key.localeCompare(b.key)));
  }
});
test('a database from before billing was removed loses those tables the next time it starts', async () => {
  await db.query('CREATE TABLE billing_accounts (id TEXT)');
  await store.migrate();
  assert.deepEqual((await db.query(`SELECT to_regclass('billing_accounts') AS found`)).rows, [{ found: null }]);
});
test('a child-row failure rolls back the whole run', async () => {
  const run = await runScenario({ scenario: 'baseline', strategy: 'resilient' });
  run.events.push(run.events[0]!); // Duplicate (run_id, sequence) violates the evidence constraint.
  await assert.rejects(() => store.save(run));
  assert.equal(await store.get(run.id), undefined);
});
test('API executes, persists, and retrieves an actual failed run', async () => {
  const response = await app.inject({ method: 'POST', url: '/api/runs', payload: { scenario: 'timeout-after-commit', strategy: 'naive' } });
  assert.equal(response.statusCode, 201);
  const run = response.json();
  assert.equal(run.status, 'failed');
  assert.equal(run.refunds.length, 2);
  const read = await app.inject({ method: 'GET', url: response.headers.location as string });
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.json().events, run.events);
});
test('API rejects unknown scenarios and invalid IDs', async () => {
  assert.equal((await app.inject({ method: 'POST', url: '/api/runs', payload: { scenario: 'arbitrary-code', strategy: 'naive' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/not-a-uuid' })).statusCode, 400);
  const missing = await app.inject({ method: 'GET', url: `/api/runs/${randomUUID()}` });
  assert.deepEqual([missing.statusCode, missing.json()], [404, { error: 'Run not found' }]);
});

test('the API takes a fixture it has and nothing else, on a run or a job, and says what it has', async () => {
  const good = { scenario: 'baseline', strategy: 'naive' };
  for (const url of ['/api/runs', '/api/jobs']) {
    for (const payload of [{}, { scenario: 'baseline' }, { strategy: 'naive' }, { ...good, strategy: 'careful' }, { ...good, scenario: 5 }]) {
      assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 400, `${url} ${JSON.stringify(payload)}`);
    }
    // a body far larger than any fixture request is not read
    assert.equal((await app.inject({ method: 'POST', url, payload: { ...good, padding: 'x'.repeat(17_000) } })).statusCode, 413);
  }
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/scenarios' })).json(), { scenarios, strategies, fixture: true });
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/summary' })).json(), { summary: await store.summary() });
  assert.ok((await store.summary()).length > 0);
});

test('with the database gone the API does not claim to be healthy, and a job it could not queue is an error', async () => {
  const health = await app.inject({ method: 'GET', url: '/health' });
  assert.deepEqual([health.statusCode, health.json()], [200, { status: 'ok', mode: 'local-fixture' }]);
  const gone = async () => { throw new Error('connection refused'); };
  const broken = createApp(new RunStore({ query: gone, transaction: gone, close: async () => {} }));
  try {
    assert.equal((await broken.inject({ method: 'GET', url: '/health' })).statusCode, 500);
    assert.equal((await broken.inject({ method: 'POST', url: '/api/jobs', payload: { scenario: 'baseline', strategy: 'naive' } })).statusCode, 500);
  } finally { await broken.close(); }
});
test('SQL summary reports evidence-based pass rates', async () => {
  const summary = await store.summary();
  const row = summary.find(row => row.agentVersion === 'fixture/naive/v1' && row.scenario === 'timeout-after-commit');
  assert.ok(row);
  assert.equal(row.failures, 1);
  assert.equal(row.passRate, 0);
});
test('API reports regressions from the same query as the CLI', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/regressions' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().regressions, await store.regressions());
});

test('the API lists the last fifty runs, newest first', async () => {
  for (let saved = 0; saved < 51; saved++) await store.save(await runScenario({ scenario: 'baseline', strategy: 'resilient' }));
  const { runs } = (await app.inject({ method: 'GET', url: '/api/runs' })).json() as { runs: Array<{ startedAt: string }> };
  assert.equal(runs.length, 50);
  assert.deepEqual(runs.map(run => run.startedAt), runs.map(run => run.startedAt).sort().reverse());
});
