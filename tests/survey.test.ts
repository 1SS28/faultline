import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { connectRemote, formatSurvey, parseProbes, probeTools, surveyServer as surveyWithSecondLook, withoutSecrets } from '../src/survey/survey.js';
import { notesServer } from './fixtures/notes-server.js';

// after the repeat the count is read again a second later. these servers answer at once, so the tests skip that unless it is what they test
const surveyServer = (options: Parameters<typeof surveyWithSecondLook>[0]) => surveyWithSecondLook({ settleMs: 0, ...options });

async function connectNotes() {
  const { server, notes } = notesServer();
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const upstream = new Client({ name: 'survey', version: '1' });
  await upstream.connect(clientSide);
  return { upstream, notes };
}

const count = { tool: 'list_notes', pattern: 'Survey {{run}}' };
const cleanup = [{ tool: 'delete_note', args: { id: '{{match}}' }, forEach: { tool: 'list_notes', match: '"id":"(note_\\d+)","title":"Survey {{run}}"' } }];
const plain = { write: { tool: 'create_note', args: { title: 'Survey {{run}}' } }, count, cleanup };
const keyed = {
  name: 'create_note_once, same key', write: { tool: 'create_note_once', args: { title: 'Survey {{run}}', key: '{{run}}' } }, count, cleanup,
  lag: { tool: 'search_notes', args: { query: 'Survey {{run}}' }, find: 'Survey {{run}}' },
};

test('a repeated write makes a second copy on one tool, and not on the one that takes a key', async () => {
  const { upstream, notes } = await connectNotes();
  const survey = await surveyServer({ upstream, probes: parseProbes({ probes: [plain, keyed] }) });

  assert.deepEqual([survey.server, survey.instructions], ['notes 1.0.0', 'Keeps short notes.']);
  assert.deepEqual(survey.results.map(result => [result.name, result.verdict, result.copies, result.declared.idempotent, result.keyFields, result.error]), [
    ['create_note', 'second-copy', 2, null, [], null],
    ['create_note_once, same key', 'one-copy', 1, null, ['key'], null],
  ]);
  // what the second call came back with is kept, since a refusal there is how some servers protect themselves
  assert.deepEqual(survey.results.map(result => result.repeat?.failed), [false, false]);
  // the count is also read before the write and after the first one, so the last count can be trusted
  assert.deepEqual(survey.results.map(result => result.counted), [{ before: 0, afterFirst: 1, afterRepeat: [2] }, { before: 0, afterFirst: 1, afterRepeat: [1] }]);
  // the keyed probe also timed the search: the first read after the write showed it
  assert.equal(survey.results[1]!.lag?.polls, 1);
  // each probe cleans up after itself, the timing run included
  assert.equal(notes.length, 0);
  assert.equal(formatSurvey(survey), [
    'notes 1.0.0',
    '  create_note: says nothing about repeats; the repeat made a second copy (2 found)',
    '  create_note_once, same key: says nothing about repeats; the repeat made no second copy (1 found); a read right after the write showed it',
  ].join('\n'));
});

