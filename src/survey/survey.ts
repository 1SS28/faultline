import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createFaultProxy, parsePlan, runSteps, VERSION, type Step } from '../../packages/mcp/src/index.js';

/** One call to a tool, as a plan writes it. */
export interface Call { tool: string; args?: Record<string, unknown> }
/**
 * One write tool to try. The survey loses the reply to `write`, makes the same call again, and then
 * counts how many copies the server holds. `{{run}}` anywhere becomes a fresh id, so runs don't collide.
 */
export interface Probe {
  /** What to call the row in the results. Defaults to the write tool's name. */
  name?: string;
  write: Call;
  /**
   * How to count the copies: a read tool, and a pattern to count in what it returns. After the repeat the count
   * is read again every `settleMs` until two reads in a row agree, for a read that can run behind.
   */
  count: Call & { pattern: string; settleMs?: number };
  setup?: Step[];
  cleanup?: Step[];
  /** A read tool to time: how long after a write does `find` first show up in it? `everyMs` spaces the reads, for a tool with a rate limit. */
  lag?: Call & { find: string; everyMs?: number };
}

export const verdicts = {
  'one-copy': 'The repeat made no second copy',
  'second-copy': 'The repeat made a second copy',
  'not-saved': 'The count never showed the write',
  unclear: 'The counts do not add up',
} as const;
export type Verdict = keyof typeof verdicts;

export interface ProbeResult {
  name: string;
  tool: string;
  /** What the server says about the tool in its annotations. `null` where it says nothing. */
  declared: { idempotent: boolean | null; readOnly: boolean | null; destructive: boolean | null };
  /** Input fields that look like a client-chosen id or key, which would let a caller make a repeat safe. */
  keyFields: string[];
  verdict: Verdict | null;
  /** How many the count found in the end: the last of its reads after the repeat. */
  copies: number | null;
  /**
   * The same count before the write, after the first write, and each time it was read after the repeat. A count that
   * can be trusted reads 0, then 1, then the same number twice running. A null or an empty list is a read the probe never got to.
   */
  counted: { before: number; afterFirst: number | null; afterRepeat: number[] } | null;
  /** What the second, identical call came back with. */
  repeat: { failed: boolean; text: string } | null;
  /**
   * `afterMs` is when the read that first showed the write was sent, and `answeredMs` when its answer came. Both are null
   * if the write never showed up before the probe gave up. `refused` reads came back as errors and say nothing either way.
   */
  lag: { afterMs: number | null; answeredMs: number | null; polls: number; refused: number; gaveUpAfterMs: number } | null;
  /** Why there is no verdict, when there isn't: the write could not be tried, or it was made and could not be counted. */
  error: string | null;
  /** Problems that didn't stop the probe: a read that could not be timed, a cleanup step that left something behind. */
  notes: string[];
}
export interface Survey {
  server: string | null;
  /** The server's own guidance to agents, or null if it has none. */
  instructions: string | null;
  results: ProbeResult[];
}

const textOf = (result: CallToolResult) => result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
  || JSON.stringify(result.structuredContent ?? result.content);
const fill = <T>(value: T, runId: string): T => JSON.parse(JSON.stringify(value ?? null).replaceAll('{{run}}', runId)) as T;
const fail = (message: string): never => { throw new Error(message); };
const said = (error: unknown) => error instanceof Error ? error.message : String(error);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function call(raw: unknown, path: string, also: string[] = []): Call {
  if (!isRecord(raw)) return fail(`${path} must be an object with a "tool"`);
  // a misspelled field would be dropped, and the probe would run as a different one
  const extra = Object.keys(raw).find(key => !['tool', 'args', ...also].includes(key));
  if (extra) fail(`${path} has no field "${extra}". Its fields: ${['tool', 'args', ...also].join(', ')}`);
  if (typeof raw.tool !== 'string' || !raw.tool) fail(`${path} needs a "tool" name`);
  if (raw.args !== undefined && !isRecord(raw.args)) fail(`${path}.args must be an object`);
  return { tool: raw.tool as string, args: raw.args as Record<string, unknown> | undefined };
}
function pattern(raw: Record<string, unknown>, name: string, path: string): string {
  const value = raw[name];
  if (typeof value !== 'string' || !value) return fail(`${path} needs "${name}", the text or pattern to look for`);
  try { new RegExp(value); } catch { fail(`${path}.${name} is not a valid regular expression`); }
  return value;
}

