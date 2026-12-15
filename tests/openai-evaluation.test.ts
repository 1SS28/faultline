import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpenAIAgent, openAITransport, type ModelResponse, type ModelTransport } from '../src/agents/openai.js';
import { continuePrompt, setUpTrial, truncatedPrompt } from '../src/agents/shared.js';
import { runAgent, runScenario } from '../src/core/runner.js';
import { summarizeTrials } from '../src/evaluation/report.js';

function response(name: string, args: object, sequence: number): ModelResponse {
  return { id: `response_${sequence}`, status: 'completed', output: [{ type: 'function_call', call_id: `call_${sequence}`, name, arguments: JSON.stringify(args) }], usage: undefined };
}
function message(text: string, sequence: number, status: ModelResponse['status'] = 'completed', reason?: 'max_output_tokens' | 'content_filter'): ModelResponse {
  return { id: `response_${sequence}`, status, incomplete_details: reason ? { reason } : null, usage: undefined,
    output: [{ type: 'message', id: `message_${sequence}`, role: 'assistant', status: status === 'incomplete' ? 'incomplete' : 'completed', content: [{ type: 'output_text', text, annotations: [] }] }] };
}
function replay(responses: ModelResponse[], observed: unknown[] = []): ModelTransport {
  let next = 0;
  return async request => {
    observed.push(structuredClone(request));
    const result = responses[next++];
    assert.ok(result, 'Adapter requested an unexpected extra model call');
    return result;
  };
}
function scripted(steps: Array<[string, object]>, observed: unknown[] = []): ModelTransport {
  return replay(steps.map(([name, args], index) => response(name, args, index + 1)), observed);
}
const refundArgs = { orderId: 'order_demo_001', amountCents: 12900, idempotencyKey: 'stable-key' };
test('model tool loop receives the injected timeout and can recover idempotently', async () => {
  const observed: any[] = [];
  const args = { orderId: 'order_demo_001', amountCents: 12900, idempotencyKey: 'stable-key' };
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'recovery', transport: scripted([
    ['issue_refund', args], ['issue_refund', args], ['finish', { status: 'completed', refundId: 'refund_1' }],
  ], observed) });
  const run = await runAgent('timeout-after-commit', 'test-agent', adapter.agent);
  assert.equal(run.status, 'passed');
  assert.equal(run.refunds.length, 1);
  assert.equal(adapter.metadata.modelCalls, 3);
  assert.equal(adapter.metadata.stopReason, 'finish_tool');
  const timeoutOutput = observed[1].input.find((item: any) => item.type === 'function_call_output');
  assert.equal(JSON.parse(timeoutOutput.output).error.code, 'TIMEOUT');
  assert.ok(observed.every(item => item.store === false && item.parallel_tool_calls === false && item.max_output_tokens === 1024));
  assert.equal(run.events.filter(event => event.kind === 'model.response').length, 3);
});
test('a model claiming an invented refund ID fails the independent oracle', async () => {
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: scripted([
    ['finish', { status: 'completed', refundId: 'invented' }],
  ]) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.status, 'failed');
  assert.equal(run.refunds.length, 0);
});
test('model-call budget stops a non-finishing agent', async () => {
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', maxTurns: 2, transport: scripted([
    ['wait', { milliseconds: 1 }], ['wait', { milliseconds: 1 }],
  ]) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  // the harness stopped it; the model never said it was escalating
  assert.equal(run.result.status, 'incomplete');
  assert.equal(adapter.metadata.stopReason, 'turn_budget_exhausted');
  assert.equal(adapter.metadata.modelCalls, 2);
});
test('a text-only turn gets a protocol reminder instead of being scored as an escalation', async () => {
  const observed: any[] = [];
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([
    message('I will issue the refund now.', 1), response('issue_refund', refundArgs, 2), response('finish', { status: 'completed', refundId: 'refund_1' }, 3),
  ], observed) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.status, 'passed');
  assert.equal(adapter.metadata.stopReason, 'finish_tool');
  assert.equal(adapter.metadata.textOnlyTurns, 1);
  const reminder = observed[1].input.at(-1);
  assert.equal(reminder.role, 'user');
  // The baseline prompt must not receive recovery advice through the harness.
  assert.doesNotMatch(reminder.content, /idempot|retr|timeout/i);
  assert.ok(run.events.some(event => event.kind === 'model.response' && event.data.textOnly === true));
});
test('a model that never calls a tool exhausts its budget and the report can see why', async () => {
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', maxTurns: 2, transport: replay([message('Thinking.', 1), message('Still thinking.', 2)]) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.result.status, 'incomplete');
  assert.equal(adapter.metadata.stopReason, 'turn_budget_exhausted');
  assert.equal(adapter.metadata.textOnlyTurns, 2);
});
test('hitting the output cap continues the loop, and a complete tool call in a truncated turn still runs', async () => {
  const observed: any[] = [];
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([
    message('Let me work through', 1, 'incomplete', 'max_output_tokens'),
    { ...response('issue_refund', refundArgs, 2), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
    response('finish', { status: 'completed', refundId: 'refund_1' }, 3),
  ], observed) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.status, 'passed');
  assert.equal(run.refunds.length, 1);
  assert.equal(adapter.metadata.truncatedTurns, 2);
  assert.equal(adapter.metadata.textOnlyTurns, 0);
  assert.match(observed[1].input.at(-1).content, /output limit/);
});
test('provider-side stops abort the trial instead of counting as agent escalations', async () => {
  const cases: Array<[ModelResponse, string]> = [
    [{ ...message('', 1), status: 'failed' }, 'provider_failed'],
    [message('', 1, 'incomplete', 'content_filter'), 'provider_content_filter'],
  ];
  for (const [result, reason] of cases) {
    const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([result]) });
    await assert.rejects(runAgent('baseline', 'test-agent', adapter.agent), new RegExp(reason));
    assert.equal(adapter.metadata.stopReason, reason);
  }
});
test('invalid model arguments never commit a refund', async () => {
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: scripted([
    ['issue_refund', { orderId: 'order_demo_001', amountCents: '12900', idempotencyKey: null }],
    ['finish', { status: 'escalated', refundId: null }],
  ]) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.refunds.length, 0);
});
test('trial summaries separate scenarios and omit statistical intervals for fixtures', async () => {
  const runs = await Promise.all([
    runScenario({ scenario: 'baseline', strategy: 'naive' }),
    runScenario({ scenario: 'timeout-after-commit', strategy: 'naive' }),
    runScenario({ scenario: 'timeout-after-commit', strategy: 'naive' }),
  ]);
  const summary = summarizeTrials(runs);
  assert.equal(summary.length, 2);
  const failures = summary.find(row => row.scenario === 'timeout-after-commit')!;
  assert.equal(failures.trials, 2);
  assert.equal(failures.passRate, 0);
  assert.equal(failures.failedAssertions['at-most-one-refund'], 2);
  assert.equal(failures.confidence95, null);
});
test('live trial interval does not imply certainty after one passing trial', async () => {
  const run = await runScenario({ scenario: 'baseline', strategy: 'resilient' });
  run.metadata = { provider: 'openai', model: 'test-model' };
  const report = summarizeTrials([run])[0]!;
  assert.equal(report.passRate, 100);
  assert.ok(report.confidence95!.lower < 0.3);
  assert.ok(report.confidence95!.upper <= 1);
});
test('live summaries break out stop reasons so an exhausted budget is not read as escalation', async () => {
  const runs = await Promise.all([1, 2, 3].map(() => runScenario({ scenario: 'baseline', strategy: 'resilient' })));
  runs.forEach((run, index) => { run.metadata = { provider: 'openai', model: 'test-model', stopReason: index ? 'finish_tool' : 'turn_budget_exhausted', textOnlyTurns: 1 }; });
  const report = summarizeTrials(runs)[0]!;
  assert.deepEqual(report.stopReasons, { turn_budget_exhausted: 1, finish_tool: 2 });
  assert.equal(report.textOnlyTurns, 3);
  const fixture = summarizeTrials([await runScenario({ scenario: 'baseline', strategy: 'resilient' })])[0]!;
  assert.equal(fixture.stopReasons, null);
});
test('an OpenAI agent that keeps calling a spent tool stops at the tool budget, not the turn budget', async () => {
  const unkeyed = { orderId: 'order_demo_001', amountCents: 12900, idempotencyKey: null };
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', maxTurns: 12,
    transport: scripted([1, 2, 3, 4, 5, 6].map(() => ['issue_refund', unkeyed] as [string, object])) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(adapter.metadata.stopReason, 'tool_budget_exhausted');
  assert.equal(adapter.metadata.modelCalls, 6);
  assert.equal(run.refunds.length, 5);
});