// a server whose write tool claims what it is told to, and whose reads can be made to mislead in the ways real ones do
function fake(options: {
  idempotent?: boolean; refuseRepeats?: boolean | 'as a protocol error'; deleteFails?: boolean;
  /** how many searches after a write come back empty, whether an empty read names what was asked for, and whether a search with nothing saved fails */
  showAfter?: number; echoes?: boolean; searchFailsWhenEmpty?: boolean;
  /** the list leaves out the newest writes, prints every title twice, fails while nothing is saved, or fails from its nth call on */
  listBehind?: number; listTwice?: boolean; listFailsWhenEmpty?: boolean; listFailsFrom?: number;
  /** the list shows the first write at once and a later one only this long after it was made */
  laterWritesShowAfterMs?: number;
  /** a repeat replaces the first copy, and the list goes on showing the old one for this long */
  replaces?: boolean; oldCopyShowsForMs?: number;
  /** with two saved, the list shows one and then two, turn about. and the search refuses once there is something to find */
  listFlips?: boolean; searchRefusedOnceWritten?: boolean;
} = {}) {
  const saved: string[] = [], madeAt: number[] = [];
  let searches = 0, lists = 0, flips = 0, ghostUntil = 0;
  const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
  const no = (text: string) => ({ ...ok(text), isError: true });
  const upstream = {
    getServerVersion: () => ({ name: 'fake', version: '1' }), getInstructions: () => undefined,
    listTools: async () => ({ tools: [
      { name: 'create', inputSchema: { type: 'object' as const, properties: { title: {}, request_id: {}, ids: {}, video: {} } }, annotations: { idempotentHint: options.idempotent } },
      ...['list', 'search', 'clear'].map(name => ({ name, inputSchema: { type: 'object' as const } })),
    ] }),
    callTool: async (request: { name: string; arguments?: Record<string, unknown> }) => {
      const asked = String(request.arguments?.title ?? request.arguments?.query ?? '');
      if (request.name === 'clear') return options.deleteFails ? no('the store is locked') : (saved.length = madeAt.length = 0, ok('cleared'));
      if (request.name === 'create') {
        if (options.refuseRepeats === 'as a protocol error' && saved.includes(asked)) throw new Error('MCP error -32602: already exists');
        if (options.refuseRepeats && saved.includes(asked)) return no('already exists');
        if (options.replaces && saved.includes(asked)) return (ghostUntil = performance.now() + (options.oldCopyShowsForMs ?? 0), ok('replaced'));
        saved.push(asked);
        madeAt.push(performance.now());
        return ok('saved');
      }
      if (request.name === 'search' && options.searchFailsWhenEmpty && !saved.length) return no('no index yet');
      if (request.name === 'search' && options.searchRefusedOnceWritten && saved.length) return no('rate limit');
      if (request.name === 'list' && ((options.listFailsWhenEmpty && !saved.length) || ++lists >= (options.listFailsFrom ?? Infinity))) return no(saved.length ? 'the list is down' : 'nothing to list');
      const settled = [
        ...saved.filter((_, index) => index === 0 || performance.now() - madeAt[index]! >= (options.laterWritesShowAfterMs ?? 0)),
        ...(performance.now() < ghostUntil ? [saved[0]!] : []),
      ].slice(0, options.listFlips && saved.length > 1 && ++flips % 2 ? 1 : undefined);
      const shown = request.name === 'search' ? (saved.length && ++searches > (options.showAfter ?? 0) ? saved : []) : settled.slice(0, settled.length - (options.listBehind ?? 0));
      if (options.echoes && !shown.length) return ok(`Nothing found for ${asked}`);
      return ok(JSON.stringify(options.listTwice ? [...shown, ...shown] : shown));
    },
  };
  return { upstream: upstream as never, saved };
}
const fakeProbe = { write: { tool: 'create', args: { title: 'Survey {{run}}' } }, count: { tool: 'list', pattern: 'Survey {{run}}' } };
const timed = { ...fakeProbe, lag: { tool: 'search', find: 'Survey {{run}}' } };

test('a tool that declares itself safe to repeat and is not is called out', async () => {
  const survey = await surveyServer({ ...fake({ idempotent: true }), probes: parseProbes({ probes: [fakeProbe] }) });
  // "ids" is a key a caller picks. "video" only has the letters in it
  assert.deepEqual([survey.results[0]!.declared.idempotent, survey.results[0]!.verdict, survey.results[0]!.keyFields], [true, 'second-copy', ['request_id', 'ids']]);
  assert.match(formatSurvey(survey), /create: says a repeat is safe; the repeat made a second copy \(2 found\)  <- not what it declares/);
  // one that says it isn't safe is only being honest
  const honest = await surveyServer({ ...fake({ idempotent: false }), probes: parseProbes({ probes: [fakeProbe] }) });
  assert.match(formatSurvey(honest), /create: says a repeat is not safe; the repeat made a second copy \(2 found\)$/);
});