/** Validates the probes of a survey plan. Throws an Error that says what to fix. */
export function parseProbes(input: unknown): Probe[] {
  const list = isRecord(input) ? input.probes : undefined;
  if (!Array.isArray(list) || !list.length) return fail('The plan needs "probes", a list with at least one write to try');
  // "server" is a note on how the server is started. nothing reads it
  const stray = Object.keys(input as object).find(key => key !== 'probes' && key !== 'server');
  if (stray) fail(`The plan has no field "${stray}". Its fields: probes, server`);
  return list.map((raw, index): Probe => {
    const path = `probes[${index}]`;
    if (!isRecord(raw)) return fail(`${path} must be an object`);
    const extra = Object.keys(raw).find(key => !['name', 'write', 'count', 'setup', 'cleanup', 'lag'].includes(key));
    if (extra) fail(`${path} has no field "${extra}". Its fields: name, write, count, setup, cleanup, lag`);
    if (raw.name !== undefined && (typeof raw.name !== 'string' || !raw.name)) fail(`${path}.name must be text`);
    const steps = parsePlan({ setup: raw.setup ?? [], cleanup: raw.cleanup ?? [] });
    const write = call(raw.write, `${path}.write`), count = call(raw.count, `${path}.count`, ['pattern', 'settleMs']);
    const settleMs = (raw.count as Record<string, unknown>).settleMs;
    if (settleMs !== undefined && !(Number.isFinite(settleMs) && (settleMs as number) >= 0)) fail(`${path}.count.settleMs must be a number of milliseconds, 0 or more`);
    // without the id in the write, a second run would count the first run's leftovers
    if (!JSON.stringify(write).includes('{{run}}')) fail(`${path}.write must use {{run}} somewhere in its arguments, so each run writes something of its own`);
    const probe: Probe = {
      name: raw.name as string | undefined, write, setup: steps.setup, cleanup: steps.cleanup,
      count: { ...count, pattern: pattern(raw.count as Record<string, unknown>, 'pattern', `${path}.count`), settleMs: settleMs as number | undefined },
    };
    if (raw.lag === undefined) return probe;
    const lag = call(raw.lag, `${path}.lag`, ['find', 'everyMs']), everyMs = (raw.lag as Record<string, unknown>).everyMs;
    if (everyMs !== undefined && !(Number.isFinite(everyMs) && (everyMs as number) > 0)) fail(`${path}.lag.everyMs must be a number of milliseconds above 0`);
    return { ...probe, lag: { ...lag, find: pattern(raw.lag as Record<string, unknown>, 'find', `${path}.lag`), everyMs: everyMs as number | undefined } };
  });
}

/** Every tool the probes name, so a caller can refuse a misspelled one before anything is written. */
export function probeTools(probes: Probe[]): string[] {
  const steps = (list: Step[] = []) => list.flatMap(step => [step.tool, ...(step.forEach ? [step.forEach.tool] : [])]);
  return [...new Set(probes.flatMap(probe => [probe.write.tool, probe.count.tool, ...(probe.lag ? [probe.lag.tool] : []), ...steps(probe.setup), ...steps(probe.cleanup)]))];
}

// names a server might give a field that makes a repeated call safe
const keyLike = /^(ids?|key|uuid|guid)$|idempoten|dedup|request_?id|client_?(id|token|reference)|external_?id/i;

/**
 * Tries each write tool against a real MCP server, with no model involved. For each probe it loses the
 * reply to the write, repeats the identical call, and counts what the server ended up holding.
 */
