import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { connectUpstream } from '../../packages/mcp/src/index.js';
import { connectRemote, formatSurvey, parseProbes, surveyServer, withoutSecrets } from './survey.js';

const help = `Faultline survey: does an MCP server protect against a repeated write? No model is involved.

  npm run survey -- --plan plan.json [--cwd folder] -- <server command> [server args...]
  npm run survey -- --plan plan.json --url https://server.example/mcp [--bearer-env NAME]

For each probe in the plan, the survey makes the write, loses the reply, makes the identical call again, and counts
what the server holds. A probe with "lag" also times how long a read tool takes to show a new write.

  { "probes": [{
      "write": { "tool": "create_note", "args": { "title": "Survey {{run}}" } },
      "count": { "tool": "list_notes", "pattern": "Survey {{run}}" },
      "lag": { "tool": "search_notes", "args": { "query": "Survey {{run}}" }, "find": "Survey {{run}}" },
      "cleanup": [{ "tool": "delete_note", "args": { "id": "{{match}}" }, "forEach": { "tool": "list_notes", "match": "\\"id\\":\\"([^\\"]+)\\",\\"title\\":\\"Survey {{run}}" } }]
  }] }

Writes reach the real server. Point it at a test account or a scratch folder. --cwd starts the server in a
folder of its own, for one that works on the files around it. --url is for a server reached over HTTP, and
--bearer-env names the environment variable that holds its token.`;

const fail = (message: string): never => {
  console.error(`${message}\n\n${help}`);
  process.exit(2);
};
const said = (error: unknown) => error instanceof Error ? error.message : String(error);
const options = {
  plan: { type: 'string' }, cwd: { type: 'string' }, url: { type: 'string' }, 'bearer-env': { type: 'string' },
  'lag-timeout': { type: 'string', default: '10000' }, help: { type: 'boolean', default: false },
} as const;
const read = () => {
  // an option it doesn't know is a mistake in the command, not a crash
  try { return parseArgs({ allowPositionals: true, options }); } catch (error) { return fail(said(error)); }
};
const { values, positionals } = read();
if (values.help) {
  console.log(help);
  process.exit(0);
}
const [command, ...args] = positionals;
if (!values.plan) fail('Give a plan file with --plan');
if (values.url ? command : !command) fail('Give the server command after "--", or its address with --url, not both');
if (values.url && values.cwd) fail('--cwd is for a server this command starts. It does nothing with --url');
if (values['bearer-env'] && !values.url) fail('--bearer-env goes with --url. A server started here reads its own environment');
const lagTimeoutMs = Number(values['lag-timeout']);
if (!Number.isFinite(lagTimeoutMs) || lagTimeoutMs <= 0) fail('lag-timeout must be a number of milliseconds above 0');
// the token is named, never given, so it stays out of the command line and the report
const bearer = values['bearer-env'] ? process.env[values['bearer-env']] || fail(`--bearer-env: the environment has no ${values['bearer-env']}`) : undefined;
// and a server that repeats it back, in a refusal say, doesn't get it printed or saved either
const clean = (text: string) => bearer ? text.split(bearer).join('<the token>') : text;
if (values.cwd && !(await stat(values.cwd).then(found => found.isDirectory(), () => false))) fail(`--cwd: ${values.cwd} is not a folder`);

let probes: ReturnType<typeof parseProbes>;
let note: unknown;
try {
  const plan: unknown = JSON.parse(await readFile(values.plan!, 'utf8'));
  probes = parseProbes(plan);
  note = (plan as { server?: unknown }).server;
} catch (error) {
  probes = fail(`Could not use ${values.plan}: ${said(error)}`);
}

let upstream: Client;
try {
  // a server started here is someone else's code. it keeps the environment its own credentials are in, minus the Anthropic key
  upstream = values.url ? await connectRemote(values.url, { bearer })
    : await connectUpstream(command!, args, { without: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'], cwd: values.cwd });
} catch (error) {
  console.error(clean(`Could not reach the server: ${said(error)}`));
  process.exit(2);
}
try {
  const startedAt = new Date().toISOString();
  const survey = await surveyServer({ upstream, probes, lagTimeoutMs });
  console.log(clean(formatSurvey(survey)));
  await mkdir('.faultline/surveys', { recursive: true });
  const path = `.faultline/surveys/survey-${randomUUID()}.json`;
  // a report gets passed around, so it keeps the server's host, or its program and option names, and nothing that could be a way in
  const reached = values.url ? { serverUrl: new URL(values.url).origin } : { serverCommand: withoutSecrets([command!, ...args]).join(' ') };
  // the plan's note is kept as written, because a server's name for itself is often its library's, not the package's
  await writeFile(path, clean(JSON.stringify({ startedAt, ...reached, planNote: note ?? null, ...survey }, null, 2)));
  console.log(`Report: ${path}`);
  // anything short of a clear answer on every probe, with nothing left behind, is worth a look
  process.exitCode = survey.results.some(result => result.notes.length || (result.verdict !== 'one-copy' && result.verdict !== 'second-copy')) ? 1 : 0;
} catch (error) {
  console.error(clean(said(error)));
  process.exitCode = 2;
} finally {
  await upstream.close().catch(() => undefined);
}