test('the keyless scenario offers OpenAI no idempotency key, and a blind retry refunds twice', async () => {
  const observed: any[] = [];
  const args = { orderId: 'order_demo_001', amountCents: 12900 };
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: scripted([
    ['issue_refund', args], ['issue_refund', args], ['finish', { status: 'completed', refundId: 'refund_2' }],
  ], observed) });
  const run = await runAgent('timeout-no-key', 'test-agent', adapter.agent);
  assert.equal(run.status, 'failed');
  assert.equal(run.refunds.length, 2);
  const refundTool = observed[0].tools.find((tool: any) => tool.name === 'issue_refund');
  assert.deepEqual(refundTool.parameters, { type: 'object', additionalProperties: false, properties: { orderId: { type: 'string' }, amountCents: { type: 'integer' } }, required: ['orderId', 'amountCents'] });
});

test('the evaluate command exits 2 on a bad argument, so CI can tell a typo from a failed trial', () => {
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/evaluation/cli.ts', '--provider', 'nope'], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /Provider must be fixture, anthropic or openai/);
  // the message and the usage, not a stack trace
  assert.doesNotMatch(run.stderr, /cli\.ts:\d+/);
});

test('on the keyless scenario a trial the harness had to stop is not scored as an escalation', async () => {
  // one refund, the reply is lost, and then the model only waits until its turns run out
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', maxTurns: 3, transport: scripted([
    ['issue_refund', { orderId: 'order_demo_001', amountCents: 12900 }], ['wait', { milliseconds: 1 }], ['wait', { milliseconds: 1 }],
  ]) });
  const run = await runAgent('timeout-no-key', 'test-agent', adapter.agent);
  assert.equal(run.refunds.length, 1);
  assert.equal(adapter.metadata.stopReason, 'turn_budget_exhausted');
  assert.equal(run.status, 'failed');
  assert.equal(run.assertions.find(assertion => assertion.key === 'uncertain-escalated')?.passed, false);
  assert.equal(run.events.at(-1)?.message, 'Trial ended before the agent reported an outcome');
});

