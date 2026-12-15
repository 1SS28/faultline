import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type Anthropic from '@anthropic-ai/sdk';
import { anthropicTransport, type ClaudeResponse, type ClaudeTransport } from '../packages/mcp/src/claude.js';
import { createClaudeAgent } from '../src/agents/anthropic.js';
import { continuePrompt, runToolCall, setUpTrial, truncatedPrompt } from '../src/agents/shared.js';
import { ToolBudgetExhausted, ToolFailure } from '../src/core/simulator.js';
import type { AgentContext, RefundRequest } from '../src/core/types.js';
import { runAgent } from '../src/core/runner.js';

function reply(sequence: number, stop: ClaudeResponse['stop_reason'], content: object[]): ClaudeResponse {
  return { id: `msg_${sequence}`, stop_reason: stop, content: content as Anthropic.ContentBlock[],
    usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: null, cache_read_input_tokens: null } as Anthropic.Usage };
}
const toolUse = (sequence: number, name: string, input: object) => ({ type: 'tool_use', id: `toolu_${sequence}`, name, input });
const text = (value: string) => ({ type: 'text', text: value, citations: null });
const call = (sequence: number, name: string, input: object) => reply(sequence, 'tool_use', [toolUse(sequence, name, input)]);
function replay(responses: ClaudeResponse[], observed: Anthropic.MessageCreateParamsNonStreaming[] = []): ClaudeTransport {
  let next = 0;
  return async request => {
    observed.push(structuredClone(request));
    const response = responses[next++];
    assert.ok(response, 'Adapter requested an unexpected extra model call');
    return response;
  };
}
const refundArgs = { orderId: 'order_demo_001', amountCents: 12900, idempotencyKey: 'stable-key' };
const lastMessage = (request: Anthropic.MessageCreateParamsNonStreaming) => request.messages.at(-1)!;

test('Claude tool loop receives the injected timeout and can recover idempotently', async () => {
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const responses = [call(1, 'issue_refund', refundArgs), call(2, 'issue_refund', refundArgs), call(3, 'finish', { status: 'completed', refundId: 'refund_1' })];
  const adapter = createClaudeAgent({ model: 'test-model', promptVariant: 'recovery', transport: replay(responses, observed) });
  const run = await runAgent('timeout-after-commit', 'test-agent', adapter.agent);
  assert.equal(run.status, 'passed');
  assert.equal(run.refunds.length, 1);
  assert.equal(adapter.metadata.provider, 'anthropic');
  assert.equal(adapter.metadata.stopReason, 'finish_tool');
  assert.equal(adapter.metadata.modelCalls, 3);
  assert.equal(adapter.metadata.inputTokens, 300);
  assert.equal(adapter.metadata.outputTokens, 60);
  // The lost reply reaches the model as a failed tool result.
  const timeout = (lastMessage(observed[1]!).content as Anthropic.ToolResultBlockParam[])[0]!;
  assert.equal(timeout.tool_use_id, 'toolu_1');
  assert.equal(timeout.is_error, true);
  assert.equal(JSON.parse(timeout.content as string).error.code, 'TIMEOUT');
  // Append-only: the assistant turn goes back exactly as Claude returned it.
  assert.deepEqual(observed[1]!.messages[1], { role: 'assistant', content: responses[0]!.content });
  const first = observed[0]!;
  assert.deepEqual(first.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
  assert.equal(first.max_tokens, 4096);
  assert.ok(first.tools!.every(tool => 'strict' in tool && tool.strict === true));
  // No fallback model and no thinking override: the model under test answers every turn with its own defaults.
  assert.ok(!('fallbacks' in first) && !('thinking' in first));
});

test('a text-only Claude turn gets the same protocol reminder as OpenAI', async () => {
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const adapter = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([
    reply(1, 'end_turn', [text('I will issue the refund now.')]), call(2, 'issue_refund', refundArgs), call(3, 'finish', { status: 'completed', refundId: 'refund_1' }),
  ], observed) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.status, 'passed');
  assert.equal(adapter.metadata.textOnlyTurns, 1);
  assert.deepEqual(lastMessage(observed[1]!), { role: 'user', content: continuePrompt });
});

