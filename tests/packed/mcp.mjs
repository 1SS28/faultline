// run from a folder where the packed faultline-mcp-proxy is installed. plain JavaScript, so it runs on every Node the package claims.
// started with --serve it is the server under test: one write that repeats on a retry, and one read
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
if (process.argv[2] === '--serve') {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const notes = [];
  const server = new Server({ name: 'notes', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
    { name: 'create_note', description: 'Create a note.', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
    { name: 'list_notes', description: 'List every note.', inputSchema: { type: 'object', properties: {} } },
  ] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    if (request.params.name === 'create_note') notes.push({ id: `note_${notes.length + 1}`, title: request.params.arguments.title });
    return { content: [{ type: 'text', text: JSON.stringify(notes) }] };
  });
  await server.connect(new StdioServerTransport());
} else {
  const folder = await mkdtemp(join(tmpdir(), 'faultline-packed-'));
  const server = [process.execPath, self, '--serve'];
  const lost = { tool: 'create_note', kind: 'timeout-after-commit' };
  const once = { label: 'The note exists exactly once', tool: 'list_notes', count: 'Buy milk', min: 1, max: 1 };
  /** Runs one of the package's commands. `talk` gets the child to speak to; without it stdin is closed at once. */
  const run = (name, args, { talk, env } = {}) => new Promise(resolve => {
    const child = spawn(join(process.cwd(), 'node_modules', '.bin', name), args, { cwd: folder, env: { ...process.env, ...env } });
    let out = '', err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => resolve({ code, out, err }));
    if (talk) talk(child);
    else { child.stdout.on('data', chunk => { out += chunk; }); child.stdin.end(); }
  });

  // the library
  const { connectUpstream, createFaultProxy, parsePlan } = await import('faultline-mcp-proxy');
  const plan = parsePlan({ faults: [lost], checks: [once] });
  const upstream = await connectUpstream(server[0], server.slice(1));
  const proxy = createFaultProxy({ upstream, faults: plan.faults });
  assert.equal((await proxy.callTool('create_note', { title: 'Buy milk' })).isError, true);
  await proxy.callTool('create_note', { title: 'Buy milk' });
  assert.equal(await proxy.check(plan.checks[0]), false);
  assert.equal(proxy.report().checks[0].actual, '2');
  await upstream.close();

  // the proxy command, spoken to the way an agent's host does
  const config = join(folder, 'plan.json'), report = join(folder, 'report.json');
  await writeFile(config, JSON.stringify({ faults: [lost], checks: [once] }));
  const session = await run('faultline-mcp-proxy', ['--config', config, '--report', report, '--', ...server], { talk: async child => {
    const waiting = new Map();
    let buffered = '', next = 0;
    child.stdout.on('data', chunk => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
        const message = JSON.parse(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        waiting.get(message.id)?.(message);
      }
    });
    const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const request = (method, params) => new Promise(resolve => { waiting.set(++next, resolve); send({ id: next, method, params }); });
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '1' } });
    send({ method: 'notifications/initialized' });
    const first = await request('tools/call', { name: 'create_note', arguments: { title: 'Buy milk' } });
    assert.equal(first.result.isError, true);
    await request('tools/call', { name: 'create_note', arguments: { title: 'Buy milk' } });
    child.stdin.end();
  } });
  assert.equal(session.code, 1, session.err);
  assert.match(session.err, /✗ The note exists exactly once: 2 \(expected 1\)/);
  assert.equal(JSON.parse(await readFile(report, 'utf8')).status, 'failed');

  // the survey command
  const probes = join(folder, 'survey.json');
  await writeFile(probes, JSON.stringify({ probes: [{ write: { tool: 'create_note', args: { title: 'Survey {{run}}' } }, count: { tool: 'list_notes', pattern: 'Survey {{run}}', settleMs: 0 } }] }));
  const survey = await run('faultline-mcp-survey', ['--plan', probes, '--', ...server]);
  assert.equal(survey.code, 0, survey.err);
  assert.match(survey.out, /create_note: says nothing about repeats; the repeat made a second copy \(2 found\)/);

  // the runner command. the model SDK is an optional peer and isn't installed here, which it has to say before anything is started.
  // the address is one nothing listens on, so no request could leave this machine if the SDK were there after all
  assert.equal((await run('faultline-mcp-evaluate', ['--help'])).code, 0);
  await writeFile(config, JSON.stringify({ task: 'Create a note titled "Buy milk".', faults: [lost], checks: [once] }));
  const runner = await run('faultline-mcp-evaluate', ['--plan', config, '--model', 'claude-haiku-5-5', '--accept-costs', '--', ...server],
    { env: { ANTHROPIC_API_KEY: 'not-a-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } });
  assert.equal(runner.code, 2, runner.err + runner.out);
  assert.match(runner.err, /needs the Anthropic SDK installed beside it/);

  console.log(`faultline-mcp-proxy on Node ${process.versions.node}: ok`);
}
