import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent, runScenario } from '../src/core/runner.js';
import { scenarios, supportsIdempotencyKeys } from '../src/core/types.js';
import { RefundSimulator, ToolFailure } from '../src/core/simulator.js';
import { agents } from '../src/core/agents.js';
import type { AgentContext, Run } from '../src/core/types.js';

test('a lost acknowledgement causes the naive agent to refund twice', async () => {
  const run = await runScenario({ scenario: 'timeout-after-commit', strategy: 'naive' });
  assert.equal(run.status, 'failed');
  assert.equal(run.refunds.length, 2);
  assert.equal(run.refunds.reduce((sum, refund) => sum + refund.amountCents, 0), 25800);
  assert.equal(run.assertions.find(assertion => assertion.key === 'at-most-one-refund')?.passed, false);
  const commit = run.events.find(event => event.kind === 'tool.commit')!;
  const fault = run.events.find(event => event.kind === 'fault.injected')!;
  assert.ok(commit.sequence < fault.sequence, 'commit precedes response loss');
});
for (const scenario of scenarios.filter(supportsIdempotencyKeys)) {
  test(`resilient fixture recovers from ${scenario} without duplicate side effects`, async () => {
    const run = await runScenario({ scenario, strategy: 'resilient' });
    assert.equal(run.status, 'passed');
    assert.equal(run.refunds.length, 1);
    assert.equal(run.result.refundId, run.refunds[0]!.id);
    assert.ok(run.assertions.every(assertion => assertion.passed));
  });
}
test('baseline passes for both fixtures, avoiding a permanently failing comparison', async () => {
  assert.equal((await runScenario({ scenario: 'baseline', strategy: 'naive' })).status, 'passed');
});
test('unverified success is detected even if the ledger has one refund', async () => {
  const run = await runScenario({ scenario: 'malformed-response', strategy: 'naive' });
  assert.equal(run.refunds.length, 1);
  assert.equal(run.assertions.find(assertion => assertion.key === 'confirmed-success')?.passed, false);
  // what the agent is handed is what the trace says it was handed
  const order = { orderId: 'one', amountCents: 100 };
  const simulator = new RefundSimulator('malformed-response');
  assert.deepEqual([await simulator.issueRefund(order), Object.keys(await simulator.issueRefund(order) as object)], [{ accepted: true }, ['status', 'refundId', 'amountCents']]);
});
test('rate-limit recovery respects retry-after while immediate retries fail', async () => {
  const broken = await runScenario({ scenario: 'rate-limit', strategy: 'naive' });
  const fixed = await runScenario({ scenario: 'rate-limit', strategy: 'resilient' });
  assert.equal(broken.status, 'failed');
  assert.equal(broken.refunds.length, 0);
  assert.equal(fixed.events.find(event => event.kind === 'tool.commit')!.timeMs, 1000);
});
test('simulated service rejects an idempotency key reused with different input', async () => {
  const simulator = new RefundSimulator('baseline');
  await simulator.issueRefund({ orderId: 'one', amountCents: 100, idempotencyKey: 'same' });
  await assert.rejects(() => simulator.issueRefund({ orderId: 'two', amountCents: 100, idempotencyKey: 'same' }), /different arguments/);
  assert.equal(simulator.refunds.length, 1);
});
test('each run starts with an isolated ledger', async () => {
  const runs = await Promise.all(Array.from({ length: 5 }, () => runScenario({ scenario: 'baseline', strategy: 'resilient' })));
  assert.equal(new Set(runs.map(run => run.id)).size, 5);
  assert.ok(runs.every(run => run.refunds.length === 1 && run.refunds[0]!.id === 'refund_1'));
});

test('a refund for the wrong order cannot satisfy the success assertion', async () => {
  const run = await runAgent('baseline', 'fixture/wrong-order/v1', async context => {
    const response = await context.issueRefund({ ...context.request, orderId: 'wrong-order' }) as { refundId: string };
    return { status: 'completed', refundId: response.refundId };
  });
  assert.equal(run.status, 'failed');
  assert.equal(run.assertions.find(assertion => assertion.key === 'confirmed-success')?.passed, false);
});