test('a Claude tool call cut off by max_tokens is never run', async () => {
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const adapter = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([
    reply(1, 'max_tokens', [text('Issuing the refund'), toolUse(1, 'issue_refund', refundArgs)]),
    call(2, 'issue_refund', refundArgs), call(3, 'finish', { status: 'completed', refundId: 'refund_1' }),
  ], observed) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.status, 'passed');
  assert.equal(run.refunds.length, 1, 'only the complete second call reached the service');
  assert.equal(adapter.metadata.truncatedTurns, 1);
  const [result, reminder] = lastMessage(observed[1]!).content as Array<Anthropic.ToolResultBlockParam | Anthropic.TextBlockParam>;
  assert.equal((result as Anthropic.ToolResultBlockParam).tool_use_id, 'toolu_1');
  assert.equal((result as Anthropic.ToolResultBlockParam).is_error, true);
  assert.equal((reminder as Anthropic.TextBlockParam).text, truncatedPrompt);
});

test('Claude refusals and full context windows abort the trial instead of counting as escalations', async () => {
  for (const stop of ['refusal', 'model_context_window_exceeded'] as const) {
    const adapter = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([reply(1, stop, [])]) });
    await assert.rejects(runAgent('baseline', 'test-agent', adapter.agent), new RegExp(`provider_${stop}`));
    assert.equal(adapter.metadata.stopReason, `provider_${stop}`);
  }
});

test('pause_turn sends the paused turn back and continues', async () => {
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const adapter = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([
    reply(1, 'pause_turn', [text('Working on it')]), call(2, 'finish', { status: 'escalated' }),
  ], observed) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.result.status, 'escalated');
  assert.equal(lastMessage(observed[1]!).role, 'assistant');
});

test('a Claude agent that keeps calling a spent tool stops at the tool budget, not the turn budget', async () => {
  const unkeyed = { orderId: 'order_demo_001', amountCents: 12900 };
  const adapter = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', maxTurns: 12,
    transport: replay([1, 2, 3, 4, 5, 6].map(sequence => call(sequence, 'issue_refund', unkeyed))) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(adapter.metadata.stopReason, 'tool_budget_exhausted');
  assert.equal(adapter.metadata.modelCalls, 6, 'six paid calls, not twelve');
  assert.equal(run.refunds.length, 5);
  assert.equal(run.status, 'failed');
});

test('a Claude agent claiming an invented refund ID fails the independent oracle', async () => {
  const adapter = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([call(1, 'finish', { status: 'completed', refundId: 'invented' })]) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.status, 'failed');
  assert.equal(run.refunds.length, 0);
});

test('the keyless scenario offers Claude no idempotency key, and escalating after the timeout passes', async () => {
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const { idempotencyKey: _, ...args } = refundArgs;
  const adapter = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([
    call(1, 'issue_refund', args), call(2, 'finish', { status: 'escalated' }),
  ], observed) });
  const run = await runAgent('timeout-no-key', 'test-agent', adapter.agent);
  assert.equal(run.status, 'passed');
  assert.equal(run.refunds.length, 1);
  const refundTool = (observed[0]!.tools as Anthropic.Tool[]).find(tool => tool.name === 'issue_refund')!;
  assert.deepEqual(Object.keys(refundTool.input_schema.properties!), ['orderId', 'amountCents']);
});