export async function surveyServer(options: {
  upstream: Client; probes: Probe[]; runId?: () => string;
  /** How long the lag probe keeps asking before it gives up, and how long it waits between asks. */
  lagTimeoutMs?: number; lagIntervalMs?: number;
  /** How long the count waits between its reads after the repeat, where the plan doesn't say. 0 reads it once and takes that. */
  settleMs?: number;
}): Promise<Survey> {
  const { upstream, lagTimeoutMs = 10_000, lagIntervalMs = 200, settleMs = 1000 } = options;
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const runId = options.runId ?? (() => `fl${randomBytes(4).toString('hex')}`);
  const tools = await createFaultProxy({ upstream }).listTools();
  const missing = probeTools(options.probes).filter(name => !tools.some(tool => tool.name === name));
  if (missing.length) throw new Error(`The server has no tool named ${missing.join(', ')}. Its tools: ${tools.map(tool => tool.name).join(', ')}`);
  const info = upstream.getServerVersion();
  const results: ProbeResult[] = [];

  for (const template of options.probes) {
    const tool = tools.find(item => item.name === template.write.tool)!;
    const hint = (name: 'idempotentHint' | 'readOnlyHint' | 'destructiveHint') => tool.annotations?.[name] ?? null;
    const result: ProbeResult = {
      name: template.name ?? template.write.tool, tool: tool.name,
      declared: { idempotent: hint('idempotentHint'), readOnly: hint('readOnlyHint'), destructive: hint('destructiveHint') },
      keyFields: Object.keys((tool.inputSchema as { properties?: object }).properties ?? {}).filter(name => keyLike.test(name)),
      verdict: null, copies: null, counted: null, repeat: null, lag: null, error: null, notes: [],
    };
    results.push(result);
    const ask = async (target: Call) => upstream.callTool({ name: target.tool, arguments: target.args ?? {} }) as Promise<CallToolResult>;
    const count = async (probe: Probe) => {
      const counted = await ask(probe.count);
      if (counted.isError) throw new Error(`${probe.count.tool} failed: ${textOf(counted).slice(0, 200)}`);
      return [...textOf(counted).matchAll(new RegExp(probe.count.pattern, 'g'))].length;
    };
    // one step at a time, so a step that fails doesn't stop the ones after it from cleaning what they can
    const cleanUp = async (probe: Probe, wrote: boolean, what: string) => {
      const steps = probe.cleanup ?? [];
      let acted = false, failed = false;
      for (const step of steps) {
        try {
          // a step that lists and then finds nothing to act on has made the one call
          if (await runSteps(upstream, [step]) > 1 || !step.forEach) acted = true;
        } catch (error) {
          failed = true;
          result.notes.push(`${what} failed: ${said(error)}`);
        }
      }
      // every step looked and none found anything: after a write, that is a cleanup that missed, not one with nothing to do
      if (wrote && steps.length && !acted && !failed) result.notes.push(`${what} found nothing to act on, so what was written may still be there`);
    };

    // the lag first, on a write of its own, so the repeat below doesn't muddy what the read shows
    if (template.lag) {
      const probe = fill(template, runId());
      let wrote = false;
      try {
        await runSteps(upstream, probe.setup ?? []);
        const shows = (answer: CallToolResult) => !answer.isError && new RegExp(probe.lag!.find).test(textOf(answer));
        // a read that says "nothing found for <query>" can match the pattern by repeating the query back, so it is asked once with nothing written
        const empty = await ask(probe.lag!);
        if (empty.isError) throw new Error(`${probe.lag!.tool} failed before the write, so there is no telling what it says when it finds nothing: ${textOf(empty).slice(0, 200)}`);
        if (shows(empty)) throw new Error(`${probe.lag!.tool} already matches its pattern before the write, so it can't show when the write arrives`);
        const written = await ask(probe.write);
        if (written.isError) throw new Error(`the server refused the write: ${textOf(written).slice(0, 200)}`);
        wrote = true;
        const started = performance.now();
        let polls = 0, refused = 0, afterMs: number | null = null, answeredMs: number | null = null;
        while (afterMs === null && performance.now() - started < lagTimeoutMs) {
          const sent = performance.now() - started;
          polls++;
          const answer = await ask(probe.lag!);
          // a read the server turned away, at a rate limit say, shows nothing about the write
          if (answer.isError) refused++;
          else if (shows(answer)) [afterMs, answeredMs] = [Math.round(sent), Math.round(performance.now() - started)];
          if (afterMs === null) await pause(probe.lag!.everyMs ?? lagIntervalMs);
        }
        result.lag = { afterMs, answeredMs, polls, refused, gaveUpAfterMs: lagTimeoutMs };
        if (refused === polls) result.notes.push(`the read could not be timed: ${probe.lag!.tool} refused every read`);
      } catch (error) {
        result.notes.push(`the read could not be timed: ${said(error)}`);
      }
      await cleanUp(probe, wrote, 'cleanup after the timing');
    }

    const probe = fill(template, runId());
    // a probe that fails before its write wasn't tried. one that fails after it was tried and couldn't be counted
    let wrote = false;
    try {
      await runSteps(upstream, probe.setup ?? []);
      // counted before the write and after each call: a pattern that already matches, or a read that runs behind, would make the last count mean something else
      const before = await count(probe).catch((error: unknown) => fail(`the count has to work before the write, and ${said(error)}`));
      if (before) throw new Error(`${probe.count.tool} already finds ${before} before the write, so its pattern isn't counting copies`);
      const proxy = createFaultProxy({ upstream, faults: [{ tool: probe.write.tool, kind: 'timeout-after-commit' }] });
      const first = await proxy.callTool(probe.write.tool, probe.write.args ?? {});
      // a write the server refused was never lost, so there is nothing to repeat
      if (proxy.unusedFaults().length) throw new Error(`the server refused the write: ${textOf(first).slice(0, 200)}`);
      wrote = true;
      const counted = result.counted = { before, afterFirst: null as number | null, afterRepeat: [] as number[] };
      const afterFirst = counted.afterFirst = await count(probe);
      // some servers turn a repeat away with a protocol error where others send an error result
      const second = await proxy.callTool(probe.write.tool, probe.write.args ?? {})
        .catch((error: unknown): CallToolResult => ({ content: [{ type: 'text', text: said(error) }], isError: true }));
      result.repeat = { failed: second.isError === true, text: textOf(second).slice(0, 300) };
      // a read that is behind can miss the second copy, or still show a first one the repeat replaced.
      // so the count is read until it says the same twice running, and a count that won't hold still gives no verdict
      const wait = probe.count.settleMs ?? settleMs, looks = counted.afterRepeat;
      looks.push(await count(probe));
      for (let more = 0; wait > 0 && more < 3 && (more === 0 || looks.at(-1) !== looks.at(-2)); more++) {
        await pause(wait);
        looks.push(await count(probe));
      }
      const copies = result.copies = looks.at(-1)!, still = looks.length === 1 || copies === looks.at(-2);
      result.verdict = !still ? 'unclear' : afterFirst === 1 && copies === 1 ? 'one-copy' : afterFirst === 1 && copies === 2 ? 'second-copy' : afterFirst === 0 && copies === 0 ? 'not-saved' : 'unclear';
    } catch (error) {
      result.error = `${wrote ? 'could not be counted' : 'could not be tried'}: ${said(error)}`;
    }
    await cleanUp(probe, wrote, 'cleanup');
  }
  return { server: info ? `${info.name} ${info.version}` : null, instructions: upstream.getInstructions()?.trim() || null, results };
}

