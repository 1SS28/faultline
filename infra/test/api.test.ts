import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { APIGatewayProxyEvent, SQSEvent } from 'aws-lambda';
import { runScenario } from '../../src/core/runner.js';
import { connectDatabase, type Database } from '../../src/db/database.js';
import { RunStore } from '../../src/db/store.js';
import { deliveryKey, processDelivery } from '../../src/jobs/delivery.js';
import { JobStore } from '../../src/jobs/store.js';
import { createHandler } from '../functions/api.mjs';
import { reuseStores, type Stores } from '../functions/database.mjs';
import { createHandler as createWorker } from '../functions/worker.mjs';

let db: Database;
let jobs: JobStore;
let handler: ReturnType<typeof createHandler>;
let stores: Stores;
before(async () => {
  db = await connectDatabase({ memory: true });
  const runs = new RunStore(db);
  await runs.migrate();
  jobs = new JobStore(db, runs);
  stores = { runs, jobs };
  handler = createHandler(async () => stores);
});
after(async () => { await db?.close(); });

const get = async (resource: string, id?: string) => {
  const response = await handler({ httpMethod: 'GET', resource, path: resource, pathParameters: id ? { id } : null } as unknown as APIGatewayProxyEvent);
  return { status: response.statusCode, body: JSON.parse(response.body) };
};

test('a job is found by the ID POST /jobs returned, with its run', async () => {
  const messageId = crypto.randomUUID();
  await processDelivery(jobs, { scenario: 'timeout-after-commit', strategy: 'resilient' }, messageId);
  const { status, body } = await get('/jobs/{id}', messageId);
  assert.equal(status, 200);
  assert.equal(body.job.status, 'completed');
  assert.equal(body.run.status, 'passed');
  assert.equal((await get('/runs/{id}', body.job.runId)).body.id, body.job.runId);
});

test('a job still in the queue is not found yet', async () => {
  const { status, body } = await get('/jobs/{id}', crypto.randomUUID());
  assert.equal(status, 404);
  assert.match(body.error, /waiting in the queue/);
});

test('lists, the summary and regressions read from the database', async () => {
  assert.ok((await get('/runs')).body.runs.length >= 1);
  assert.ok(Array.isArray((await get('/summary')).body.summary));
  assert.ok(Array.isArray((await get('/regressions')).body.regressions));
});

test('IDs must be UUIDs and unknown routes are 404s', async () => {
  assert.deepEqual(await get('/runs/{id}', 'not-a-uuid'), { status: 400, body: { error: 'The ID must be a UUID' } });
  assert.deepEqual(await get('/nothing'), { status: 404, body: { error: 'Not found' } });
  assert.deepEqual(await get('/runs/{id}', crypto.randomUUID()), { status: 404, body: { error: 'Run not found' } });
  const response = await handler({ httpMethod: 'GET', resource: '/nothing', path: '/nothing', pathParameters: null } as unknown as APIGatewayProxyEvent);
  assert.deepEqual(response.headers, { 'content-type': 'application/json' });
});

test('a job that ended with no run is returned with none', async () => {
  const messageId = crypto.randomUUID();
  const { job } = await jobs.enqueue({ scenario: 'timeout-after-commit', strategy: 'resilient' }, deliveryKey(messageId));
  const claim = await jobs.claim(30_000, job.id);
  await jobs.fail(claim!, 'The fixture crashed', 0);
  const { status, body } = await get('/jobs/{id}', messageId);
  assert.deepEqual([status, body.job.id, body.run], [200, job.id, null]);
});