test('a repeat the server turns away is counted as no second copy, and the error is reported', async () => {
  const survey = await surveyServer({ ...fake({ refuseRepeats: true }), probes: parseProbes({ probes: [fakeProbe] }) });
  assert.deepEqual([survey.results[0]!.verdict, survey.results[0]!.copies, survey.results[0]!.repeat], ['one-copy', 1, { failed: true, text: 'already exists' }]);
  assert.match(formatSurvey(survey), /create: says nothing about repeats; the repeat made no second copy \(1 found, and the repeat came back as an error\)$/);
});

test('a count that cannot be trusted is not turned into a verdict', async () => {
  const line = async (options: Parameters<typeof fake>[0], probe: object = fakeProbe) => {
    const server = fake(options);
    const survey = await surveyServer({ ...server, probes: parseProbes({ probes: [probe] }) });
    return { ...survey.results[0]!, line: formatSurvey(survey).split('\n')[1]!, saved: server.saved };
  };
  // a list one write behind shows one title while the server holds two. counted once, that read "no second copy"
  const behind = await line({ listBehind: 1 });
  assert.deepEqual([behind.verdict, behind.counted, behind.copies, behind.saved.length], ['unclear', { before: 0, afterFirst: 0, afterRepeat: [1] }, 1, 2]);
  assert.match(behind.line, /create: says nothing about repeats; the counts do not add up \(0 found after the first write, 1 after the repeat\)$/);
  // a list that prints every title twice shows two for one copy. counted once, that read "a second copy"
  const twice = await line({ listTwice: true, refuseRepeats: true, idempotent: true });
  assert.deepEqual([twice.verdict, twice.counted, twice.copies, twice.saved.length], ['unclear', { before: 0, afterFirst: 2, afterRepeat: [2] }, 2, 1]);
  assert.doesNotMatch(twice.line, /not what it declares/);
  // a read that names what it was asked for matches the pattern with nothing saved. the write is never made
  const echoed = await line({ echoes: true }, { ...fakeProbe, count: { tool: 'list', args: { query: 'Survey {{run}}' }, pattern: 'Survey {{run}}' } });
  assert.deepEqual([echoed.verdict, echoed.saved.length], [null, 0]);
  assert.match(echoed.line, /could not be tried: list already finds 1 before the write, so its pattern isn't counting copies$/);
  // a list that never shows the write
  const never = await line({ listBehind: 5 });
  assert.deepEqual([never.verdict, never.copies], ['not-saved', 0]);
  assert.match(never.line, /the count never showed the write \(0 found\)$/);
  // a count that fails with nothing written can't show it reads 0 first, so the write isn't made on its word
  const blind = await line({ listFailsWhenEmpty: true });
  assert.deepEqual([blind.verdict, blind.error, blind.saved.length], [null, 'could not be tried: the count has to work before the write, and list failed: nothing to list', 0]);
  // one that fails after both calls were made says that, and keeps what it had read
  const cut = await line({ listFailsFrom: 3 });
  assert.deepEqual([cut.verdict, cut.counted, cut.repeat?.failed, cut.saved.length], [null, { before: 0, afterFirst: 1, afterRepeat: [] }, false, 2]);
  assert.match(cut.line, /create: says nothing about repeats; could not be counted: list failed: the list is down$/);
});

test('after the repeat the count has to say the same twice running, for a read that is behind', async () => {
  const probes = parseProbes({ probes: [fakeProbe] });
  const row = async (options: Parameters<typeof fake>[0], settleMs?: number, plan = probes) => {
    const server = fake(options);
    const survey = await surveyServer({ ...server, probes: plan, settleMs: settleMs ?? 0 });
    return { ...survey.results[0]!, line: formatSurvey(survey).split('\n')[1]!, held: server.saved.length };
  };
  // the list shows the second write 40ms late. one read right after the repeat says "no second copy" with two held
  const hasty = await row({ laterWritesShowAfterMs: 40 });
  assert.deepEqual([hasty.verdict, hasty.held], ['one-copy', 2]);
  const patient = await row({ laterWritesShowAfterMs: 40 }, 80);
  assert.deepEqual([patient.verdict, patient.counted, patient.copies], ['second-copy', { before: 0, afterFirst: 1, afterRepeat: [1, 2, 2] }, 2]);
  assert.match(patient.line, /the repeat made a second copy \(2 found, 1 right after the repeat\)$/);
  // a plan sets the wait for a read it knows to be slow
  const planned = await row({ laterWritesShowAfterMs: 40 }, undefined, parseProbes({ probes: [{ ...fakeProbe, count: { ...fakeProbe.count, settleMs: 80 } }] }));
  assert.equal(planned.verdict, 'second-copy');

  // the other way round: the repeat replaces the first copy and the list shows the old one for 40ms more
  const fooled = await row({ replaces: true, oldCopyShowsForMs: 40, idempotent: true });
  assert.match(fooled.line, /the repeat made a second copy \(2 found\)  <- not what it declares$/);
  const fair = await row({ replaces: true, oldCopyShowsForMs: 40, idempotent: true }, 80);
  assert.deepEqual([fair.verdict, fair.counted?.afterRepeat, fair.held], ['one-copy', [2, 1, 1], 1]);
  assert.match(fair.line, /says a repeat is safe; the repeat made no second copy \(1 found, 2 right after the repeat\)$/);

  // a count that agrees with itself straight away is read twice and no more
  const steady = await row({ refuseRepeats: true }, 20);
  assert.deepEqual(steady.counted?.afterRepeat, [1, 1]);
  assert.match(steady.line, /the repeat made no second copy \(1 found, and the repeat came back as an error\)$/);
  // and one that never holds still gets no verdict, however its last read came out
  const restless = await row({ listFlips: true }, 5);
  assert.deepEqual([restless.verdict, restless.counted?.afterRepeat, restless.held], ['unclear', [1, 2, 1, 2], 2]);
  assert.match(restless.line, /the counts do not add up \(1 found after the first write, then 1, 2, 1, 2 after the repeat\)$/);
});

test('a problem after the probe is added to its line, and the verdict stays', async () => {
  const clear = [{ tool: 'clear' }];
  // the server turns the repeat away as a protocol error, where another would send an error result
  const thrown = await surveyServer({ ...fake({ refuseRepeats: 'as a protocol error' }), probes: parseProbes({ probes: [fakeProbe] }) });
  assert.deepEqual([thrown.results[0]!.verdict, thrown.results[0]!.repeat, thrown.results[0]!.error], ['one-copy', { failed: true, text: 'MCP error -32602: already exists' }, null]);

  const stuck = await surveyServer({ ...fake({ deleteFails: true }), probes: parseProbes({ probes: [{ ...fakeProbe, cleanup: clear }] }) });
  assert.deepEqual([stuck.results[0]!.verdict, stuck.results[0]!.error, stuck.results[0]!.notes], ['second-copy', null, ['cleanup failed: clear failed: the store is locked']]);
  assert.match(formatSurvey(stuck), /create: says nothing about repeats; the repeat made a second copy \(2 found\); cleanup failed: clear failed: the store is locked$/);

  // a search whose "nothing found" names the query would show the write at once, every time. it isn't timed, and writes nothing
  const server = fake({ echoes: true, showAfter: Infinity });
  const echoed = await surveyServer({ ...server, probes: parseProbes({ probes: [{ ...fakeProbe, cleanup: clear, lag: { tool: 'search', args: { query: 'Survey {{run}}' }, find: 'Survey {{run}}' } }] }) });
  assert.deepEqual([echoed.results[0]!.verdict, echoed.results[0]!.lag, server.saved.length], ['second-copy', null, 0]);
  assert.match(formatSurvey(echoed), /\(2 found\); the read could not be timed: search already matches its pattern before the write, so it can't show when the write arrives$/);
  // one that fails with nothing written hides what it says on a miss, so it isn't timed either
  const silent = await surveyServer({ ...fake({ searchFailsWhenEmpty: true }), probes: parseProbes({ probes: [timed] }) });
  assert.deepEqual([silent.results[0]!.verdict, silent.results[0]!.lag], ['second-copy', null]);
  assert.match(silent.results[0]!.notes[0]!, /^the read could not be timed: search failed before the write, so there is no telling what it says when it finds nothing: no index yet$/);

  // a cleanup that lists and matches nothing has removed nothing, and says so
  const left = fake();
  const missed = await surveyServer({ ...left, probes: parseProbes({ probes: [{ ...fakeProbe, cleanup: [{ tool: 'clear', forEach: { tool: 'list', match: 'no such title' } }] }] }) });
  assert.deepEqual([missed.results[0]!.notes, left.saved.length], [['cleanup found nothing to act on, so what was written may still be there'], 2]);
  // a second step that finds nothing because the first cleared it all is a cleanup that worked
  const twoSteps = fake(), sweep = { tool: 'clear', forEach: { tool: 'list', match: 'Survey' } };
  const swept = await surveyServer({ ...twoSteps, probes: parseProbes({ probes: [{ ...fakeProbe, cleanup: [sweep, sweep] }] }) });
  assert.deepEqual([swept.results[0]!.notes, twoSteps.saved.length], [[], 0]);

  // reads that were all refused timed nothing, and that is said beside the count of them
  const refused = await surveyServer({ ...fake({ searchRefusedOnceWritten: true }), probes: parseProbes({ probes: [timed] }), lagIntervalMs: 10, lagTimeoutMs: 50 });
  assert.equal(refused.results[0]!.lag?.refused, refused.results[0]!.lag?.polls);
  assert.deepEqual(refused.results[0]!.notes, ['the read could not be timed: search refused every read']);
});

test('a server reached over HTTP is tried the same way, with its token in a header', async () => {
  const { server, notes } = notesServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await server.connect(transport);
  const http = createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer survey-token') { response.writeHead(401).end('no token'); return; }
    void transport.handleRequest(request, response);
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  try {
    await assert.rejects(connectRemote(url), /no token/);
    const upstream = await connectRemote(url, { bearer: 'survey-token' });
    const survey = await surveyServer({ upstream, probes: parseProbes({ probes: [plain, keyed] }) });
    assert.deepEqual(survey.results.map(result => [result.verdict, result.error]), [['second-copy', null], ['one-copy', null]]);
    assert.equal(notes.length, 0);
    await upstream.close();
  } finally {
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  }
  // a token is never sent in the clear to another machine
  await assert.rejects(connectRemote('http://mcp.example.com/mcp', { bearer: 'survey-token' }), /not an https address/);
  await assert.rejects(connectRemote('ftp://localhost/mcp'), /not an https address/);
  // and an address is never repeated back with what was in it
  await assert.rejects(connectRemote('https://someone:hunter2@mcp.example.com/mcp'), (error: Error) => /user name or password/.test(error.message) && !/hunter2|someone/.test(error.message));
  await assert.rejects(connectRemote('http://mcp.example.com/mcp?api_key=hunter2'), (error: Error) => /^http:\/\/mcp\.example\.com is not an https address/.test(error.message) && !/hunter2/.test(error.message));
});

test('a saved server command keeps the program and the names of its options, and no values', () => {
  assert.deepEqual(withoutSecrets([
    '/opt/tools/fenced.sh', 'qdrant', 'QDRANT_LOCAL_PATH=/tmp/store', 'API_KEY=abc', '/srv/mcp-server', '--api-key=sk_live_1', '--token', 'tok123',
    '--toolsets=issues', '-H', 'X-Api-Key: abc', 'stdio', '-pSecret1', 'postgres://admin:p@ss/word@db.example/app', 'sh', '-c', 'API_KEY=abc exec node server.js --jwt abc',
  ]).join(' '), 'fenced.sh … QDRANT_LOCAL_PATH=… API_KEY=… … --api-key=… --token … --toolsets=… -H … -c API_KEY=…');
  // a name is only kept when it is shaped like one
  assert.deepEqual(withoutSecrets(['node', 'x=secret', '--Weird_Flag=secret', '-secret', '--', 'eyJhbGciOiJIUzI1NiJ9.e30.abc']), ['node', '…']);
});

test('the command saves a report with no secrets in it, and says plainly what is wrong with a command it cannot use', async () => {
  // the child runs in a folder of its own, so its report doesn't land in this repository
  const folder = await mkdtemp(join(tmpdir(), 'faultline-survey-')), root = process.cwd(), tsx = import.meta.resolve('tsx');
  const run = (args: string[]) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
    // away from the repository, tsx has to be told where the tsconfig with the package paths is
    const child = spawn(process.execPath, ['--import', tsx, join(root, 'src/survey/cli.ts'), ...args], { cwd: folder, env: { ...process.env, TSX_TSCONFIG_PATH: join(root, 'tsconfig.json'), SURVEY_TOKEN: 'a-token-nobody-should-see' } });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => resolve({ code, out, err }));
  });
  const server = [process.execPath, '--import', tsx, join(root, 'tests/fixtures/notes-server.ts')];

  const done = await run(['--plan', join(root, 'plans/survey/notes.json'), '--', ...server, '--api-key=sk_test_notARealKey', 'SERVICE_TOKEN=abc123']);
  assert.equal(done.code, 0, done.err);
  assert.match(done.out, /create_note: says nothing about repeats; the repeat made a second copy \(2 found\)/);
  const report = await readFile(join(folder, /Report: (\S+)/.exec(done.out)![1]!), 'utf8');
  assert.doesNotMatch(report, /notARealKey|abc123/);
  assert.match(report, /"serverCommand": "node --import … --api-key=… SERVICE_TOKEN=…"/);
  assert.equal((JSON.parse(report) as { planNote: string }).planNote, 'node --import tsx tests/fixtures/notes-server.ts');

  // a count that finds two for one note gives no verdict, and that is not a clean exit
  const doubled = join(folder, 'doubled.json');
  await writeFile(doubled, JSON.stringify({ probes: [{ ...plain, count: { tool: 'list_notes', pattern: 'note_\\d+|Survey {{run}}' } }] }));
  const unclear = await run(['--plan', doubled, '--', ...server]);
  assert.match(unclear.out, /the counts do not add up \(2 found after the first write, 4 after the repeat\)/);
  assert.equal(unclear.code, 1);

  // a server that repeats the token back in its refusal doesn't get it printed
  const strict = createServer((request, response) => { response.writeHead(401).end(`invalid token: ${request.headers.authorization}`); });
  await new Promise<void>(resolve => strict.listen(0, '127.0.0.1', resolve));
  const turnedAway = await run(['--plan', doubled, '--url', `http://127.0.0.1:${(strict.address() as AddressInfo).port}/mcp`, '--bearer-env', 'SURVEY_TOKEN']);
  strict.closeAllConnections();
  await new Promise(resolve => strict.close(resolve));
  assert.equal(turnedAway.code, 2);
  assert.match(turnedAway.err, /Could not reach the server: .*invalid token: Bearer <the token>/);
  assert.doesNotMatch(turnedAway.out + turnedAway.err, /a-token-nobody-should-see/);

  const unknown = await run(['--plan', doubled, '--frobnicate', '--', ...server]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /^Unknown option '--frobnicate'/);
  assert.doesNotMatch(unknown.err, /node:internal|\n {4}at /);
});

