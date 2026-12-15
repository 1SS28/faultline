import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scenarios } from '../src/core/types.js';
import { connectDatabase } from '../src/db/database.js';
import { RunStore } from '../src/db/store.js';

const root = process.cwd();
/** Runs the evaluation command in `folder`, with its database in `folder/data` and no key of the user's in reach. */
const evaluate = (folder: string, args: string[], env: Record<string, string | undefined> = {}) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), join(root, 'src/evaluation/cli.ts'), ...args], { cwd: folder, env: {
    ...process.env, TSX_TSCONFIG_PATH: join(root, 'tsconfig.json'), FAULTLINE_DATA_DIR: join(folder, 'data'), DATABASE_URL: '',
    ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', ANTHROPIC_MODEL: '', OPENAI_MODEL: '', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', OPENAI_BASE_URL: 'http://127.0.0.1:9', ...env,
  } });
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('close', code => resolve({ code, out, err }));
});
type Saved = { evaluationId: string; provider: string; model: string | null; startedAt: string; plannedTrials: number; completedTrials: number; executionError: string | null;
  interruptedTrial: { scenario: string; trial: number; metadata: Record<string, unknown> } | null; runs: Array<{ id: string; agentVersion: string; status: string; scenario: string; metadata: Record<string, unknown> }> };
const reportOf = async (folder: string, out: string) => {
  const text = await readFile(join(folder, /Report: (\S+)/.exec(out)![1]!), 'utf8');
  return { text, report: JSON.parse(text) as Saved };
};

test('the evaluation command refuses a flag it cannot use before it opens anything, with exit 2', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'faultline-evaluate-'));
  const live = (name: string) => `Live evaluation requires ${name}, an explicit model, and --accept-costs. No model request was sent.`;
  const key = { ANTHROPIC_API_KEY: 'test-key-123' };
  for (const [args, message, env] of [
    [['--agent', 'careless'], 'Agent must be naive or resilient'], [['--prompt', 'clever'], 'Prompt must be baseline or recovery'],
    [['--trials', '0'], 'Trials must be 1-20'], [['--trials', '21'], 'Trials must be 1-20'], [['--trials', '1.5'], 'Trials must be 1-20'],
    [['--max-turns', '0'], 'max-turns must be 1-12'], [['--max-turns', '13'], 'max-turns must be 1-12'], [['--max-turns', '2.5'], 'max-turns must be 1-12'],
    [['--max-output-tokens', '127'], 'max-output-tokens must be 128-16000'], [['--max-output-tokens', '16001'], 'max-output-tokens must be 128-16000'], [['--max-output-tokens', '500.5'], 'max-output-tokens must be 128-16000'],
    [['--scenario', 'no-such-scenario'], `Unknown scenario. Scenarios: ${scenarios.join(', ')}`],
    // a live run needs all three, and says which key it wanted
    [['--provider', 'anthropic', '--model', 'claude-test', '--accept-costs'], live('ANTHROPIC_API_KEY')],
    [['--provider', 'anthropic', '--model', 'claude-test'], live('ANTHROPIC_API_KEY'), key],
    [['--provider', 'anthropic', '--accept-costs'], live('ANTHROPIC_API_KEY'), key],
    [['--provider', 'openai', '--model', 'gpt-test', '--accept-costs'], live('OPENAI_API_KEY'), key],
  ] as Array<[string[], string, Record<string, string>?]>) {
    const refused = await evaluate(folder, args, env);
    assert.deepEqual([refused.code, refused.err.split('\n')[0], refused.out], [2, message, ''], args.join(' '));
  }
  assert.equal(existsSync(join(folder, 'data')), false);
  const help = await evaluate(folder, ['--help']);
  assert.deepEqual([help.code, help.out.split('\n')[0], help.err], [0, 'Faultline evaluation', '']);
});

test('with no flags the evaluation runs the fixed fixture once on every scenario, and saves what it ran', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'faultline-evaluate-'));
  const plain = await evaluate(folder, []);
  assert.deepEqual([plain.code, plain.err], [0, '']);
  assert.equal(plain.out.split('\n')[0], `fixture evaluation: ${scenarios.length} trial(s), at most 0 model calls.`);
  const { text, report } = await reportOf(folder, plain.out);
  assert.ok(text.startsWith('{\n  "evaluationId": "'));
  assert.deepEqual([report.provider, report.model, report.plannedTrials, report.completedTrials, report.executionError, report.interruptedTrial], ['fixture', null, scenarios.length, scenarios.length, null, null]);
  assert.ok(Math.abs(Date.parse(report.startedAt) - Date.now()) < 60_000);
  assert.deepEqual(report.runs.map(run => [run.scenario, run.status, run.metadata]), scenarios.map(scenario => [scenario, 'passed', { provider: 'fixture', evaluationId: report.evaluationId, trial: 1 }]));
  // fixtures have no stop reasons to break out
  assert.doesNotMatch(plain.out, /stop reasons/);
  assert.equal(existsSync(join(folder, 'data')), true);

  // one scenario, the broken fixture, twice: both fail, and that is the exit code
  const broken = await evaluate(folder, ['--scenario', 'timeout-after-commit', '--agent', 'naive', '--trials', '2']);
  assert.equal(broken.code, 1);
  const twice = (await reportOf(folder, broken.out)).report;
  assert.deepEqual(twice.runs.map(run => [run.scenario, run.status, run.metadata.trial]), [['timeout-after-commit', 'failed', 1], ['timeout-after-commit', 'failed', 2]]);
  // every run of both evaluations is in the database as well as in its report
  const db = await connectDatabase({ directory: join(folder, 'data') });
  try {
    assert.deepEqual((await new RunStore(db).list()).map(run => run.id).sort(), [...report.runs, ...twice.runs].map(run => run.id).sort());
  } finally { await db.close(); }

  // with no folder named for the database, it is made under the working folder
  const fresh = await mkdtemp(join(tmpdir(), 'faultline-evaluate-'));
  const kept = await evaluate(fresh, ['--scenario', 'baseline'], { FAULTLINE_DATA_DIR: undefined });
  assert.equal(kept.code, 0, kept.err);
  assert.equal(existsSync(join(fresh, '.faultline/data/PG_VERSION')), true);
});