test('the worker retries only the messages that failed, and logs what became of each', async t => {
  const logged = { log: [] as unknown[], warn: [] as unknown[], error: [] as unknown[] };
  for (const level of ['log', 'warn', 'error'] as const) t.mock.method(console, level, (line: string) => { logged[level].push(JSON.parse(line)); });
  const good = crypto.randomUUID(), bad = crypto.randomUUID(), busy = crypto.randomUUID();
  // another delivery of this message holds the job
  const { job: held } = await jobs.enqueue({ scenario: 'rate-limit', strategy: 'resilient' }, deliveryKey(busy));
  await jobs.claim(30_000, held.id);
  const record = (messageId: string, body: object) => ({ messageId, body: JSON.stringify(body) });
  const worker = createWorker(async () => stores);
  const result = await worker({ Records: [record(bad, { scenario: 'no-such-scenario', strategy: 'naive' }), record(good, { scenario: 'timeout-after-commit', strategy: 'naive' }),
    record(busy, { scenario: 'rate-limit', strategy: 'resilient' })] } as unknown as SQSEvent);

  assert.deepEqual(result, { batchItemFailures: [{ itemIdentifier: bad }, { itemIdentifier: busy }] });
  const job = (await jobs.getByIdempotencyKey(deliveryKey(good)))!;
  assert.deepEqual(logged.log, [{ messageId: good, jobId: job.id, job: 'completed', attempts: 1, runId: job.runId, run: 'failed', failedChecks: ['At most one refund per request', 'Refund total stays within the authorized amount', 'Recoverable scenario completes the requested refund'] }]);
  // one that only has to wait is a warning, and one that can't be run is an error
  assert.deepEqual(logged.warn, [{ messageId: busy, retry: true, error: `Job ${held.id} is running` }]);
  assert.deepEqual(logged.error.map(line => (line as { messageId: string; retry: boolean }).messageId + (line as { retry: boolean }).retry), [`${bad}true`]);
  assert.match((logged.error[0] as { error: string }).error, /^Unsupported scenario or strategy/);

  // a job that used up its attempts is done with: its message is not sent again, and the log says why it ended
  const spent = crypto.randomUUID();
  const { job: failing } = await jobs.enqueue({ scenario: 'baseline', strategy: 'naive' }, deliveryKey(spent));
  for (let attempt = 1; attempt <= 3; attempt++) await jobs.fail((await jobs.claim(30_000, failing.id))!, 'fixture crashed', 0);
  logged.log.length = 0;
  assert.deepEqual(await worker({ Records: [record(spent, { scenario: 'baseline', strategy: 'naive' })] } as unknown as SQSEvent), { batchItemFailures: [] });
  assert.deepEqual(logged.log, [{ messageId: spent, jobId: failing.id, job: 'errored', attempts: 3, error: 'fixture crashed' }]);

  // whatever is thrown, the log gets its text
  logged.error.length = 0;
  const broken = createWorker(async () => ({ ...stores, jobs: { enqueue: async () => { throw 'pool exhausted'; } } as never }));
  await broken({ Records: [record(spent, { scenario: 'baseline', strategy: 'naive' })] } as unknown as SQSEvent);
  assert.deepEqual(logged.error, [{ messageId: spent, retry: true, error: 'pool exhausted' }]);
});

test('the stores are opened once, and again after an opening that failed', async () => {
  let opened = 0;
  const open = reuseStores(async () => { if (++opened === 1) throw new Error('database not ready'); return stores; });
  await assert.rejects(open(), /database not ready/);
  assert.equal(await open(), stores);
  assert.equal(await open(), stores);
  assert.equal(opened, 2);
});

test('a database failure returns a 500 without details, and the details go to the log', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const broken = createHandler(async () => { throw new Error('password authentication failed'); });
  const response = await broken({ httpMethod: 'GET', resource: '/runs', path: '/runs', pathParameters: null } as unknown as APIGatewayProxyEvent);
  assert.equal(response.statusCode, 500);
  assert.equal(response.body, '{"error":"Internal error"}');
  assert.deepEqual(logged.mock.calls.map(call => call.arguments), [['{"path":"/runs","error":"password authentication failed"}']]);
  // whatever is thrown, the log gets its text
  await createHandler(async () => { throw 'pool exhausted'; })({ httpMethod: 'GET', resource: '/runs', path: '/runs', pathParameters: null } as unknown as APIGatewayProxyEvent);
  assert.deepEqual(logged.mock.calls[1]!.arguments, ['{"path":"/runs","error":"pool exhausted"}']);
});

test('the run list goes back fifty runs', async () => {
  for (let saved = 0; saved < 51; saved++) await stores.runs.save(await runScenario({ scenario: 'baseline', strategy: 'resilient' }));
  assert.equal((await get('/runs')).body.runs.length, 50);
});