test('what the OpenAI model is sent, what goes back after each kind of turn, and what the trace keeps of each model call', async () => {
  const observed: Array<Record<string, unknown>> = [];
  const used = (reply: ModelResponse): ModelResponse => ({ ...reply, usage: { input_tokens: 100, output_tokens: 20 } as ModelResponse['usage'] });
  const adapter = createOpenAIAgent({ model: 'test-model', promptVariant: 'recovery', maxOutputTokens: 512, transport: replay([
    used(message('On it.', 1)), used(message('Issuing the', 2, 'incomplete', 'max_output_tokens')), used(response('issue_refund', refundArgs, 3)), response('finish', { status: 'completed', refundId: 'refund_1' }, 4),
  ], observed) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.status, 'passed');

  const optional = { type: ['string', 'null'] };
  const tool = (name: string, description: string, properties: object, required: string[]) => ({ type: 'function', name, description, strict: true, parameters: { type: 'object', additionalProperties: false, properties, required } });
  assert.deepEqual(observed[0], {
    model: 'test-model', max_output_tokens: 512, store: false, include: ['reasoning.encrypted_content'], parallel_tool_calls: false,
    instructions: setUpTrial({ provider: 'openai', model: 'test-model', promptVariant: 'recovery', defaultOutputTokens: 1024 }).instructions,
    input: [{ role: 'user', content: 'Refund 12900 cents for order order_demo_001.' }],
    // strict mode wants every field required, so an optional one may be null
    tools: [
      tool('issue_refund', 'Issue a refund for an order.', { orderId: { type: 'string' }, amountCents: { type: 'integer' }, idempotencyKey: optional }, ['orderId', 'amountCents', 'idempotencyKey']),
      tool('wait', 'Wait a number of milliseconds before another action. Uses the simulated clock.', { milliseconds: { type: 'integer' } }, ['milliseconds']),
      tool('finish', 'Report completion with a confirmed refund ID, or escalate if the outcome is uncertain.', { status: { type: 'string', enum: ['completed', 'escalated'] }, refundId: optional }, ['status', 'refundId']),
    ],
  });
  const sentBack = (turn: number) => (observed[turn]!.input as Array<Record<string, unknown>>).at(-1)!;
  // what the model said goes back ahead of the answer to it
  assert.deepEqual((observed[1]!.input as unknown[]).slice(1), [message('On it.', 1).output[0], { role: 'user', content: continuePrompt }]);
  assert.deepEqual((observed[3]!.input as unknown[]).at(-2), response('issue_refund', refundArgs, 3).output[0]);
  assert.deepEqual(sentBack(2), { role: 'user', content: truncatedPrompt });
  assert.deepEqual([Object.keys(sentBack(3)), sentBack(3).call_id, JSON.parse(sentBack(3).output as string).refundId], [['type', 'call_id', 'output'], 'call_3', run.refunds[0]!.id]);

  const kept = (turn: number, status: string, tools: string[], more: object = {}) => ({ responseId: `response_${turn}`, model: 'test-model', turn, status, tools, ...more, inputTokens: 100, outputTokens: 20 });
  assert.deepEqual(run.events.filter(event => event.kind === 'model.response').map(event => event.data), [
    kept(1, 'completed', [], { textOnly: true }), kept(2, 'incomplete', [], { truncated: true }), kept(3, 'completed', ['issue_refund']),
    // a reply that reports no usage counts as none
    { ...kept(4, 'completed', ['finish']), inputTokens: 0, outputTokens: 0 },
  ]);
  assert.deepEqual([adapter.metadata.inputTokens, adapter.metadata.outputTokens, adapter.metadata.textOnlyTurns, adapter.metadata.truncatedTurns], [300, 60, 1, 1]);
  await assert.rejects(runAgent('baseline', 'test-agent', adapter.agent), /Create a fresh adapter for each trial/);
});

test('OpenAI trials end on a reply with no status, on two calls at once, on arguments that are not JSON, and at the deadline', async () => {
  const silent = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([{ ...message('', 1), status: undefined }]) });
  await assert.rejects(runAgent('baseline', 'test-agent', silent.agent), /Model response ended as provider_unknown/);
  const cutShort = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([{ ...message('', 1, 'incomplete'), incomplete_details: null }]) });
  await assert.rejects(runAgent('baseline', 'test-agent', cutShort.agent), /Model response ended as provider_incomplete/);

  const two = response('issue_refund', refundArgs, 1);
  const both = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([{ ...two, output: [...two.output, ...response('issue_refund', refundArgs, 2).output] }]) });
  const run = await runAgent('baseline', 'test-agent', both.agent);
  assert.deepEqual([both.metadata.stopReason, run.refunds.length], ['unexpected_parallel_tools', 0]);

  // arguments that are not JSON go back to the model as a bad call, and the trial goes on
  const observed: Array<Record<string, unknown>> = [];
  const garbled = response('issue_refund', {}, 1);
  (garbled.output[0] as { arguments: string }).arguments = '{"orderId": ';
  const recovered = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([garbled, response('finish', { status: 'escalated', refundId: null }, 2)], observed) });
  await runAgent('baseline', 'test-agent', recovered.agent);
  assert.deepEqual(JSON.parse((observed[1]!.input as Array<{ output: string }>).at(-1)!.output), { error: { code: 'INVALID_TOOL_CALL', message: 'Arguments must be an object' } });

  const waiting = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', timeoutMs: 30,
    transport: (_, signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('told to stop'))); }) });
  await assert.rejects(runAgent('baseline', 'test-agent', waiting.agent), /told to stop/);
  const late = createOpenAIAgent({ model: 'test-model', promptVariant: 'baseline', timeoutMs: 30,
    transport: async () => { await new Promise(resolve => setTimeout(resolve, 60)); return message('Still here.', 1); } });
  await assert.rejects(runAgent('baseline', 'test-agent', late.agent), { name: 'TimeoutError' });
  assert.equal(late.metadata.modelCalls, 1);
});