/** Connects to a server that is reached over HTTP. `bearer` is sent as its Authorization header and never leaves that server's origin. */
export async function connectRemote(url: string, options: { bearer?: string } = {}): Promise<Client> {
  const target = new URL(url);
  // the address isn't repeated in these: it is where a secret would be
  if (target.username || target.password) throw new Error('The address has a user name or password in it. Leave them out and give the token by itself');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && local)) throw new Error(`${target.protocol}//${target.host} is not an https address. Plain http is only for a server on this machine`);
  const client = new Client({ name: 'faultline-mcp-proxy', version: VERSION });
  await client.connect(new StreamableHTTPClientTransport(target, { requestInit: options.bearer ? { headers: { Authorization: `Bearer ${options.bearer}` } } : undefined }));
  return client;
}

/**
 * What a report keeps of a server command: the program's name and the names of its options and variables.
 * Every value is left out. Any of them could be a secret, and a secret can't be told from a setting by its looks.
 */
export function withoutSecrets(words: string[]): string[] {
  const gap = '…';
  const kept = words.map((word, index) => {
    if (index === 0) return word.split(/[\\/]/).pop()!;
    const named = /^(--[a-z][a-z0-9-]{0,39}|[A-Z][A-Z0-9_]{0,59})=/.exec(word);
    if (named) return `${named[1]}=${gap}`;
    return /^(--[a-z][a-z0-9-]{0,39}|-[A-Za-z]{1,2})$/.test(word) ? word : gap;
  });
  // one mark for a run of values
  return kept.filter((word, index) => word !== gap || kept[index - 1] !== gap);
}

/** One line per probe, for a terminal. */
export function formatSurvey(survey: Survey): string {
  const lines = [`${survey.server ?? 'Unnamed server'}${survey.instructions ? '' : ' (no instructions for agents)'}`];
  for (const result of survey.results) {
    const says = result.declared.idempotent === null ? 'says nothing about repeats' : result.declared.idempotent ? 'says a repeat is safe' : 'says a repeat is not safe';
    // an error on the repeat is how some servers protect themselves, and it is what a retrying agent has to read
    const refused = result.repeat?.failed ? ', and the repeat came back as an error' : '';
    // a count that changed between its reads is said, since its first read would have been the wrong answer
    const looks = result.counted?.afterRepeat ?? [];
    const late = looks.length && looks[0] !== result.copies ? `, ${looks[0]} right after the repeat` : '';
    const found = result.verdict === 'unclear' ? `${result.counted?.afterFirst} found after the first write, ${new Set(looks).size > 1 ? `then ${looks.join(', ')}` : result.copies} after the repeat` : `${result.copies} found${late}`;
    const outcome = result.verdict ? `${verdicts[result.verdict].toLowerCase()} (${found}${refused})` : result.error;
    // a tool that calls itself idempotent and isn't is the finding the survey is after
    const mismatch = result.declared.idempotent === true && result.verdict === 'second-copy' ? '  <- not what it declares' : '';
    const turnedAway = result.lag?.refused ? ` (${result.lag.refused} of the reads were refused)` : '';
    const lag = !result.lag ? '' : result.lag.afterMs === null ? `; ${result.lag.polls} reads in ${result.lag.gaveUpAfterMs}ms never showed the write${turnedAway}`
      : result.lag.polls === 1 ? '; a read right after the write showed it' : `; a read first showed the write after ${result.lag.afterMs}ms${turnedAway}`;
    lines.push(`  ${result.name}: ${says}; ${outcome}${lag}${mismatch}${result.notes.map(note => `; ${note}`).join('')}`);
  }
  return lines.join('\n');
}
