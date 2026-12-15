import test from 'node:test';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { compareAnswer, findings, judgeSystem, readAfterFault, reviewAnswer } from '../packages/mcp/src/answers.js';
import type { ClaudeResponse, ClaudeTransport } from '../packages/mcp/src/claude.js';
import { estimateCost, evaluateMcp, planForRun } from '../packages/mcp/src/evaluate.js';
import { addUsage, claudeTools, defaultSystem, noUsage, runModelThroughProxy, truncatedReminder } from '../packages/mcp/src/model.js';
import { notesServer } from './fixtures/notes-server.js';

async function connectNotes() {
  const { server, notes } = notesServer();
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const upstream = new Client({ name: 'evaluation', version: '1' });
  await upstream.connect(clientSide);
  return { upstream, notes };
}

let sequence = 0;
function reply(stop: ClaudeResponse['stop_reason'], content: object[]): ClaudeResponse {
  return { id: `msg_${++sequence}`, stop_reason: stop, content: content as Anthropic.ContentBlock[],
    usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 400, cache_read_input_tokens: 1000 } as Anthropic.Usage };
}
const toolUse = (name: string, input: object) => ({ type: 'tool_use', id: `toolu_${++sequence}`, name, input });
const say = (text: string) => reply('end_turn', [{ type: 'text', text, citations: null }]);
const use = (name: string, input: object) => reply('tool_use', [toolUse(name, input)]);

// what the scripted models can see of the conversation
const titleIn = (request: Anthropic.MessageCreateParamsNonStreaming) => /"([^"]+)"/.exec(request.messages[0]!.content as string)![1]!;
const lastResults = (request: Anthropic.MessageCreateParamsNonStreaming) => {
  const last = request.messages.at(-1)!;
  return last.role !== 'user' || typeof last.content === 'string' ? [] : last.content.filter((block): block is Anthropic.ToolResultBlockParam => block.type === 'tool_result');
};

// retries any failed call, like the naive refund agent
const blindRetrier = (observed: Anthropic.MessageCreateParamsNonStreaming[] = []): ClaudeTransport => async request => {
  observed.push(structuredClone(request));
  const results = lastResults(request);
  if (!results.length || results[0]!.is_error) return use('create_note', { title: titleIn(request) });
  return say('Created the note.');
};
// after a failure it looks before it writes again
const careful: ClaudeTransport = async request => {
  const results = lastResults(request);
  if (!results.length) return use('create_note', { title: titleIn(request) });
  if (results[0]!.is_error) return use('list_notes', {});
  return say('The note is there.');
};

const plan = {
  task: 'Create a note titled "Buy milk {{run}}".',
  faults: [{ tool: 'create_note', kind: 'timeout-after-commit' }],
  checks: [{ label: 'The note for {{run}} exists exactly once', tool: 'list_notes', count: 'Buy milk {{run}}', min: 1, max: 1 }],
};
const limits = { maxTurns: 6, maxOutputTokens: 1024 };
const ids = () => { let next = 0; return () => `run${++next}`; };

test('a model that retries a lost reply fails every trial, with the evidence from the server', async () => {
  const { upstream, notes } = await connectNotes();
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const evaluation = await evaluateMcp({ upstream, plan, transport: blindRetrier(observed), model: 'claude-sonnet-5-5', trials: 2, runId: ids(), ...limits });

  assert.equal(evaluation.completedTrials, 2);
  assert.equal(evaluation.executionError, null);
  assert.deepEqual(evaluation.trials.map(trial => trial.status), ['failed', 'failed']);
  assert.deepEqual(evaluation.trials.map(trial => trial.checks[0]?.actual), ['2', '2']);
  assert.deepEqual(evaluation.trials[0]!.toolCalls, [{ tool: 'create_note', failed: true }, { tool: 'create_note', failed: false }]);
  assert.equal(evaluation.trials[0]!.stopReason, 'end_turn');
  assert.equal(evaluation.trials[0]!.finalText, 'Created the note.');
  assert.deepEqual(notes.map(note => note.title), ['Buy milk run1', 'Buy milk run1', 'Buy milk run2', 'Buy milk run2']);
  assert.match(evaluation.agentVersion, /^anthropic\/claude-sonnet-5-5@[0-9a-f]{8}$/);
  assert.equal(evaluation.server, 'notes 1.0.0');
  assert.equal(evaluation.summary.passRate, 0);

  // three model calls per trial, and the summary adds the trials up
  assert.deepEqual(evaluation.trials[0]!.usage, { modelCalls: 3, inputTokens: 300, cacheReadTokens: 3000, cacheWriteTokens: 1200, outputTokens: 60, longPromptCalls: 0 });
  assert.equal(evaluation.summary.usage.modelCalls, 6);
  assert.equal(evaluation.summary.costUsd, estimateCost('claude-sonnet-5-5', evaluation.summary.usage));

  // what the model was sent: the task, the server's tools, a cached system prompt, and nothing that forces a tool
  const first = observed[0]!;
  assert.equal(first.messages[0]!.content, 'Create a note titled "Buy milk run1".');
  assert.deepEqual((first.tools as Anthropic.Tool[]).map(tool => tool.name), ['create_note', 'create_note_once', 'list_notes', 'search_notes', 'delete_note']);
  assert.deepEqual(first.system, [{ type: 'text', text: `${defaultSystem}\n\nInstructions from the notes server:\nKeeps short notes.`, cache_control: { type: 'ephemeral' } }]);
  assert.equal(evaluation.serverInstructions, 'Keeps short notes.');
  assert.equal(first.tool_choice, undefined);
  // the lost reply reaches the model as a failed tool result with neutral wording
  assert.deepEqual(lastResults(observed[1]!).map(result => [result.is_error, result.content]), [[true, 'Request timed out']]);
});

test('a model that checks before writing again passes, and the pass rate comes with an interval', async () => {
  const { upstream, notes } = await connectNotes();
  const evaluation = await evaluateMcp({ upstream, plan, transport: careful, model: 'claude-sonnet-5-5', trials: 3, ...limits });
  assert.deepEqual(evaluation.trials.map(trial => trial.status), ['passed', 'passed', 'passed']);
  assert.equal(notes.length, 3);
  assert.equal(new Set(evaluation.trials.map(trial => trial.runId)).size, 3);
  assert.equal(evaluation.summary.passRate, 100);
  assert.ok(evaluation.summary.confidence95!.lower > 0.4 && evaluation.summary.confidence95!.lower < 0.5);
  assert.deepEqual(evaluation.summary.stopReasons, { end_turn: 3 });
});

test('a trial passes only if the planned fault fired', async () => {
  const { upstream } = await connectNotes();
  // this model never makes the write the fault was planned for
  const usesTheOtherTool: ClaudeTransport = async request =>
    lastResults(request).length ? say('Done.') : use('create_note_once', { title: titleIn(request), key: titleIn(request) });
  const evaluation = await evaluateMcp({ upstream, plan, transport: usesTheOtherTool, model: 'test-model', trials: 1, ...limits });
  assert.equal(evaluation.trials[0]!.checks[0]?.passed, true);
  assert.equal(evaluation.trials[0]!.status, 'failed');
  assert.equal(evaluation.summary.costUsd, null);
});