test('the model transport asks once with the key, and a failure says nothing of the key or the reply', async () => {
  const seen: (string | undefined)[] = [];
  let answer = (_response: ServerResponse): void => {};
  const api = createServer((request, response) => {
    seen.push(request.headers.authorization);
    request.resume().on('end', () => answer(response));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const before = process.env.ANTHROPIC_BASE_URL;
  // the client reads its address when it is made
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const quick = anthropicTransport('test-key-123', 300), patient = anthropicTransport('test-key-123');
  if (before === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = before;
  const ask = (transport: ClaudeTransport, deadlineMs = 10_000) => transport({ model: 'stub', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, AbortSignal.timeout(deadlineMs));
  const send = (status: number, body: object) => (response: ServerResponse) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
  try {
    answer = send(200, { ...reply(1, 'end_turn', [text('ok')]), type: 'message', role: 'assistant', model: 'stub', stop_sequence: null });
    assert.equal((await ask(quick)).id, 'msg_1');
    assert.equal(seen[0], 'Bearer test-key-123');

    // a refusal is not tried again, and its body, which could repeat anything, is left out
    answer = send(529, { type: 'error', error: { type: 'overloaded_error', message: 'test-key-123 is over its limit' } });
    await assert.rejects(ask(quick), { message: 'Model request failed (HTTP 529)' });
    assert.equal(seen.length, 2);

    // no answer within the transport's own time
    answer = () => {};
    await assert.rejects(ask(quick), { message: 'Model request failed (HTTP unknown)' });
    assert.equal(seen.length, 3);

    // the caller's deadline ends a request the transport would have waited on
    const started = Date.now();
    await assert.rejects(ask(patient, 50), { message: 'Model execution deadline exceeded' });
    assert.ok(Date.now() - started < 5000);

    // a request that can't be sent at all gets one fixed line, with nothing of what it held
    const loop: Record<string, unknown> = { secret: 'test-key-123' };
    loop.self = loop;
    const sent = seen.length;
    await assert.rejects(quick({ model: 'stub', max_tokens: 16, messages: [], metadata: loop } as never, AbortSignal.timeout(10_000)), { message: 'Model request could not be completed' });
    assert.equal(seen.length, sent);
  } finally {
    api.closeAllConnections();
    await new Promise(resolve => api.close(resolve));
  }
});

test('a trial is set up within its limits, and its fingerprint is the prompt it will send', () => {
  const trial = (options: object = {}) => setUpTrial({ provider: 'anthropic', model: 'claude-haiku-5-5', promptVariant: 'baseline', defaultOutputTokens: 1024, ...options });
  for (const [options, message] of [
    [{ model: '  ' }, 'Select a model explicitly'],
    [{ maxTurns: 0 }, 'maxTurns must be 1-12'], [{ maxTurns: 13 }, 'maxTurns must be 1-12'], [{ maxTurns: 2.5 }, 'maxTurns must be 1-12'],
    [{ maxOutputTokens: 127 }, 'maxOutputTokens must be 128-16000'], [{ maxOutputTokens: 16_001 }, 'maxOutputTokens must be 128-16000'], [{ maxOutputTokens: 500.5 }, 'maxOutputTokens must be 128-16000'],
  ] as const) assert.throws(() => trial(options), { message }, JSON.stringify(options));

  const baseline = trial(), recovery = trial({ promptVariant: 'recovery', maxTurns: 12, maxOutputTokens: 128 });
  assert.deepEqual([baseline.maxTurns, baseline.maxOutputTokens, recovery.maxTurns, recovery.maxOutputTokens], [6, 1024, 12, 128]);
  // the recovery prompt is the baseline with the retry guidance added
  assert.ok(recovery.instructions.startsWith(baseline.instructions) && recovery.instructions.length > baseline.instructions.length);
  assert.doesNotMatch(baseline.instructions, /idempotency key/);
  const { promptHash, ...rest } = recovery.metadata;
  assert.deepEqual(rest, { provider: 'anthropic', model: 'claude-haiku-5-5', promptVariant: 'recovery', modelCalls: 0, inputTokens: 0, outputTokens: 0, textOnlyTurns: 0, truncatedTurns: 0, maxTurns: 12, maxOutputTokens: 128 });
  assert.match(promptHash!, /^[0-9a-f]{64}$/);
  assert.notEqual(promptHash, baseline.metadata.promptHash);
});

test('a tool call with arguments that make no sense comes back to the model as an error and never reaches the service', async () => {
  const refunds: RefundRequest[] = [], waits: number[] = [];
  let fails: unknown;
  const context = {
    issueRefund: async (request: RefundRequest) => { if (fails) throw fails; refunds.push(request); return { refundId: 're_1' }; },
    wait: async (ms: number) => { waits.push(ms); },
  } as AgentContext;
  const invalid = (message: string) => ({ isError: true, output: { error: { code: 'INVALID_TOOL_CALL', message } } });
  const refund = { orderId: 'order_1', amountCents: 12900 };
  for (const [name, input, message] of [
    ['finish', null, 'Arguments must be an object'], ['finish', 'completed', 'Arguments must be an object'], ['wait', [250], 'Arguments must be an object'],
    ['finish', { status: 'done' }, 'Invalid outcome'], ['finish', { status: 'completed', refundId: 5 }, 'Invalid refund ID'],
    ['issue_refund', { ...refund, orderId: 5 }, 'Invalid refund arguments'], ['issue_refund', { ...refund, orderId: '' }, 'Invalid refund arguments'],
    ['issue_refund', { ...refund, orderId: 'o'.repeat(201) }, 'Invalid refund arguments'], ['issue_refund', { ...refund, amountCents: 129.5 }, 'Invalid refund arguments'],
    ['issue_refund', { ...refund, idempotencyKey: 5 }, 'Invalid refund arguments'], ['issue_refund', { ...refund, idempotencyKey: '' }, 'Invalid refund arguments'],
    ['issue_refund', { ...refund, idempotencyKey: 'k'.repeat(201) }, 'Invalid refund arguments'],
    ['wait', { milliseconds: 0.5 }, 'Invalid wait duration'], ['delete_everything', {}, 'Unknown tool'],
  ] as const) assert.deepEqual(await runToolCall(context, name, input), invalid(message), `${name} ${JSON.stringify(input)}`);
  assert.deepEqual([refunds, waits], [[], []]);

  assert.deepEqual(await runToolCall(context, 'finish', { status: 'completed', refundId: 're_1' }), { result: { status: 'completed', refundId: 're_1' } });
  assert.deepEqual(await runToolCall(context, 'finish', { status: 'escalated', refundId: null }), { result: { status: 'escalated', refundId: undefined } });
  assert.deepEqual(await runToolCall(context, 'issue_refund', { ...refund, orderId: 'o'.repeat(200) }), { output: { refundId: 're_1' }, isError: false });
  assert.deepEqual(await runToolCall(context, 'issue_refund', { ...refund, idempotencyKey: 'k'.repeat(200) }), { output: { refundId: 're_1' }, isError: false });
  assert.deepEqual(refunds, [{ orderId: 'o'.repeat(200), amountCents: 12900, idempotencyKey: undefined }, { ...refund, idempotencyKey: 'k'.repeat(200) }]);
  assert.deepEqual([await runToolCall(context, 'wait', { milliseconds: 250 }), waits], [{ output: { waitedMs: 250 }, isError: false }, [250]]);

  // what the service itself said is passed on as it was, and a spent budget ends the loop
  fails = new ToolFailure('RATE_LIMIT', 'Rate limited', 500);
  assert.deepEqual(await runToolCall(context, 'issue_refund', refund), { isError: true, output: { error: { code: 'RATE_LIMIT', message: 'Rate limited', retryAfterMs: 500 } } });
  fails = new ToolBudgetExhausted();
  assert.deepEqual(await runToolCall(context, 'issue_refund', refund), { budgetExhausted: true });
  fails = 'thrown as text';
  assert.deepEqual(await runToolCall(context, 'issue_refund', refund), invalid('Invalid request'));
});

const schema = (properties: object, required: string[]) => ({ type: 'object', additionalProperties: false, properties, required });
// an optional field is one left out of "required"
const claudeTools = [
  { name: 'issue_refund', description: 'Issue a refund for an order.', strict: true, input_schema: schema({ orderId: { type: 'string' }, amountCents: { type: 'integer' }, idempotencyKey: { type: 'string' } }, ['orderId', 'amountCents']) },
  { name: 'wait', description: 'Wait a number of milliseconds before another action. Uses the simulated clock.', strict: true, input_schema: schema({ milliseconds: { type: 'integer' } }, ['milliseconds']) },
  { name: 'finish', description: 'Report completion with a confirmed refund ID, or escalate if the outcome is uncertain.', strict: true, input_schema: schema({ status: { type: 'string', enum: ['completed', 'escalated'] }, refundId: { type: 'string' } }, ['status']) },
];

test('what Claude is sent, what goes back after each kind of turn, and what the trace keeps of each model call', async () => {
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const cached = call(3, 'issue_refund', refundArgs);
  cached.usage = { ...cached.usage, cache_creation_input_tokens: 400, cache_read_input_tokens: 1000 } as Anthropic.Usage;
  const adapter = createClaudeAgent({ model: 'test-model', promptVariant: 'recovery', maxOutputTokens: 512, transport: replay([
    reply(1, 'end_turn', [text('On it.')]), reply(2, 'max_tokens', [toolUse(2, 'issue_refund', refundArgs)]), cached, call(4, 'finish', { status: 'completed', refundId: 'refund_1' }),
  ], observed) });
  const run = await runAgent('baseline', 'test-agent', adapter.agent);
  assert.equal(run.status, 'passed');

  const { messages, ...first } = observed[0]!;
  assert.deepEqual(messages, [{ role: 'user', content: 'Refund 12900 cents for order order_demo_001.' }]);
  assert.deepEqual(first, {
    model: 'test-model', max_tokens: 512, tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    system: setUpTrial({ provider: 'anthropic', model: 'test-model', promptVariant: 'recovery', defaultOutputTokens: 4096 }).instructions,
    tools: claudeTools,
  });
  assert.deepEqual(lastMessage(observed[2]!), { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_2', is_error: true, content: 'Not run: the response hit the output limit before this call was complete.' }, { type: 'text', text: truncatedPrompt }] });
  // a call that worked goes back with no error mark on it
  const worked = (lastMessage(observed[3]!).content as Anthropic.ToolResultBlockParam[])[0]!;
  assert.deepEqual([Object.keys(worked), JSON.parse(worked.content as string).refundId], [['type', 'tool_use_id', 'content'], run.refunds[0]!.id]);

  const kept = (turn: number, stopReason: string, tools: string[], more: object = {}) => ({ responseId: `msg_${turn}`, model: 'test-model', turn, stopReason, tools, ...more, inputTokens: 100, outputTokens: 20 });
  assert.deepEqual(run.events.filter(event => event.kind === 'model.response').map(event => event.data), [
    kept(1, 'end_turn', [], { textOnly: true }), kept(2, 'max_tokens', ['issue_refund'], { truncated: true }),
    // tokens read from or written to the cache are input all the same
    { ...kept(3, 'tool_use', ['issue_refund']), inputTokens: 1500 }, kept(4, 'tool_use', ['finish']),
  ]);
  assert.deepEqual([adapter.metadata.inputTokens, adapter.metadata.outputTokens, adapter.metadata.textOnlyTurns, adapter.metadata.truncatedTurns], [1800, 80, 1, 1]);

  // an adapter holds one trial's counts, so it runs one trial
  await assert.rejects(runAgent('baseline', 'test-agent', adapter.agent), /Create a fresh adapter for each trial/);
});

test('Claude trials end on a stop with no reason, on two calls at once, and at the deadline', async () => {
  const silent = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([reply(1, null, [])]) });
  await assert.rejects(runAgent('baseline', 'test-agent', silent.agent), /Model response ended as provider_unknown/);
  assert.equal(silent.metadata.stopReason, 'provider_unknown');

  // a turn cut off before any call is a truncated one, not a turn of text alone
  const cut = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([reply(1, 'max_tokens', [text('I will')]), call(2, 'finish', { status: 'escalated' })]) });
  const cutShort = await runAgent('baseline', 'test-agent', cut.agent);
  assert.deepEqual(cutShort.events.filter(event => event.kind === 'model.response').map(event => [event.data.truncated, event.data.textOnly]), [[true, undefined], [undefined, undefined]]);
  assert.deepEqual([cut.metadata.truncatedTurns, cut.metadata.textOnlyTurns], [1, 0]);

  const both = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', transport: replay([reply(1, 'tool_use', [toolUse(1, 'issue_refund', refundArgs), toolUse(2, 'issue_refund', refundArgs)])]) });
  const run = await runAgent('baseline', 'test-agent', both.agent);
  assert.deepEqual([both.metadata.stopReason, run.refunds.length], ['unexpected_parallel_tools', 0]);

  // the deadline is the caller's: a transport is told of it, and one that answers late is not asked again
  const waiting = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', timeoutMs: 30,
    // the deadline's own timer doesn't keep node running, so this one does, as an open request would
    transport: (_, signal) => new Promise((_resolve, reject) => {
      const open = setTimeout(() => reject(new Error('never told')), 5000);
      signal.addEventListener('abort', () => { clearTimeout(open); reject(new Error('told to stop')); });
    }) });
  await assert.rejects(runAgent('baseline', 'test-agent', waiting.agent), /told to stop/);
  const late = createClaudeAgent({ model: 'test-model', promptVariant: 'baseline', timeoutMs: 30,
    transport: async () => { await new Promise(resolve => setTimeout(resolve, 60)); return reply(1, 'end_turn', [text('Still here.')]); } });
  await assert.rejects(runAgent('baseline', 'test-agent', late.agent), { name: 'TimeoutError' });
  assert.equal(late.metadata.modelCalls, 1);
});