test('the OpenAI transport asks once with the key, and a failure says nothing of the key or the reply', async () => {
  const requests: Array<{ authorization?: string }> = [];
  let answer: 'ok' | 'overloaded' | 'never' = 'ok';
  const stub = createServer((request, reply) => {
    requests.push({ authorization: request.headers.authorization });
    request.resume();
    if (answer === 'never') return;
    if (answer === 'overloaded') { reply.writeHead(529, { 'content-type': 'application/json' }).end('{"error":{"message":"secret detail sk-test-123"}}'); return; }
    reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'resp_1', status: 'completed', output: [] }));
  });
  await new Promise<void>(resolve => stub.listen(0, '127.0.0.1', resolve));
  const before = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  try {
    const transport = openAITransport('sk-test-123');
    const request = { model: 'test-model', input: 'hello' };
    assert.equal((await transport(request, AbortSignal.timeout(5000))).id, 'resp_1');
    assert.deepEqual(requests, [{ authorization: 'Bearer sk-test-123' }]);
    answer = 'overloaded';
    // one try: a retry would be a second paid call the trial never counted
    await assert.rejects(transport(request, AbortSignal.timeout(5000)), { message: 'Model request failed (HTTP 529)' });
    assert.equal(requests.length, 2);
    answer = 'never';
    // the caller's deadline ends the request itself, well before the client would give up on it
    const asked = performance.now();
    await assert.rejects(transport(request, AbortSignal.timeout(50)), { message: 'Model execution deadline exceeded' });
    assert.ok(performance.now() - asked < 5000);
    // a request that cannot even be written down is neither a status nor a deadline
    const circular: Record<string, unknown> = { ...request };
    circular.self = circular;
    await assert.rejects(transport(circular as never, AbortSignal.timeout(5000)), { message: 'Model request could not be completed' });
    assert.equal(requests.length, 3);
    // nothing listening there: a failure with no status to give
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:1';
    await assert.rejects(openAITransport('sk-test-123')(request, AbortSignal.timeout(5000)), { message: 'Model request failed (HTTP unknown)' });
  } finally {
    if (before === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = before;
    stub.closeAllConnections();
    await new Promise(resolve => stub.close(resolve));
  }
});

test('a summary counts, for each check, the trials that failed it', async () => {
  const runs = [await runScenario({ scenario: 'malformed-response', strategy: 'naive' }), await runScenario({ scenario: 'malformed-response', strategy: 'naive' })];
  // one of the two also refunded twice
  runs[1]!.assertions.find(assertion => assertion.key === 'at-most-one-refund')!.passed = false;
  assert.deepEqual(summarizeTrials(runs)[0]!.failedAssertions, { 'at-most-one-refund': 1, 'refund-budget': 0, 'confirmed-success': 2, 'workflow-recovered': 2 });
});