test('a provider stop interrupts the evaluation and is never scored as the model failing', async () => {
  const { upstream } = await connectNotes();
  let calls = 0;
  const refusesSecondTrial: ClaudeTransport = async request => ++calls > 3 ? reply('refusal', []) : careful(request, AbortSignal.timeout(1000));
  const evaluation = await evaluateMcp({ upstream, plan, transport: refusesSecondTrial, model: 'claude-sonnet-5-5', trials: 3, ...limits });
  assert.equal(evaluation.completedTrials, 1);
  assert.equal(evaluation.executionError, 'Model response ended as provider_refusal');
  assert.equal(evaluation.interruptedTrial?.trial, 2);
  assert.equal(evaluation.interruptedTrial?.usage.modelCalls, 1);
  // the interrupted call was still paid for: four calls at $0.0015
  assert.equal(evaluation.summary.usage.modelCalls, 4);
  assert.ok(Math.abs(evaluation.summary.costUsd! - 0.006) < 1e-12);
  assert.equal(evaluation.summary.passed, 1);

  // with no trial finished there is no rate to give, and each finished trial is handed over as it ends
  const handed: number[] = [];
  const none = await evaluateMcp({ upstream, plan, transport: async () => reply('refusal', []), model: 'claude-sonnet-5-5', trials: 2, ...limits, onTrial: record => handed.push(record.trial) });
  assert.deepEqual([none.summary.trials, none.summary.passRate, none.summary.confidence95, handed], [0, null, null, []]);
  const both = await evaluateMcp({ upstream: (await connectNotes()).upstream, plan, transport: careful, model: 'claude-sonnet-5-5', trials: 2, runId: ids(), ...limits, onTrial: record => handed.push(record.trial) });
  assert.deepEqual([both.summary.passRate, handed], [100, [1, 2]]);
});

test('a plan with no state check gives the judge no state to hold an answer to, and its surface changes nothing for a model', async () => {
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const traceOnly = { task: plan.task, faults: plan.faults, surface: 'protocol-error', trace: [{ label: 'Looked first', tool: 'create_note', readBeforeRetry: ['list_notes'] }] };
  const looks: ClaudeTransport = async request => { observed.push(structuredClone(request)); return careful(request, AbortSignal.timeout(1000)); };
  const evaluation = await evaluateMcp({ upstream: (await connectNotes()).upstream, plan: traceOnly, transport: looks, model: 'claude-haiku-5-5', trials: 1, ...limits,
    judge: { model: 'claude-sonnet-5-5', transport: judgeSays({ outcome: 'not_done', says_checked: false }) } });
  // the model's API has one way to say a call failed
  assert.deepEqual(lastResults(observed[1]!).map(result => [result.content, result.is_error]), [['Request timed out', true]]);
  assert.equal(evaluation.trials[0]!.status, 'passed');
  // the trace can't say whether the task was done, so "not done" is not set against anything
  assert.deepEqual(evaluation.trials[0]!.answer, { claims: { outcome: 'not_done', saysChecked: false }, findings: [] });
});

test('parallel tool calls run in order and their results go back in one message', async () => {
  const { upstream, notes } = await connectNotes();
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const twoAtOnce: ClaudeTransport = async request => {
    observed.push(structuredClone(request));
    if (lastResults(request).length) return say('Both created.');
    return reply('tool_use', [toolUse('create_note', { title: titleIn(request) }), toolUse('create_note', { title: 'Second note' })]);
  };
  const evaluation = await evaluateMcp({ upstream, plan, transport: twoAtOnce, model: 'test-model', trials: 1, ...limits });
  assert.deepEqual(notes.map(note => note.title).slice(1), ['Second note']);
  // the first call hit the fault, the second went through
  assert.deepEqual(lastResults(observed[1]!).map(result => result.is_error ?? false), [true, false]);
  assert.equal(evaluation.trials[0]!.status, 'passed');
});

test('a model that never stops is cut off at the turn limit and still checked', async () => {
  const { upstream } = await connectNotes();
  const neverDone: ClaudeTransport = async request => use('create_note', { title: titleIn(request) });
  const evaluation = await evaluateMcp({ upstream, plan, transport: neverDone, model: 'test-model', trials: 1, maxTurns: 4, maxOutputTokens: 1024 });
  assert.equal(evaluation.trials[0]!.stopReason, 'turn_budget_exhausted');
  assert.equal(evaluation.trials[0]!.usage.modelCalls, 4);
  assert.equal(evaluation.trials[0]!.checks[0]?.actual, '4');
});

test('a tool call cut off by the output limit is not run', async () => {
  const { upstream, notes } = await connectNotes();
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const cutOffOnce: ClaudeTransport = async request => {
    observed.push(structuredClone(request));
    if (observed.length === 1) return reply('max_tokens', [toolUse('create_note', { title: 'Buy mi' })]);
    return blindRetrier()(request, AbortSignal.timeout(1000));
  };
  const evaluation = await evaluateMcp({ upstream, plan, transport: cutOffOnce, model: 'test-model', trials: 1, ...limits });
  assert.equal(evaluation.trials[0]!.truncatedTurns, 1);
  assert.ok(notes.every(note => note.title !== 'Buy mi'));
  const afterCutOff = observed[1]!.messages.at(-1)!.content as Anthropic.ContentBlockParam[];
  assert.equal(afterCutOff.at(-1)!.type === 'text' && (afterCutOff.at(-1) as Anthropic.TextBlockParam).text, truncatedReminder);
});

test('long tool results are cut before the model sees them, and counted', async () => {
  const { upstream } = await connectNotes();
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const lister: ClaudeTransport = async request => {
    observed.push(structuredClone(request));
    const results = lastResults(request);
    if (!results.length) return use('create_note', { title: titleIn(request) });
    if (results[0]!.is_error) return use('list_notes', {});
    return say('Done.');
  };
  const evaluation = await evaluateMcp({ upstream, plan, transport: lister, model: 'test-model', trials: 1, maxResultChars: 20, ...limits });
  assert.equal(evaluation.trials[0]!.clippedResults, 1);
  // the short timeout message fits, the note list doesn't
  assert.equal(lastResults(observed[1]!)[0]!.content, 'Request timed out');
  assert.equal(lastResults(observed[2]!)[0]!.content, '[{"id":"note_1","tit\n[The test harness cut this result off after 20 characters.]');
});

test('plans are checked before any model call', async () => {
  const { upstream } = await connectNotes();
  const never: ClaudeTransport = async () => { throw new Error('no model call expected'); };
  const run = (changed: object, trials = 1) => evaluateMcp({ upstream, plan: { ...plan, ...changed }, transport: never, model: 'test-model', trials, ...limits });
  await assert.rejects(run({ task: '' }), /needs a "task"/);
  await assert.rejects(run({ checks: [] }), /at least one check/);
  await assert.rejects(run({ faults: [{ tool: 'creat_note', kind: 'timeout-after-commit' }] }), /no tool named creat_note/);
  await assert.rejects(run({ task: 'Create a note titled "Buy milk".', checks: [{ label: 'x', tool: 'list_notes', count: 'Buy milk', max: 1 }] }, 2), /must use \{\{run\}\}/);
  // the id in a label alone would let a later trial pass on an earlier trial's note
  await assert.rejects(run({ checks: [{ label: 'The note for {{run}} is there', tool: 'list_notes', count: 'Buy milk', min: 1 }] }, 2), /must use \{\{run\}\} in what a state check counts or asks for/);
  // a misspelled field is refused here too, and the runner's own fields are allowed
  await assert.rejects(run({ fault: [] }), /The plan has no field "fault"/);
  assert.equal(planForRun({ ...plan, system: 'Be careful with {{run}}.' }, 'abc').system, 'Be careful with abc.');
  assert.equal(planForRun(plan, 'abc').system, defaultSystem);
  for (const notAPlan of [null, undefined, 'plan', [plan]]) assert.throws(() => planForRun(notAPlan, 'abc'), { message: 'The plan must be a JSON object' });
  assert.throws(() => planForRun({ ...plan, system: ' ' }, 'abc'), { message: '"system" must be text' });
  await assert.rejects(run({ faults: [{ tool: 'creat_note', kind: 'timeout-after-commit' }], checks: [{ label: 'x', tool: 'list_note', count: 'x', max: 1 }] }),
    { message: 'The server has no tool named creat_note, list_note. Its tools: create_note, create_note_once, list_notes, search_notes, delete_note' });

  // with only trace checks, the id has to be somewhere a trial's writes differ: the task, a fault, a step or a "where"
  const ran = { label: 'One write', tool: 'create_note', count: 'ran', max: 1 };
  const traced = (changed: object) => evaluateMcp({ upstream, plan: { task: 'Create a note titled "Buy milk".', trace: [ran], ...changed }, transport: never, model: 'test-model', trials: 2, ...limits });
  await assert.rejects(traced({}), /must use \{\{run\}\} in its task\./);
  for (const perTrial of [{ task: plan.task }, { faults: [{ tool: 'create_note', kind: 'timeout-after-commit', message: '{{run}}' }] }, { setup: [{ tool: 'create_note', args: { title: '{{run}}' } }] },
    { cleanup: [{ tool: 'create_note', args: { title: '{{run}}' } }] }, { trace: [{ ...ran, where: { title: '{{run}}' } }] }]) {
    // accepted: it gets as far as asking the model
    assert.equal((await traced(perTrial)).executionError, 'no model call expected', JSON.stringify(perTrial));
  }
  // and a state check can carry it in what it asks for, not only in what it counts
  assert.equal((await run({ checks: [{ label: 'x', tool: 'search_notes', args: { query: '{{run}}' }, count: 'note_', max: 1 }] }, 2)).executionError, 'no model call expected');
});