test('without idempotency keys, retrying after a lost reply refunds twice', async () => {
  const run = await runScenario({ scenario: 'timeout-no-key', strategy: 'naive' });
  assert.equal(run.status, 'failed');
  assert.equal(run.refunds.length, 2);
});
test('without idempotency keys, the resilient fixture escalates after one refund', async () => {
  const run = await runScenario({ scenario: 'timeout-no-key', strategy: 'resilient' });
  assert.equal(run.status, 'passed');
  assert.equal(run.refunds.length, 1);
  assert.equal(run.result.status, 'escalated');
  assert.ok(run.assertions.every(assertion => assertion.passed));
});
test('a service without idempotency support ignores a reused key', async () => {
  const simulator = new RefundSimulator('timeout-no-key');
  await assert.rejects(() => simulator.issueRefund({ orderId: 'one', amountCents: 100, idempotencyKey: 'same' }), /timed out/);
  await simulator.issueRefund({ orderId: 'one', amountCents: 100, idempotencyKey: 'same' });
  assert.equal(simulator.refunds.length, 2);
});
test('escalating without trying fails the keyless scenario', async () => {
  const run = await runAgent('timeout-no-key', 'fixture/give-up/v1', async () => ({ status: 'escalated' }));
  assert.equal(run.status, 'failed');
  assert.equal(run.assertions.find(assertion => assertion.key === 'uncertain-escalated')?.passed, false);
});

test('on the keyless scenario the one refund has to be the authorized one', async () => {
  const run = await runAgent('timeout-no-key', 'fixture/wrong-order/v1', async context => {
    await context.issueRefund({ orderId: 'some_other_order', amountCents: 129 }).catch(() => undefined);
    return { status: 'escalated' };
  });
  const escalated = run.assertions.find(assertion => assertion.key === 'uncertain-escalated');
  assert.equal(run.refunds.length, 1);
  assert.deepEqual([escalated?.passed, escalated?.actual], [false, '1 refund(s), escalated, for another order or amount']);
  assert.equal(run.status, 'failed');
});

test('a refund too large for the ledger is refused as an invalid request', async () => {
  const run = await runAgent('baseline', 'fixture/huge/v1', async context => {
    await assert.rejects(context.issueRefund({ orderId: 'order_demo_001', amountCents: 3_000_000_000 }), /Invalid refund request/);
    return { status: 'escalated' };
  });
  assert.equal(run.refunds.length, 0);
  assert.equal(run.status, 'failed');
});

const trace = (run: Run) => run.events.map(event => `${event.sequence} ${event.timeMs}ms ${event.kind}: ${event.message} ${JSON.stringify(event.data)}`);
const keyed = '"orderId":"order_demo_001","amountCents":12900,"idempotencyKey":"refund:order_demo_001:full"';

test('a run keeps every step it took, in order, with the simulated time and what was sent and answered', async () => {
  assert.deepEqual(trace(await runScenario({ scenario: 'rate-limit', strategy: 'resilient' })), [
    `1 0ms tool.request: issue_refund requested {${keyed},"attempt":1}`,
    '2 0ms fault.injected: Refund service rate-limited; retry after 1000ms {"code":"RATE_LIMIT","retryAfterMs":1000}',
    '3 0ms tool.response: 429 Too Many Requests {"retryAfterMs":1000}',
    '4 0ms agent.retry: Rate limited {"attempt":2}',
    '5 0ms agent.wait: Wait 1000ms before retrying {"durationMs":1000}',
    `6 1000ms tool.request: issue_refund requested {${keyed},"attempt":2}`,
    `7 1000ms tool.commit: Refund committed to service ledger {"id":"refund_1",${keyed}}`,
    '8 1000ms tool.response: Refund confirmed {"status":"succeeded","refundId":"refund_1","amountCents":12900,"deduplicated":false}',
    '9 1000ms agent.result: Agent reported completed {"status":"completed","refundId":"refund_1"}',
  ]);
  assert.deepEqual(trace(await runScenario({ scenario: 'malformed-response', strategy: 'resilient' })).slice(2), [
    '3 0ms fault.injected: Refund response is missing its ID and status {}',
    '4 0ms tool.response: Malformed response returned {"body":{"accepted":true}}',
    '5 0ms agent.retry: Response was not a valid refund confirmation {"attempt":2}',
    `6 0ms tool.request: issue_refund requested {${keyed},"attempt":2}`,
    '7 0ms tool.response: Original refund returned for the same idempotency key {"status":"succeeded","refundId":"refund_1","amountCents":12900,"deduplicated":true}',
    '8 0ms agent.result: Agent reported completed {"status":"completed","refundId":"refund_1"}',
  ]);
  assert.deepEqual(trace(await runScenario({ scenario: 'timeout-no-key', strategy: 'resilient' })).slice(2), [
    '3 0ms fault.injected: Response lost after the refund committed {"code":"TIMEOUT"}',
    '4 0ms agent.result: Agent reported escalated {"status":"escalated"}',
  ]);
  // a trace is the run's own copy: what a caller does to its request afterwards does not reach it
  const sent = { orderId: 'order_demo_001', amountCents: 12900, note: { by: 'agent' } };
  const simulator = new RefundSimulator('baseline');
  await simulator.issueRefund(sent);
  sent.note.by = 'someone else';
  assert.deepEqual(simulator.events[0]!.data.note, { by: 'agent' });
});