test('a live evaluation sends the limits it was given, names the model in its report, and says where it was cut short', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'faultline-evaluate-'));
  const asked: Array<{ path: string; body: Record<string, unknown> }> = [];
  let overloaded = false, finishOn = 0;
  // each model only ever waits, so a trial runs to its turn limit, unless it is the request told to finish
  const stub = createServer(async (request, reply) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    asked.push({ path: request.url!, body: JSON.parse(text) });
    if (overloaded) { reply.writeHead(529, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"overloaded_error","message":"busy"}}'); return; }
    const n = asked.length;
    const [name, input] = n === finishOn ? ['finish', { status: 'escalated' }] : ['wait', { milliseconds: 1 }];
    reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(request.url!.includes('messages')
      ? { id: `msg_${n}`, type: 'message', role: 'assistant', model: 'claude-test', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `toolu_${n}`, name, input }], usage: { input_tokens: 100, output_tokens: 20 } }
      : { id: `resp_${n}`, status: 'completed', output: [{ type: 'function_call', call_id: `call_${n}`, name: 'wait', arguments: '{"milliseconds":1}' }], usage: { input_tokens: 100, output_tokens: 20 } }));
  });
  await new Promise<void>(resolve => stub.listen(0, '127.0.0.1', resolve));
  const at = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  try {
    // the second trial finishes on its first turn
    finishOn = 3;
    const claude = await evaluate(folder, ['--provider', 'anthropic', '--scenario', 'baseline', '--trials', '2', '--max-turns', '2', '--max-output-tokens', '256', '--prompt', 'baseline', '--accept-costs'],
      { ANTHROPIC_API_KEY: 'test-key-123', ANTHROPIC_MODEL: 'claude-test', ANTHROPIC_BASE_URL: at });
    assert.equal(claude.code, 1, claude.err);
    const lines = claude.out.split('\n');
    assert.equal(lines[0], 'anthropic evaluation: 2 trial(s), at most 4 model calls.');
    assert.match(lines[1]!, /^baseline \[1\/2\] FAILED \(turn_budget_exhausted\) [0-9a-f-]{36}$/);
    assert.ok(lines.includes('baseline stop reasons: turn_budget_exhausted 1, finish_tool 1'), claude.out);
    assert.deepEqual(asked.map(request => [request.path, request.body.model, request.body.max_tokens]), Array(3).fill(['/v1/messages', 'claude-test', 256]));
    const { report } = await reportOf(folder, claude.out);
    assert.deepEqual([report.provider, report.model, report.plannedTrials, report.completedTrials, report.executionError, report.interruptedTrial], ['anthropic', 'claude-test', 2, 2, null, null]);
    assert.deepEqual(report.runs.map(run => [run.metadata.evaluationId, run.metadata.trial, run.metadata.maxTurns, run.metadata.maxOutputTokens, run.metadata.promptVariant, run.metadata.modelCalls]),
      [1, 2].map(trial => [report.evaluationId, trial, 2, 256, 'baseline', 3 - trial]));
    // a version is the provider, model and prompt, and the start of the hash of what the prompt says
    assert.match(report.runs[0]!.agentVersion, /^anthropic\/claude-test\/baseline@[0-9a-f]{8}$/);

    // the model named on the command line wins over the one in the environment
    asked.length = finishOn = 0;
    const openai = await evaluate(folder, ['--provider', 'openai', '--model', 'gpt-test', '--scenario', 'baseline', '--max-turns', '3', '--max-output-tokens', '300', '--accept-costs'],
      { OPENAI_API_KEY: 'sk-test-123', OPENAI_MODEL: 'gpt-other', OPENAI_BASE_URL: at });
    assert.equal(openai.code, 1, openai.err);
    assert.deepEqual(asked.map(request => [request.path, request.body.model, request.body.max_output_tokens]), Array(3).fill(['/responses', 'gpt-test', 300]));
    assert.equal(openai.out.split('\n')[0], 'openai evaluation: 1 trial(s), at most 3 model calls.');
    assert.match(openai.out, /baseline stop reasons: turn_budget_exhausted 1/);

    // cut short on its first model call: the report says so, and which trial was under way
    overloaded = true;
    const cut = await evaluate(folder, ['--provider', 'anthropic', '--model', 'claude-test', '--scenario', 'rate-limit', '--trials', '2', '--accept-costs'], { ANTHROPIC_API_KEY: 'test-key-123', ANTHROPIC_BASE_URL: at });
    assert.deepEqual([cut.code, cut.err], [1, 'Model request failed (HTTP 529)\n']);
    const stopped = (await reportOf(folder, cut.out)).report;
    assert.deepEqual([stopped.plannedTrials, stopped.completedTrials, stopped.executionError, stopped.runs.length], [2, 0, 'Model request failed (HTTP 529)', 0]);
    assert.deepEqual([stopped.interruptedTrial?.scenario, stopped.interruptedTrial?.trial, stopped.interruptedTrial?.metadata.model], ['rate-limit', 1, 'claude-test']);
  } finally {
    stub.closeAllConnections();
    await new Promise(resolve => stub.close(resolve));
  }
});