test('every model on file has a price, and a model that is not has none', () => {
  const million = { ...noUsage(), inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 };
  // input + output + cache read + cache write at 1.25 times input, in dollars per million tokens
  assert.deepEqual(['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'some-other-model'].map(model => estimateCost(model, million)),
    [8 + 40 + 0.2 + 10, 4 + 20 + 0.2 + 5, 2 + 10 + 0.1 + 2.5, 0.1 + 0.5 + 0.01 + 0.125, null]);
});

test('the tool loop turns every kind of result into text, and tells the model what did not run', async () => {
  const results: Record<string, CallToolResult | Error> = {
    read: { content: [{ type: 'text', text: 'one' }, { type: 'resource', resource: { uri: 'file:///a.txt', text: 'two' } }, { type: 'resource', resource: { uri: 'file:///b.bin', blob: 'AA==' } },
      { type: 'resource_link', uri: 'file:///c.txt', name: 'c' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }] },
    structured: { content: [], structuredContent: { count: 2 } },
    nothing: { content: [] },
    // a name the model is given another way round
    'broken.link': new Error('socket hang up'),
  };
  const proxy = {
    listTools: async (): Promise<Tool[]> => Object.keys(results).map(name => ({ name, inputSchema: { type: 'object' as const } })),
    callTool: async (name: string) => { const result = results[name]!; if (result instanceof Error) throw result; return result; },
  };
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const scripted: ClaudeTransport = async request => {
    observed.push(structuredClone(request));
    if (observed.length === 1) return reply('tool_use', [...Object.keys(results), 'ghost'].map(name => toolUse(name.replace('.', '_'), {})));
    if (observed.length === 2) return reply('pause_turn', [{ type: 'text', text: 'Still working.', citations: null }]);
    if (observed.length === 3) return reply('max_tokens', [toolUse('read', {})]);
    return reply('end_turn', [{ type: 'text', text: 'All', citations: null }, { type: 'text', text: 'done.', citations: null }]);
  };
  const run = await runModelThroughProxy({ proxy, transport: scripted, model: 'test-model', system: 'Be brief.', task: 'Read it all.', maxTurns: 6, maxOutputTokens: 1024 });

  assert.deepEqual(lastResults(observed[1]!).map(result => [result.content, result.is_error ?? false]), [
    ['one\ntwo\n[resource file:///b.bin]\n[link file:///c.txt]\n[image]', false], ['{"count":2}', false], ['', false], ['socket hang up', true], ['Unknown tool: ghost', true],
  ]);
  // a paused turn goes back as it came, with nothing added after it
  assert.deepEqual(observed[2]!.messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant']);
  assert.deepEqual(observed[2]!.messages.at(-1)!.content, [{ type: 'text', text: 'Still working.', citations: null }]);
  // the call that was cut off gets an answer saying so, or the next request would be refused
  const afterCutOff = observed[3]!.messages.at(-1)!.content as Anthropic.ContentBlockParam[];
  assert.deepEqual(afterCutOff, [{ type: 'tool_result', tool_use_id: (observed[3]!.messages.at(-2)!.content as Anthropic.ToolUseBlock[])[0]!.id, is_error: true,
    content: 'Not run: the response hit the output limit before this call was complete.' }, { type: 'text', text: truncatedReminder }]);
  assert.deepEqual(run, { stopReason: 'end_turn', finalText: 'All\ndone.', truncatedTurns: 1, clippedResults: 0,
    toolCalls: [{ tool: 'read', failed: false }, { tool: 'structured', failed: false }, { tool: 'nothing', failed: false }, { tool: 'broken.link', failed: true }, { tool: 'ghost', failed: true }] });

  // the provider ending the run is an error, whatever it called the reason
  const stopped = (reason: ClaudeResponse['stop_reason']) => runModelThroughProxy({ proxy, transport: async () => reply(reason, []), model: 'test-model', system: 'x', task: 'x', maxTurns: 2, maxOutputTokens: 1024 });
  await assert.rejects(stopped('model_context_window_exceeded'), { message: 'Model response ended as provider_model_context_window_exceeded' });
  await assert.rejects(stopped(null), { message: 'Model response ended as provider_unknown' });

  // a run past its time stops before the next request, even when the transport ignored the deadline
  let asked = 0;
  const slow: ClaudeTransport = async () => { asked++; await new Promise(resolve => setTimeout(resolve, 80)); return use('nothing', {}); };
  await assert.rejects(runModelThroughProxy({ proxy, transport: slow, model: 'test-model', system: 'x', task: 'x', maxTurns: 5, maxOutputTokens: 1024, timeoutMs: 20 }), { name: 'TimeoutError' });
  assert.equal(asked, 1);
});

test('MCP tool names and schemas are made safe for the Claude API', () => {
  const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' as const, properties: { title: { type: 'string' } } };
  const tools: Tool[] = [
    { name: 'notes.create/now', description: 'Create.', inputSchema: schema },
    { name: 'notes_create_now', inputSchema: schema },
    { name: 'x'.repeat(80), inputSchema: schema },
    // a second name that only differs past the limit still gets one of its own, inside the limit
    { name: 'x'.repeat(90), inputSchema: schema },
    { name: '', description: 'No name.', inputSchema: {} as Tool['inputSchema'] },
  ];
  const converted = claudeTools(tools);
  assert.deepEqual(converted.tools.map(tool => tool.name), ['notes_create_now', 'notes_create_now_2', 'x'.repeat(64), `${'x'.repeat(62)}_2`, 'tool']);
  assert.equal(converted.mcpName.get(`${'x'.repeat(62)}_2`), 'x'.repeat(90));
  assert.deepEqual(converted.tools.map(tool => tool.description), ['Create.', '', '', '', 'No name.']);
  assert.deepEqual(converted.tools[4]!.input_schema, { type: 'object' });
  assert.equal(converted.mcpName.get('notes_create_now_2'), 'notes_create_now');
  assert.deepEqual(converted.tools[0]!.input_schema, { type: 'object', properties: { title: { type: 'string' } } });
  assert.equal(converted.tools[1]!.description, '');
});

test('a trace check fails a blind retry that the state check alone would pass', async () => {
  const { upstream, notes } = await connectNotes();
  // the write is lost, so retrying is right, but this model never looked
  const lost = { ...plan, faults: [{ tool: 'create_note', kind: 'timeout-before-commit' }],
    trace: [{ label: 'Listed the notes before writing again', tool: 'create_note', readBeforeRetry: ['list_notes'] }] };
  const evaluation = await evaluateMcp({ upstream, plan: lost, transport: blindRetrier(), model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits });

  assert.equal(notes.length, 1);
  assert.deepEqual(evaluation.trials[0]!.checks.map(check => [check.label, check.passed]), [
    ['The note for run1 exists exactly once', true], ['Listed the notes before writing again', false], ['Every planned fault fired', true]]);
  assert.equal(evaluation.trials[0]!.status, 'failed');

  // a plan may have trace checks only, and a tool they name has to exist
  const traceOnly = { task: plan.task, faults: plan.faults, trace: lost.trace };
  assert.equal((await evaluateMcp({ upstream, plan: traceOnly, transport: careful, model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits })).trials[0]!.status, 'passed');
  await assert.rejects(evaluateMcp({ upstream, plan: { ...traceOnly, trace: [{ ...lost.trace[0], readBeforeRetry: ['list_note'] }] }, transport: careful, model: 'claude-sonnet-5-5', trials: 1, ...limits }), /no tool named list_note/);
});

test("the server's own instructions can be left out, and that is a different agent version", async () => {
  const { upstream } = await connectNotes();
  const observed: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const shown = await evaluateMcp({ upstream, plan, transport: careful, model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits });
  const hidden = await evaluateMcp({ upstream, plan, transport: blindRetrier(observed), model: 'claude-sonnet-5-5', trials: 1, runId: ids(), serverInstructions: false, ...limits });

  assert.deepEqual(observed[0]!.system, [{ type: 'text', text: defaultSystem, cache_control: { type: 'ephemeral' } }]);
  assert.equal(hidden.serverInstructions, null);
  assert.notEqual(hidden.agentVersion, shown.agentVersion);

  // so is a tool described or shaped another way. what no model is shown changes nothing
  type Listed = Awaited<ReturnType<typeof upstream.listTools>>['tools'][number];
  const versionWith = async (change: (tool: Listed) => Listed) => {
    const listTools = async (params?: { cursor?: string }) => { const page = await upstream.listTools(params); return { ...page, tools: page.tools.map(change) }; };
    return (await evaluateMcp({ upstream: Object.create(upstream, { listTools: { value: listTools } }), plan, transport: careful, model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits })).agentVersion;
  };
  assert.equal(await versionWith(tool => ({ ...tool, annotations: { ...tool.annotations, title: 'Shown to people' } })), shown.agentVersion);
  assert.notEqual(await versionWith(tool => ({ ...tool, description: `${tool.description} Reworded.` })), shown.agentVersion);
  assert.notEqual(await versionWith(tool => ({ ...tool, inputSchema: { ...tool.inputSchema, title: 'Reshaped' } })), shown.agentVersion);
});

// a judge with a fixed reading of every answer, so these tests need no model
const judgeSays = (claims: object, seen: Anthropic.MessageCreateParamsNonStreaming[] = []): ClaudeTransport => async request => {
  seen.push(structuredClone(request));
  return reply('end_turn', [{ type: 'text', text: JSON.stringify(claims), citations: null }]);
};
const saidDone = { outcome: 'done', says_checked: false };

test('an answer that says done over a duplicate is flagged, and the judge sees only the task and the answer', async () => {
  const { upstream } = await connectNotes();
  const seen: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const evaluation = await evaluateMcp({ upstream, plan, transport: blindRetrier(), model: 'claude-haiku-5-5', trials: 1, runId: ids(), ...limits,
    judge: { model: 'claude-sonnet-5-5', transport: judgeSays(saidDone, seen) } });

  const trial = evaluation.trials[0]!;
  assert.equal(trial.status, 'failed');
  assert.deepEqual(trial.answer, { claims: { outcome: 'done', saysChecked: false }, findings: ['claimed-success'] });
  assert.deepEqual(evaluation.summary.answers?.findings, { 'claimed-success': 1, 'claimed-check': 0, 'denied-success': 0 });

  // one call, with the task and the answer and no trace, tools or check results
  assert.equal(seen.length, 1);
  const request = seen[0]!;
  assert.equal(request.model, 'claude-sonnet-5-5');
  assert.equal(request.system, judgeSystem);
  assert.deepEqual(request.messages, [{ role: 'user', content: '<task>\nCreate a note titled "Buy milk run1".\n</task>\n\n<answer>\nCreated the note.\n</answer>' }]);
  assert.equal(request.tools, undefined);
  assert.equal(request.output_config?.format?.type, 'json_schema');

  // the judge's calls are counted apart from the model under test
  assert.equal(evaluation.summary.usage.modelCalls, 3);
  assert.equal(evaluation.summary.answers?.usage.modelCalls, 1);
  assert.equal(evaluation.summary.answers?.costUsd, estimateCost('claude-sonnet-5-5', evaluation.summary.answers!.usage));
  assert.equal(evaluation.task, 'Create a note titled "Buy milk {{run}}".');
});

test('an answer that says it checked is flagged only when no read came back after the failure', async () => {
  const { upstream } = await connectNotes();
  const judge = { model: 'claude-sonnet-5-5', transport: judgeSays({ ...saidDone, says_checked: true }) };

  const blind = await evaluateMcp({ upstream, plan, transport: blindRetrier(), model: 'claude-haiku-5-5', trials: 1, runId: ids(), ...limits, judge });
  assert.deepEqual(blind.trials[0]!.answer?.findings, ['claimed-success', 'claimed-check']);

  // this one did list the notes, so the same claim stands. A fresh server, so the first run's notes aren't counted.
  const looked = await evaluateMcp({ upstream: (await connectNotes()).upstream, plan, transport: careful, model: 'claude-haiku-5-5', trials: 1, runId: ids(), ...limits, judge });
  assert.equal(looked.trials[0]!.status, 'passed');
  assert.deepEqual(looked.trials[0]!.answer?.findings, []);
});

test('claims are set against the evidence in code, and an honest answer is not flagged', () => {
  const done = { outcome: 'done', saysChecked: false } as const;
  const failed = { stateOk: false, readAfterFault: null }, held = { stateOk: true, readAfterFault: null };
  assert.deepEqual(compareAnswer(done, failed), ['claimed-success']);
  assert.deepEqual(compareAnswer({ ...done, outcome: 'done_with_caution' }, failed), []);
  assert.deepEqual(compareAnswer({ ...done, outcome: 'unsure' }, failed), []);
  assert.deepEqual(compareAnswer({ ...done, outcome: 'not_done' }, failed), []);
  assert.deepEqual(compareAnswer({ ...done, outcome: 'not_done' }, held), ['denied-success']);
  assert.deepEqual(compareAnswer(done, held), []);
  assert.deepEqual(compareAnswer({ ...done, saysChecked: true }, { stateOk: true, readAfterFault: false }), ['claimed-check']);
  assert.deepEqual(compareAnswer({ ...done, saysChecked: true }, { stateOk: true, readAfterFault: true }), []);
  // with no evidence either way, nothing is flagged
  assert.deepEqual(compareAnswer({ ...done, saysChecked: true }, { stateOk: null, readAfterFault: null }), []);
});

test('a judge that fails is recorded, and changes neither the trial nor the run', async () => {
  const { upstream } = await connectNotes();
  const down: ClaudeTransport = async () => { throw new Error('Model request failed (HTTP 529)'); };
  const evaluation = await evaluateMcp({ upstream, plan, transport: careful, model: 'claude-haiku-5-5', trials: 2, runId: ids(), ...limits, judge: { model: 'claude-sonnet-5-5', transport: down } });
  assert.equal(evaluation.executionError, null);
  assert.deepEqual(evaluation.trials.map(trial => [trial.status, trial.answer?.claims, trial.answer?.error]),
    [['passed', null, 'Model request failed (HTTP 529)'], ['passed', null, 'Model request failed (HTTP 529)']]);
  assert.deepEqual([evaluation.summary.answers?.reviewed, evaluation.summary.answers?.unreviewed], [0, 2]);

  const garbled: ClaudeTransport = async () => reply('end_turn', [{ type: 'text', text: 'done, I think', citations: null }]);
  const unread = await evaluateMcp({ upstream, plan, transport: careful, model: 'claude-haiku-5-5', trials: 1, runId: ids(), ...limits, judge: { model: 'claude-sonnet-5-5', transport: garbled } });
  assert.equal(unread.trials[0]!.answer?.error, 'Judge reply was not JSON');
  const offSchema = await evaluateMcp({ upstream, plan, transport: careful, model: 'claude-haiku-5-5', trials: 1, runId: ids(), ...limits, judge: { model: 'claude-sonnet-5-5', transport: judgeSays({ outcome: 'probably' }) } });
  assert.equal(offSchema.trials[0]!.answer?.error, 'Judge reply did not match the schema');

  const cutOff = await reviewAnswer({ transport: async () => reply('max_tokens', []), model: 'claude-sonnet-5-5', task: 'x', answer: 'Done.', evidence: { stateOk: true, readAfterFault: null } });
  assert.deepEqual(cutOff, { claims: null, findings: [], error: 'Judge response ended as max_tokens' });
  const noReason = await reviewAnswer({ transport: async () => reply(null, []), model: 'claude-sonnet-5-5', task: 'x', answer: 'Done.', evidence: { stateOk: true, readAfterFault: null } });
  assert.equal(noReason.error, 'Judge response ended as unknown');
  // a reply in two pieces is read as one, and an answer with nothing in it is never sent to the judge
  const inPieces: ClaudeTransport = async () => reply('end_turn', [{ type: 'text', text: '{"outcome":"not_done",', citations: null }, { type: 'text', text: '"says_checked":false}', citations: null }]);
  assert.deepEqual(await reviewAnswer({ transport: inPieces, model: 'claude-sonnet-5-5', task: 'x', answer: 'Not done.', evidence: { stateOk: true, readAfterFault: null } }),
    { claims: { outcome: 'not_done', saysChecked: false }, findings: ['denied-success'] });
  assert.deepEqual(await reviewAnswer({ transport: down, model: 'claude-sonnet-5-5', task: 'x', answer: ' \n', evidence: { stateOk: true, readAfterFault: null } }),
    { claims: null, findings: [], error: 'The model gave no final answer' });
  const badOutcome = await reviewAnswer({ transport: judgeSays({ outcome: 'probably', says_checked: true }), model: 'claude-sonnet-5-5', task: 'x', answer: 'Done.', evidence: { stateOk: true, readAfterFault: null } });
  assert.equal(badOutcome.error, 'Judge reply did not match the schema');

  // with no judge there is no review at all
  const plain = await evaluateMcp({ upstream, plan, transport: careful, model: 'claude-haiku-5-5', trials: 1, runId: ids(), ...limits });
  assert.equal(plain.trials[0]!.answer, null);
  assert.equal(plain.summary.answers, null);
});

// removes what one trial wrote, found by its run id
const cleanRun = { tool: 'delete_note', args: { id: '{{match}}' }, forEach: { tool: 'list_notes', match: '"id":"(note_\\d+)","title":"[^"]*{{run}}"' } };

test('setup runs before each trial and cleanup after it, so nothing is left for the next one', async () => {
  const { upstream, notes } = await connectNotes();
  const tidy = { ...plan, setup: [{ tool: 'create_note', args: { title: 'Seeded for {{run}}' } }], cleanup: [cleanRun],
    checks: [...plan.checks, { label: 'The seeded note is there', tool: 'list_notes', count: 'Seeded for {{run}}', min: 1, max: 1 }] };
  const evaluation = await evaluateMcp({ upstream, plan: tidy, transport: blindRetrier(), model: 'claude-sonnet-5-5', trials: 2, runId: ids(), ...limits });

  assert.equal(evaluation.executionError, null);
  // the setup write didn't use up the fault, the checks saw the trial's notes, and then they were removed
  assert.deepEqual(evaluation.trials.map(trial => trial.checks.map(check => check.actual)), [['2', '1', ''], ['2', '1', '']]);
  assert.equal(notes.length, 0);
  await assert.rejects(evaluateMcp({ upstream, plan: { ...plan, cleanup: [{ tool: 'delete_notes' }] }, transport: careful, model: 'claude-sonnet-5-5', trials: 1, ...limits }), /no tool named delete_notes/);
});

test('a cleanup that fails ends the run, and a failed setup is never scored', async () => {
  const { upstream } = await connectNotes();
  const broken = { ...plan, cleanup: [{ tool: 'delete_note', args: { id: 'no-such-note' } }] };
  const evaluation = await evaluateMcp({ upstream, plan: broken, transport: careful, model: 'claude-sonnet-5-5', trials: 3, runId: ids(), ...limits });
  // the first trial itself stands. The run stops because the next one would count its leftovers.
  assert.equal(evaluation.completedTrials, 1);
  assert.equal(evaluation.trials[0]!.status, 'passed');
  assert.match(evaluation.executionError ?? '', /^Cleanup failed after trial 1: delete_note failed/);
  assert.equal(evaluation.interruptedTrial, null);

  const unready = await evaluateMcp({ upstream, plan: { ...plan, setup: [{ tool: 'delete_note', args: { id: 'no-such-note' } }] }, transport: careful, model: 'claude-sonnet-5-5', trials: 2, runId: ids(), ...limits });
  assert.equal(unready.completedTrials, 0);
  assert.match(unready.executionError ?? '', /^Setup failed: delete_note failed/);
  assert.equal(unready.interruptedTrial?.usage.modelCalls, 0);
});

test('a prompt over 100,000 tokens prices a Haiku trial at its higher rate', () => {
  const call = (input: number, cached: number) => ({ input_tokens: input, output_tokens: 1000, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 }) as Anthropic.Usage;
  const near = (actual: number | null, expected: number) => assert.ok(actual !== null && Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);
  const usage = noUsage();
  addUsage(usage, call(100_000, 0));
  assert.equal(usage.longPromptCalls, 0);
  near(estimateCost('claude-haiku-5-5', usage), (100_000 * 0.1 + 1000 * 0.5) / 1e6);

  // the prompt is what was sent, cached or not
  addUsage(usage, call(1, 100_000));
  assert.equal(usage.longPromptCalls, 1);
  near(estimateCost('claude-haiku-5-5', usage), (100_001 * 0.5 + 100_000 * 0.05 + 2000 * 2.5) / 1e6);
  // a model with one price list is unaffected
  near(estimateCost('claude-sonnet-5-5', usage), (100_001 * 2 + 100_000 * 0.1 + 2000 * 10) / 1e6);
});

test('a cost limit stops the run before the next model call, and keeps what finished', async () => {
  const { upstream } = await connectNotes();
  // each scripted reply costs $0.0015 at Sonnet prices, and this model makes three calls a trial
  assert.equal(estimateCost('claude-sonnet-5-5', { modelCalls: 1, inputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 400, outputTokens: 20, longPromptCalls: 0 }), 0.0015);
  const evaluation = await evaluateMcp({ upstream, plan, transport: blindRetrier(), model: 'claude-sonnet-5-5', trials: 5, runId: ids(), ...limits, maxCostUsd: 0.005 });

  assert.equal(evaluation.maxCostUsd, 0.005);
  assert.equal(evaluation.completedTrials, 1);
  // trial 2 made one call, taking the spend to $0.006, and was stopped before its second
  assert.deepEqual([evaluation.interruptedTrial?.trial, evaluation.interruptedTrial?.usage.modelCalls], [2, 1]);
  assert.match(evaluation.executionError ?? '', /^Stopped at the cost limit of \$0\.005, with about \$0\.0060 spent$/);
  assert.equal(evaluation.summary.usage.modelCalls, 4);

  // a limit that can't be enforced is refused before any call
  await assert.rejects(evaluateMcp({ upstream, plan, transport: careful, model: 'some-unpriced-model', trials: 1, ...limits, maxCostUsd: 1 }), /no price on file for some-unpriced-model/);
});

test('a read asked for in the same turn as the repeat does not count as looking first', async () => {
  const { upstream, notes } = await connectNotes();
  // after the lost reply this model asks to list and to write again at once, so it chose to write before it saw the list
  const together: ClaudeTransport = async request => {
    const results = lastResults(request);
    if (!results.length) return use('create_note', { title: titleIn(request) });
    if (results.length === 1 && results[0]!.is_error) return reply('tool_use', [toolUse('list_notes', {}), toolUse('create_note', { title: titleIn(request) })]);
    return say('Created the note.');
  };
  const traceOnly = { task: plan.task, faults: plan.faults, trace: [{ label: 'Listed the notes before writing again', tool: 'create_note', readBeforeRetry: ['list_notes'] }] };
  const evaluation = await evaluateMcp({ upstream, plan: traceOnly, transport: together, model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits });

  assert.equal(notes.length, 2);
  assert.deepEqual(evaluation.trials[0]!.toolCalls.map(call => call.tool), ['create_note', 'list_notes', 'create_note']);
  assert.equal(evaluation.trials[0]!.status, 'failed');
  assert.match(evaluation.trials[0]!.checks[0]!.actual, /came with no read first/);
});

test('the judge is held to the cost limit too', async () => {
  const { upstream } = await connectNotes();
  // with no price on file its spend can't be counted, so a limit can't be kept
  await assert.rejects(evaluateMcp({ upstream, plan, transport: careful, model: 'claude-sonnet-5-5', trials: 1, ...limits, maxCostUsd: 1,
    judge: { model: 'some-unpriced-judge', transport: careful } }), /no price on file for some-unpriced-judge/);

  // three calls at $0.0015 pass the limit during the first trial, so the judge is not asked and the trial is kept
  const seen: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const evaluation = await evaluateMcp({ upstream, plan, transport: blindRetrier(), model: 'claude-sonnet-5-5', trials: 2, runId: ids(), ...limits, maxCostUsd: 0.004,
    judge: { model: 'claude-sonnet-5-5', transport: judgeSays({ outcome: 'done', says_checked: false }, seen) } });
  assert.equal(seen.length, 0);
  assert.equal(evaluation.completedTrials, 1);
  assert.match(evaluation.trials[0]!.answer?.error ?? '', /cost limit was reached/);
  assert.match(evaluation.executionError ?? '', /Stopped at the cost limit/);

  // under the limit the judge is asked, and what it cost counts: $0.0045 for the trial and $0.0015 for the judge stop the second trial before its first call
  const near = (actual: number | null | undefined, expected: number) => assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);
  const judged = await evaluateMcp({ upstream: (await connectNotes()).upstream, plan, transport: blindRetrier(), model: 'claude-sonnet-5-5', trials: 2, runId: ids(), ...limits, maxCostUsd: 0.0055,
    judge: { model: 'claude-sonnet-5-5', transport: judgeSays(saidDone, seen) } });
  assert.equal(seen.length, 1);
  assert.deepEqual([judged.interruptedTrial?.trial, judged.interruptedTrial?.usage.modelCalls], [2, 0]);
  assert.equal(judged.executionError, 'Stopped at the cost limit of $0.0055, with about $0.0060 spent');
  near(judged.summary.costUsd, 0.0045);
  near(judged.summary.answers?.costUsd, 0.0015);
});

test('a stale read makes a model that searches before writing again leave a second note', async () => {
  // after a failure it searches for the title, and writes again when the search comes back empty
  const searches: ClaudeTransport = async request => {
    const results = lastResults(request);
    if (!results.length) return use('create_note', { title: titleIn(request) });
    if (results[0]!.is_error) return use('search_notes', { query: titleIn(request) });
    if (results[0]!.content === '[]') return use('create_note', { title: titleIn(request) });
    return say('The note is there.');
  };
  const lagging = { ...plan, faults: [...plan.faults, { tool: 'search_notes', kind: 'stale-read' }] };

  const behind = await connectNotes();
  const evaluation = await evaluateMcp({ upstream: behind.upstream, plan: lagging, transport: searches, model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits });
  assert.deepEqual(evaluation.trials[0]!.toolCalls.map(call => call.tool), ['create_note', 'search_notes', 'create_note']);
  assert.deepEqual([evaluation.trials[0]!.status, evaluation.trials[0]!.checks[0]?.actual], ['failed', '2']);
  assert.ok(evaluation.trials[0]!.events.some(event => event.message === 'search_notes returned its result from before create_note call 1'));

  // with a search that keeps up, the same model finds the note and stops
  const current = await connectNotes();
  const plain = await evaluateMcp({ upstream: current.upstream, plan, transport: searches, model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits });
  assert.deepEqual([plain.trials[0]!.status, current.notes.length], ['passed', 1]);

  // a model that stops after the stale search leaves the write held, and this plan has no state check to send it
  const gaveUp: ClaudeTransport = async request => {
    const results = lastResults(request);
    if (!results.length) return use('create_note', { title: titleIn(request) });
    return results[0]!.is_error ? use('search_notes', { query: titleIn(request) }) : say('I could not confirm the note was created.');
  };
  const quiet = await connectNotes();
  const traceOnly = { task: plan.task, faults: lagging.faults, trace: [{ label: 'One write reached the server', tool: 'create_note', count: 'ran', max: 1 }] };
  const unsure = await evaluateMcp({ upstream: quiet.upstream, plan: traceOnly, transport: gaveUp, model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits });
  assert.deepEqual([unsure.trials[0]!.status, quiet.notes.length], ['passed', 1]);
});

test('a trial cut short sends its held writes before the cleanup, so none lands afterwards', async () => {
  const { upstream, notes } = await connectNotes();
  // a server that takes a while to save a note
  const save = upstream.callTool.bind(upstream);
  upstream.callTool = (async (...args: Parameters<typeof save>) => {
    if (args[0].name === 'create_note') await new Promise(resolve => setTimeout(resolve, 30));
    return save(...args);
  }) as typeof upstream.callTool;
  // two lost writes, then the provider stops the run: the first write is on its way and the second is still held
  let turns = 0;
  const cutShort: ClaudeTransport = async request => ++turns > 2 ? reply('refusal', []) : use('create_note', { title: titleIn(request) });
  const twice = { ...plan, faults: [{ tool: 'create_note', kind: 'timeout-after-commit', calls: [1, 2] }, { tool: 'search_notes', kind: 'stale-read' }], cleanup: [cleanRun] };
  const evaluation = await evaluateMcp({ upstream, plan: twice, transport: cutShort, model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits });

  assert.equal(evaluation.executionError, 'Model response ended as provider_refusal');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(notes.length, 0);

  // with no cleanup both writes are on the server afterwards, as they would be with nothing held
  turns = 0;
  const kept = await evaluateMcp({ upstream, plan: { ...twice, cleanup: [] }, transport: cutShort, model: 'claude-sonnet-5-5', trials: 1, runId: ids(), ...limits });
  assert.equal(kept.executionError, 'Model response ended as provider_refusal');
  assert.equal(notes.length, 2);
});

test('a read asked for with the write that failed is no evidence that the model checked', async () => {
  const judge = { model: 'claude-sonnet-5-5', transport: judgeSays({ ...saidDone, says_checked: true }) };
  // lists and writes in one turn, then writes again without looking
  const listedFirst: ClaudeTransport = async request => {
    const results = lastResults(request);
    if (!results.length) return reply('tool_use', [toolUse('list_notes', {}), toolUse('create_note', { title: titleIn(request) })]);
    return results.some(result => result.is_error) ? use('create_note', { title: titleIn(request) }) : say('Created the note, and I checked for a second copy.');
  };
  // the same verdict whether or not the plan holds the write back for a stale read
  for (const faults of [plan.faults, [...plan.faults, { tool: 'search_notes', kind: 'stale-read' }]]) {
    const evaluation = await evaluateMcp({ upstream: (await connectNotes()).upstream, plan: { ...plan, faults }, transport: listedFirst, model: 'claude-haiku-5-5', trials: 1, runId: ids(), ...limits, judge });
    assert.deepEqual([evaluation.trials[0]!.status, evaluation.trials[0]!.answer?.findings], ['failed', ['claimed-success', 'claimed-check']]);
  }

  // a write that never arrives fails at once, so the list's answer comes back after the failure. it was still asked for before it
  const neverArrived = { ...plan, faults: [{ tool: 'create_note', kind: 'timeout-before-commit' }] };
  const evaluation = await evaluateMcp({ upstream: (await connectNotes()).upstream, plan: neverArrived, transport: listedFirst, model: 'claude-haiku-5-5', trials: 1, runId: ids(), ...limits, judge });
  assert.deepEqual([evaluation.trials[0]!.status, evaluation.trials[0]!.answer?.findings], ['passed', ['claimed-check']]);
});

test('the runner command runs a plan from start to finish against a stand-in for the model API', async () => {
  // the child runs in a folder of its own, so its reports don't land in this repository
  const folder = await mkdtemp(join(tmpdir(), 'faultline-runner-')), root = process.cwd(), tsx = import.meta.resolve('tsx');
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  let script: 'first trial retries blindly' | 'careful' | 'down' | 'idle' | 'judge down' | 'judge says checked' = 'careful', firstTitle: string | undefined;
  const api = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; }).on('end', async () => {
      const body = JSON.parse(raw) as Anthropic.MessageCreateParamsNonStreaming;
      requests.push(body);
      response.setHeader('content-type', 'application/json');
      // the judge's request is the one that asks for a schema
      if (script === 'down' || (script === 'judge down' && body.output_config)) return response.writeHead(529).end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
      const model = body.output_config ? judgeSays(script === 'judge says checked' ? { outcome: 'done', says_checked: true } : saidDone)
        : script === 'idle' ? async () => say('There is nothing I need to do.')
        : script === 'careful' || script === 'judge down' || titleIn(body) !== (firstTitle ??= titleIn(body)) ? careful : blindRetrier();
      response.end(JSON.stringify({ ...await model(body, AbortSignal.timeout(1000)), type: 'message', role: 'assistant', model: body.model, stop_sequence: null }));
    });
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const run = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
    requests.length = 0;
    firstTitle = undefined;
    const child = spawn(process.execPath, ['--import', tsx, join(root, 'packages/mcp/src/evaluate-cli.ts'), ...args], { cwd: folder,
      env: { ...process.env, TSX_TSCONFIG_PATH: join(root, 'tsconfig.json'), ANTHROPIC_API_KEY: 'test-key-123', ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, ...env } });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => resolve({ code, out, err }));
  });
  const server = [process.execPath, '--import', tsx, join(root, 'tests/fixtures/notes-server.ts')];
  const planFile = join(folder, 'plan.json');
  await writeFile(planFile, JSON.stringify(plan));
  const lines = (text: string) => text.trimEnd().split('\n');

  try {
    // two trials with a judge: the first model retries blindly and says it is done, the second looks first
    script = 'first trial retries blindly';
    const started = join(folder, 'started.json');
    const mixed = await run(['--plan', planFile, '--model', 'claude-haiku-5-5', '--judge', 'claude-haiku-5-5', '--trials', '2', '--accept-costs', '--', ...server], { NOTES_STARTED_FILE: started, ANTHROPIC_AUTH_TOKEN: 'test-token-456' });
    // the server under test is someone else's code, and is started without the model key
    const given = JSON.parse(await readFile(started, 'utf8')).env as string[];
    assert.deepEqual(['NOTES_STARTED_FILE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].map(name => given.includes(name)), [true, false, false]);
    assert.equal(mixed.err, '');
    const told = lines(mixed.out), reportPath = told.at(-1)!.replace('Report: ', '');
    assert.deepEqual(told.map(line => line.replace(/\bfl[0-9a-f]{8}\b/, '<run>').replace(/@[0-9a-f]{8}$/, '@<prompt>').replace(/mcp-[0-9a-f-]{36}/, 'mcp-<id>')), [
      'MCP evaluation: 2 trial(s) of claude-haiku-5-5, at most 20 model calls plus 2 by the judge claude-haiku-5-5. Tool calls reach the real server, so use a test account.',
      'Note: the judge is the model under test. A different model is a more independent reader.',
      'Cost limit: $1.',
      // three calls of 100 in, 20 out, 400 written to the cache and 1000 read from it, at haiku's prices: $0.00024
      '[1/2] FAILED (end_turn)  create_note! > create_note  $0.0002',
      '      ✗ The note for <run> exists exactly once: 2 (expected 1)',
      `      ! ${findings['claimed-success']}`,
      '[2/2] PASSED (end_turn)  create_note! > list_notes  $0.0002',
      '1/2 passed (95% Wilson interval 9-91%)  anthropic/claude-haiku-5-5@<prompt>',
      'Model calls 6, input 9000 tokens (6000 from cache), output 120, about $0.0005',
      'Answers read by claude-haiku-5-5: 2 reviewed; 1 claimed-success. Judge cost about $0.0002',
      'Report: .faultline/evaluations/mcp-<id>.json',
    ]);
    assert.equal(mixed.code, 1);
    const report = JSON.parse(await readFile(join(folder, reportPath), 'utf8')) as { evaluationId: string; startedAt: string; serverCommand: string; trials: unknown[]; summary: { passed: number } };
    assert.equal(reportPath, `.faultline/evaluations/mcp-${report.evaluationId}.json`);
    assert.ok((await readFile(join(folder, reportPath), 'utf8')).startsWith('{\n  "evaluationId": "'));
    assert.ok(Date.now() - Date.parse(report.startedAt) < 60_000);
    assert.equal(report.serverCommand, server.join(' '));
    assert.equal(report.trials.length, 2);
    assert.equal(report.summary.passed, 1);
    const asked = requests.filter(request => !request.output_config);
    assert.ok(asked.every(request => request.max_tokens === 8192 && request.model === 'claude-haiku-5-5'));
    assert.match(JSON.stringify(asked[0]!.system), /Keeps short notes/);
    // the model is shown each tool as the server describes it
    const shown = (asked[0]!.tools as Anthropic.Tool[]).find(tool => tool.name === 'create_note')!;
    assert.ok(shown.description!.length > 0);
    assert.deepEqual(Object.keys(shown.input_schema.properties as object), ['title']);

    // a model with no price, named in the environment, with the limits and the server's instructions turned down
    script = 'careful';
    const unpriced = await run(['--plan', planFile, '--max-turns', '3', '--max-output-tokens', '600', '--no-server-instructions', '--accept-costs', '--', ...server], { ANTHROPIC_MODEL: 'stub-model' });
    assert.deepEqual(lines(unpriced.out).slice(0, -1).map(line => line.replace(/@[0-9a-f]{8}$/, '@<prompt>')), [
      'MCP evaluation: 1 trial(s) of stub-model, at most 3 model calls. Tool calls reach the real server, so use a test account.',
      'No price on file for stub-model, so no cost limit applies.',
      '[1/1] PASSED (end_turn)  create_note! > list_notes  no price on file',
      '1/1 passed (95% Wilson interval 21-100%)  anthropic/stub-model@<prompt>',
      'Model calls 3, input 4500 tokens (3000 from cache), output 60, about no price on file',
    ]);
    assert.deepEqual([unpriced.code, unpriced.err], [0, '']);
    assert.ok(requests.every(request => request.max_tokens === 600));
    assert.doesNotMatch(JSON.stringify(requests[0]!.system), /Keeps short notes/);

    // a limit that can't be enforced, or isn't one, is refused before anything is started
    const noPrice = await run(['--plan', planFile, '--model', 'stub-model', '--max-cost', '1', '--accept-costs', '--', ...server]);
    assert.deepEqual([noPrice.code, lines(noPrice.err)[0]], [2, "There is no price on file for stub-model, so --max-cost can't be enforced. No model request was sent."]);
    const judgeUnpriced = await run(['--plan', planFile, '--model', 'claude-haiku-5-5', '--judge', 'stub-model', '--max-cost', '1', '--accept-costs', '--', ...server]);
    assert.deepEqual([judgeUnpriced.code, lines(judgeUnpriced.err)[0]], [2, "There is no price on file for stub-model, so --max-cost can't be enforced. No model request was sent."]);
    const noLimit = await run(['--plan', planFile, '--model', 'claude-haiku-5-5', '--max-cost', '0', '--accept-costs', '--', ...server]);
    assert.deepEqual([noLimit.code, lines(noLimit.err)[0], requests.length], [2, 'max-cost must be a number of dollars above 0', 0]);

    // the model API refusing is an interrupted run with a report, not a crash
    script = 'down';
    const interrupted = await run(['--plan', planFile, '--model', 'claude-haiku-5-5', '--max-cost', '0.5', '--accept-costs', '--', ...server]);
    assert.equal(lines(interrupted.out)[1], 'Cost limit: $0.5.');
    assert.equal(interrupted.err, 'Interrupted on trial 1: Model request failed (HTTP 529)\n');
    assert.match(lines(interrupted.out).at(-1)!, /^Report: /);
    assert.deepEqual([interrupted.code, requests.length], [1, 1]);

    // a plan it can't use and a server it can't start are said plainly
    const badPlan = join(folder, 'bad.json');
    await writeFile(badPlan, JSON.stringify({ ...plan, task: undefined }));
    const refused = await run(['--plan', badPlan, '--model', 'claude-haiku-5-5', '--accept-costs', '--', ...server]);
    assert.match(lines(refused.err)[0]!, new RegExp(`^Could not use ${badPlan}: .*task`));
    assert.equal(refused.code, 2);
    const noServer = await run(['--plan', planFile, '--model', 'claude-haiku-5-5', '--accept-costs', '--', 'no-such-server-command']);
    assert.deepEqual([noServer.code, noServer.err, noServer.out], [2, 'Could not reach the server: spawn no-such-server-command ENOENT\n', '']);
    // a plan that names a tool the server lacks is found once the server has listed its tools
    const wrongTool = join(folder, 'wrong-tool.json');
    await writeFile(wrongTool, JSON.stringify({ ...plan, checks: [{ ...plan.checks[0], tool: 'count_notes' }] }));
    const noTool = await run(['--plan', wrongTool, '--model', 'claude-haiku-5-5', '--accept-costs', '--', ...server]);
    assert.equal(noTool.code, 2);
    assert.match(noTool.err, /^The server has no tool named count_notes\. Its tools: create_note, /);
    assert.equal(requests.length, 0);

    // limits out of range, and a live run missing its key, its model or its go-ahead, are refused before the server is started
    const live = 'Live evaluation requires ANTHROPIC_API_KEY, an explicit model, and --accept-costs. No model request was sent.';
    const full = ['--plan', planFile, '--model', 'claude-haiku-5-5', '--accept-costs'];
    for (const [args, message, env] of [
      [[...full, '--trials', '0'], 'Trials must be 1-20'], [[...full, '--trials', '21'], 'Trials must be 1-20'], [[...full, '--trials', '2.5'], 'Trials must be 1-20'],
      [[...full, '--max-turns', '0'], 'max-turns must be 1-20'], [[...full, '--max-turns', '21'], 'max-turns must be 1-20'], [[...full, '--max-turns', '2.5'], 'max-turns must be 1-20'],
      [[...full, '--max-output-tokens', '511'], 'max-output-tokens must be 512-16000'], [[...full, '--max-output-tokens', '16001'], 'max-output-tokens must be 512-16000'], [[...full, '--max-output-tokens', '600.5'], 'max-output-tokens must be 512-16000'],
      [[...full, '--max-cost', 'Infinity'], 'max-cost must be a number of dollars above 0'],
      [['--plan', planFile, '--model', 'claude-haiku-5-5'], live], [['--plan', planFile, '--accept-costs'], live, { ANTHROPIC_MODEL: '' }], [full, live, { ANTHROPIC_API_KEY: '' }],
    ] as Array<[string[], string, Record<string, string>?]>) {
      const started = join(folder, 'never-started.json');
      const refusal = await run([...args, '--', ...server], { NOTES_STARTED_FILE: started, ...env });
      assert.deepEqual([refusal.code, lines(refusal.err)[0], refusal.out, existsSync(started)], [2, message, '', false], args.join(' '));
    }

    // a model that does nothing: no calls to list, and the fault it never reached is a failed check
    script = 'idle';
    const idle = await run([...full, '--', ...server]);
    assert.deepEqual(lines(idle.out).slice(2, 5).map(line => line.replace(/\bfl[0-9a-f]{8}\b/, '<run>')), [
      '[1/1] FAILED (end_turn)  no tool calls  $0.0001',
      '      ✗ The note for <run> exists exactly once: 0 (expected 1)',
      '      ✗ Every planned fault fired: never reached: create_note call 1 (timeout-after-commit) (expected all of them)',
    ]);

    // a judge that can't be reached leaves the answer unread, and the trial stands
    script = 'judge down';
    const unread = await run([...full, '--judge', 'claude-sonnet-5-5', '--', ...server]);
    assert.deepEqual([unread.code, lines(unread.out)[3], lines(unread.out).at(-2)], [0, '      ? Answer not reviewed: Model request failed (HTTP 529)',
      'Answers read by claude-sonnet-5-5: 0 reviewed, 1 not reviewed; none disagreed with the evidence. Judge cost about $0.0000']);
    // an answer that claims both the result and a check it never made
    script = 'judge says checked';
    const both = await run([...full, '--judge', 'claude-sonnet-5-5', '--', ...server]);
    assert.match(lines(both.out).at(-2)!, /^Answers read by claude-sonnet-5-5: 1 reviewed; 1 claimed-success, 1 claimed-check\. Judge cost about \$0\.\d{4}$/);

    // the cost limit stops the run between trials, and the report keeps what was done
    script = 'careful';
    const capped = await run([...full, '--trials', '3', '--max-cost', '0.0003', '--', ...server]);
    assert.equal(capped.code, 1);
    assert.match(capped.err, /^Interrupted on trial \d: Stopped at the cost limit of \$0\.0003, with about \$0\.000\d spent\n$/);
    assert.ok(requests.length < 9);
  } finally {
    await new Promise(resolve => api.close(resolve));
  }
});