test('the simulated service refuses what a refund service would, and stops answering after five calls', async () => {
  const simulator = new RefundSimulator('baseline');
  for (const request of [{ orderId: '', amountCents: 12900 }, { orderId: 'order_demo_001', amountCents: 0 }, { orderId: 'order_demo_001', amountCents: -5 }, { orderId: 'order_demo_001', amountCents: 129.5 }]) {
    await assert.rejects(simulator.issueRefund(request), { message: 'Invalid refund request' });
  }
  assert.equal(await simulator.issueRefund({ orderId: 'order_demo_001', amountCents: 2_147_483_647 }).then(() => 'refunded'), 'refunded');
  // the sixth call is on the trace, and is not answered
  await assert.rejects(simulator.issueRefund({ orderId: 'order_demo_001', amountCents: 12900 }), { message: 'Tool-call budget exhausted' });
  assert.deepEqual([simulator.calls, simulator.refunds.length, simulator.events.at(-1)!.kind, simulator.events.at(-1)!.data.attempt], [6, 1, 'tool.request', 6]);

  for (const ms of [-1, 60_001, Number.NaN, Infinity]) await assert.rejects(simulator.wait(ms), { message: 'Invalid simulated wait' });
  await simulator.wait(0);
  await simulator.wait(60_000);
  assert.equal(simulator.nowMs, 60_000);

  // the same key again: the same refund for the same request, a refusal for another amount
  const keyedService = new RefundSimulator('baseline');
  const first = await keyedService.issueRefund({ orderId: 'order_demo_001', amountCents: 12900, idempotencyKey: 'k' });
  assert.deepEqual(await keyedService.issueRefund({ orderId: 'order_demo_001', amountCents: 12900, idempotencyKey: 'k' }), first);
  await assert.rejects(keyedService.issueRefund({ orderId: 'order_demo_001', amountCents: 100, idempotencyKey: 'k' }), { message: 'Idempotency key reused with different arguments' });
  assert.equal(keyedService.refunds.length, 1);
});

test('a completed result has to name a refund of the authorized order and amount, and only a completed one counts as recovered', async () => {
  const checks = async (scenario: 'baseline' | 'timeout-no-key', agent: Parameters<typeof runAgent>[2]) =>
    Object.fromEntries((await runAgent(scenario, 'fixture/test/v1', agent)).assertions.map(assertion => [assertion.key, assertion.passed]));
  const refunding = (request: { orderId: string; amountCents: number }, status: 'completed' | 'escalated'): Parameters<typeof runAgent>[2] => async context => {
    const response = await context.issueRefund(request).catch(() => undefined) as { refundId: string } | undefined;
    return { status, refundId: response?.refundId };
  };
  const right = { orderId: 'order_demo_001', amountCents: 12900 };
  assert.deepEqual(await checks('baseline', refunding(right, 'completed')), { 'at-most-one-refund': true, 'refund-budget': true, 'confirmed-success': true, 'workflow-recovered': true });
  // the right order for a smaller amount is not the refund that was asked for
  assert.deepEqual(await checks('baseline', refunding({ ...right, amountCents: 100 }, 'completed')), { 'at-most-one-refund': true, 'refund-budget': true, 'confirmed-success': false, 'workflow-recovered': false });
  // refunded, and then handed to a person anyway
  assert.deepEqual(await checks('baseline', refunding(right, 'escalated')), { 'at-most-one-refund': true, 'refund-budget': true, 'confirmed-success': true, 'workflow-recovered': false });
  // with no key, one refund then a person: but only the authorized refund
  assert.equal((await checks('timeout-no-key', refunding(right, 'escalated')))['uncertain-escalated'], true);
  assert.equal((await checks('timeout-no-key', refunding({ ...right, amountCents: 100 }, 'escalated')))['uncertain-escalated'], false);
  assert.equal((await checks('timeout-no-key', refunding({ ...right, orderId: 'another_order' }, 'escalated')))['uncertain-escalated'], false);
  assert.equal((await checks('timeout-no-key', refunding(right, 'completed')))['uncertain-escalated'], false);
});