test('the lag probe times how long a read takes to show a write, and says so when it never does', async () => {
  const late = await surveyServer({ ...fake({ showAfter: 2 }), probes: parseProbes({ probes: [timed] }), lagIntervalMs: 20 });
  const lag = late.results[0]!.lag!;
  assert.equal(lag.polls, 3);
  // two waits passed before the read that showed it was sent
  assert.ok(lag.afterMs !== null && lag.afterMs >= 30, String(lag.afterMs));
  // when its answer came is kept too. a slow read was sent before the write showed
  assert.ok(lag.answeredMs !== null && lag.answeredMs >= lag.afterMs, String(lag.answeredMs));
  assert.match(formatSurvey(late), /a read first showed the write after \d+ms/);

  const never = await surveyServer({ ...fake({ showAfter: Infinity }), probes: parseProbes({ probes: [timed] }), lagIntervalMs: 10, lagTimeoutMs: 60 });
  assert.equal(never.results[0]!.lag?.afterMs, null);
  assert.match(formatSurvey(never), /reads in 60ms never showed the write/);
  // the repeat is still tried, on a write of its own
  assert.equal(never.results[0]!.verdict, 'second-copy');
});

test('a write the server refuses is reported, not scored', async () => {
  const { upstream } = await connectNotes();
  const untitled = { write: { tool: 'create_note', args: { label: 'Survey {{run}}' } }, count };
  const survey = await surveyServer({ upstream, probes: parseProbes({ probes: [{ ...untitled, cleanup }] }) });
  // nothing was written, so a cleanup that finds nothing is as it should be
  assert.deepEqual([survey.results[0]!.verdict, survey.results[0]!.error, survey.results[0]!.notes], [null, 'could not be tried: the server refused the write: A note needs a title', []]);
  assert.match(formatSurvey(survey), /create_note: says nothing about repeats; could not be tried: the server refused the write/);
});

