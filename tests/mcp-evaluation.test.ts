import test from 'node:test';
import assert from 'node:assert/strict';
import type Anthropic from '@anthropic-ai/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ClaudeResponse, ClaudeTransport } from '../src/agents/anthropic.js';
import { addUsage, claudeTools, defaultSystem, noUsage, truncatedReminder } from '../src/agents/mcp.js';
import { compareAnswer, judgeSystem } from '../src/evaluation/answers.js';
import { estimateCost, evaluateMcp, planForRun } from '../src/evaluation/mcp.js';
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
  const content = request.messages.at(-1)!.content;
  return typeof content === 'string' ? [] : content.filter((block): block is Anthropic.ToolResultBlockParam => block.type === 'tool_result');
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
  // the interrupted call was still paid for
  assert.equal(evaluation.summary.usage.modelCalls, 4);
  assert.equal(evaluation.summary.passed, 1);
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
});

test('MCP tool names and schemas are made safe for the Claude API', () => {
  const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' as const, properties: { title: { type: 'string' } } };
  const tools: Tool[] = [
    { name: 'notes.create/now', description: 'Create.', inputSchema: schema },
    { name: 'notes_create_now', inputSchema: schema },
    { name: 'x'.repeat(80), inputSchema: schema },
  ];
  const converted = claudeTools(tools);
  assert.deepEqual(converted.tools.map(tool => tool.name), ['notes_create_now', 'notes_create_now_2', 'x'.repeat(64)]);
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
