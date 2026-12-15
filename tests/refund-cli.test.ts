import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scenarios } from '../src/core/types.js';
import { connectDatabase } from '../src/db/database.js';
import { RunStore } from '../src/db/store.js';

const root = process.cwd();
/** Runs the refund command in `folder`, with its database in `folder/data`. */
const cli = (folder: string, ...args: string[]) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), join(root, 'src/cli.ts'), ...args],
    { cwd: folder, env: { ...process.env, TSX_TSCONFIG_PATH: join(root, 'tsconfig.json'), FAULTLINE_DATA_DIR: join(folder, 'data'), DATABASE_URL: '' } });
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('close', code => resolve({ code, out, err }));
});

test('the refund command explains itself, and refuses what it cannot run', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'faultline-cli-'));
  const help = await cli(folder);
  assert.equal(help.code, 0);
  assert.deepEqual(help.out.split('\n').filter((_, index) => [0, 2, 8].includes(index)),
    ['Faultline: crash tests for agent tool workflows', '  npm run demo', `Scenarios: ${scenarios.join(', ')}`]);
  assert.match(help.out, /^Scenarios: \w[\w-]*, \w/m);
  const unknown = await cli(folder, 'frobnicate');
  assert.deepEqual([unknown.code, unknown.out], [2, help.out]);
  for (const args of [['run', 'no-such-scenario', 'naive'], ['run', 'timeout-after-commit', 'careless'], ['run']]) {
    assert.deepEqual(await cli(folder, ...args), { code: 2, out: '', err: 'Specify a valid scenario and strategy. Run npm run faultline for help.\n' }, args.join(' '));
  }
  // none of that opened a database
  assert.equal(existsSync(join(folder, 'data')), false);
});

test('the demo saves both runs: the broken agent fails and the fixed one passes', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'faultline-cli-'));
  const demo = await cli(folder, 'demo');
  assert.equal(demo.code, 0, demo.err);
  const saved = await readFile(join(folder, /Saved report: (\S+)/.exec(demo.out)![1]!), 'utf8');
  const report = JSON.parse(saved) as { fixture: boolean; runs: Array<{ id: string; status: string }> };
  assert.deepEqual([report.fixture, report.runs.map(run => run.status)], [true, ['failed', 'passed']]);
  // written to be read
  assert.ok(saved.startsWith('{\n  "fixture": true,\n  "runs": [\n'));
  // the database is where it was told to be, not in the working folder
  assert.deepEqual([existsSync(join(folder, 'data')), existsSync(join(folder, '.faultline/data'))], [true, false]);

  // one run exits by its own result
  assert.equal((await cli(folder, 'run', 'timeout-after-commit', 'naive')).code, 1);
  assert.equal((await cli(folder, 'run', 'timeout-after-commit', 'resilient')).code, 0);
  const history = await cli(folder, 'history');
  assert.ok(report.runs.every(run => history.out.includes(run.id)), history.out);

  const none = await cli(folder, 'regressions');
  assert.deepEqual([none.code, none.out], [0, 'No regressions. No agent version passes a scenario less often than the version before it.\n']);
});

test('a regression in the database is printed and exits 1', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'faultline-cli-'));
  const db = await connectDatabase({ directory: join(folder, 'data') });
  const store = new RunStore(db);
  await store.migrate();
  const record = (agentVersion: string, status: 'passed' | 'failed', minute: number) => store.save({
    id: crypto.randomUUID(), scenario: 'rate-limit', agentVersion, startedAt: new Date(Date.parse('2026-11-01T00:00:00Z') + minute * 60_000).toISOString(), durationMs: 1,
    status, result: { status: 'completed' }, events: [], refunds: [], assertions: [],
  });
  await record('agent/v1', 'passed', 1);
  await record('agent/v2', 'failed', 2);
  await db.close();

  const found = await cli(folder, 'regressions');
  assert.equal(found.code, 1);
  assert.match(found.out, /agent\/v1.*agent\/v2/s);
  assert.doesNotMatch(found.out, /No regressions/);
});