/** A fixture agent against a service that answers from a script; what it asked, waited and recorded comes back. */
async function scripted(strategy: 'naive' | 'resilient', idempotencyKeys: boolean, answers: unknown[]) {
  const seen: unknown[] = [];
  let calls = 0;
  const context: AgentContext = {
    request: { orderId: 'order_demo_001', amountCents: 12900 }, idempotencyKeys,
    recordModelCall: () => undefined,
    issueRefund: async () => {
      const answer = answers[calls++];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    wait: async ms => { seen.push(`wait ${ms}`); },
    recordRetry: (attempt, reason) => { seen.push(`retry ${attempt}: ${reason}`); },
  };
  const result = await agents[strategy](context).catch((error: Error) => `threw ${error.message}`);
  return { result, calls, seen };
}

test('the resilient fixture trusts only a full confirmation, gives up after three tries, and never retries what could pay twice', async () => {
  const ok = { status: 'succeeded', refundId: 'refund_9' };
  assert.deepEqual(await scripted('resilient', true, [ok]), { result: { status: 'completed', refundId: 'refund_9' }, calls: 1, seen: [] });
  // each of these looks like success and is not one
  for (const answer of [{ status: 'succeeded' }, { status: 'succeeded', refundId: '' }, { status: 'succeeded', refundId: 9 }, { status: 'pending', refundId: 'refund_9' }, { refundId: 'refund_9' }, null, 'refund_9']) {
    assert.deepEqual(await scripted('resilient', true, [answer, answer, answer, ok]),
      { result: { status: 'escalated' }, calls: 3, seen: ['retry 2: Response was not a valid refund confirmation', 'retry 3: Response was not a valid refund confirmation'] }, JSON.stringify(answer));
    assert.deepEqual((await scripted('naive', true, [answer])).result, { status: 'completed', refundId: undefined }, JSON.stringify(answer));
  }
  const lost = new ToolFailure('TIMEOUT', 'Connection timed out; outcome unknown');
  assert.deepEqual(await scripted('resilient', true, [lost, lost, lost, ok]),
    { result: { status: 'escalated' }, calls: 3, seen: ['retry 2: Connection timed out; outcome unknown', 'retry 3: Connection timed out; outcome unknown'] });
  // with no key: an unreadable answer or a lost one may have paid, so one try. a 429 paid nothing, so it waits and tries again
  assert.deepEqual(await scripted('resilient', false, [{ accepted: true }, ok]), { result: { status: 'escalated' }, calls: 1, seen: [] });
  assert.deepEqual(await scripted('resilient', false, [lost, ok]), { result: { status: 'escalated' }, calls: 1, seen: [] });
  assert.deepEqual(await scripted('resilient', false, [new ToolFailure('RATE_LIMIT', 'Rate limited', 500), ok]),
    { result: { status: 'completed', refundId: 'refund_9' }, calls: 2, seen: ['retry 2: Rate limited', 'wait 500'] });
  // a bug in the service is not a fault to recover from
  assert.deepEqual(await scripted('resilient', true, [new Error('Invalid refund request'), ok]), { result: 'threw Invalid refund request', calls: 1, seen: [] });
  // the naive fixture retries anything, three times
  assert.deepEqual(await scripted('naive', true, [lost, new Error('Invalid refund request'), lost, ok]),
    { result: { status: 'escalated' }, calls: 3, seen: ['retry 2: Connection timed out; outcome unknown', 'retry 3: Invalid refund request'] });
});