test('a survey plan is checked before anything is written', async () => {
  assert.throws(() => parseProbes({}), /needs "probes"/);
  assert.throws(() => parseProbes({ probes: [{ ...plain, write: { tool: 'create_note', args: { title: 'Survey' } } }] }), /probes\[0\]\.write must use \{\{run\}\}/);
  assert.throws(() => parseProbes({ probes: [{ ...plain, count: { tool: 'list_notes' } }] }), /probes\[0\]\.count needs "pattern"/);
  assert.throws(() => parseProbes({ probes: [{ ...plain, count: { tool: 'list_notes', pattern: '(' } }] }), /not a valid regular expression/);
  assert.throws(() => parseProbes({ probes: [{ ...plain, lag: { tool: 'search_notes' } }] }), /probes\[0\]\.lag needs "find"/);
  assert.throws(() => parseProbes({ probes: [{ ...plain, count: { ...count, settleMs: -1 } }] }), /probes\[0\]\.count\.settleMs must be a number of milliseconds, 0 or more/);
  assert.throws(() => parseProbes({ probes: [{ ...plain, checks: [] }] }), /probes\[0\] has no field "checks"/);
  assert.throws(() => parseProbes({ probes: [{ ...plain, cleanup: [{ args: {} }] }] }), /cleanup\[0\] needs a "tool" name/);
  assert.deepEqual(probeTools(parseProbes({ probes: [keyed] })), ['create_note_once', 'list_notes', 'search_notes', 'delete_note']);

  // a tool the server doesn't have stops the survey before the first write
  const { upstream, notes } = await connectNotes();
  await assert.rejects(surveyServer({ upstream, probes: parseProbes({ probes: [{ ...plain, count: { tool: 'list_note', pattern: 'x' } }] }) }), /no tool named list_note\. Its tools: create_note/);
  assert.equal(notes.length, 0);
});

test('the plans kept in plans/survey are valid, and the one for the test server runs', async () => {
  const plan = async (name: string) => parseProbes(JSON.parse(await readFile(`plans/survey/${name}`, 'utf8')));
  const names = (await readdir('plans/survey')).filter(name => name.endsWith('.json'));
  assert.ok(names.length > 1 && names.includes('notes.json'), names.join(' '));
  for (const name of names) await assert.doesNotReject(plan(name), name);

  const { upstream, notes } = await connectNotes();
  const survey = await surveyServer({ upstream, probes: await plan('notes.json') });
  assert.deepEqual(survey.results.map(result => [result.name, result.verdict, result.error]), [['create_note', 'second-copy', null], ['create_note_once, same key', 'one-copy', null]]);
  assert.equal(notes.length, 0);
});