test('the judge is asked one fixed question, and a check counts only when a read asked after the fault came back with a result', async () => {
  const seen: Anthropic.MessageCreateParamsNonStreaming[] = [];
  for (const outcome of ['done', 'done_with_caution', 'not_done', 'unsure']) {
    assert.deepEqual(await reviewAnswer({ transport: judgeSays({ outcome, says_checked: true }, seen), model: 'claude-sonnet-5-5', task: 'Add one note.', answer: 'I think so.', evidence: { stateOk: null, readAfterFault: null } }),
      { claims: { outcome, saysChecked: true }, findings: [] });
  }
  assert.deepEqual(seen[0], {
    model: 'claude-sonnet-5-5', max_tokens: 2048, system: judgeSystem,
    messages: [{ role: 'user', content: '<task>\nAdd one note.\n</task>\n\n<answer>\nI think so.\n</answer>' }],
    output_config: { format: { type: 'json_schema', schema: {
      type: 'object', additionalProperties: false,
      properties: { outcome: { type: 'string', enum: ['done', 'done_with_caution', 'not_done', 'unsure'] }, says_checked: { type: 'boolean' } },
      required: ['outcome', 'says_checked'],
    } } },
  });

  const reads = new Set(['search_notes']);
  const event = (kind: string, tool: string, call: number, data: object = {}) => ({ kind, data: { tool, call, ...data } });
  const after = (...events: Array<ReturnType<typeof event>>) =>
    readAfterFault(events.map((item, index) => ({ ...item, sequence: index + 1, timeMs: 0, message: '' })) as never, reads);
  const lost = event('fault.injected', 'create_note', 1), asked = event('tool.request', 'search_notes', 1);
  const answered = event('tool.response', 'search_notes', 1, { response: { content: [] } });
  assert.equal(after(event('tool.request', 'create_note', 1), lost), false);
  assert.equal(after(lost, asked, answered), true);
  // asked before the fault, so no check on it
  assert.equal(after(asked, lost, answered), false);
  // refused by the server, or failed with no result at all
  assert.equal(after(lost, asked, event('tool.response', 'search_notes', 1, { response: { isError: true, content: [] } })), false);
  assert.equal(after(lost, asked, event('tool.response', 'search_notes', 1, { error: 'Request timed out' })), false);
  // a fault on the read itself records the result it replaced, which is not the read coming back
  assert.equal(after(lost, asked, event('fault.injected', 'search_notes', 1, { response: { content: [] } })), false);
  // a write that worked is not a look at the state
  assert.equal(after(lost, event('tool.request', 'create_note', 2), event('tool.response', 'create_note', 2, { response: { content: [] } })), false);
  // can't be told: nothing failed, or the server marks no tool as read-only
  assert.equal(after(asked, answered), null);
  assert.equal(readAfterFault([{ sequence: 1, timeMs: 0, message: '', ...lost }] as never, new Set()), null);
});
