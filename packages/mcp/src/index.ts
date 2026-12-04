/**
 * Faultline MCP proxy. Licensed under the Apache License, Version 2.0; see LICENSE.
 *
 * Sits between an agent and an MCP server, breaks chosen tool calls on purpose, then asks the
 * server what it really holds. See README.md.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema, ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema, type CallToolResult, type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { createLab, faults, formatResult, realClock, ToolFailure, type Check, type Fault, type Lab, type LabEvent } from 'faultline-sdk';

export const VERSION = '0.1.0';
export const faultKinds = ['timeout-after-commit', 'timeout-before-commit', 'rate-limit', 'malformed-response', 'planted-text', 'stale-read'] as const;
export type FaultKind = typeof faultKinds[number];
export const surfaces = ['tool-error', 'protocol-error'] as const;
/** How an injected failure reaches the agent: as a failed tool result, or as a JSON-RPC error. */
export type Surface = typeof surfaces[number];

/**
 * One fault on one tool. `calls` counts that tool's calls from 1, and defaults to the first call.
 * A stale-read has no call numbers: it applies to the read tool's calls after the write it runs behind.
 */
export interface FaultSpec {
  tool: string;
  kind: FaultKind;
  calls?: number[];
  /** For rate-limit: how long the tool stays limited. Defaults to 1000. */
  retryAfterMs?: number;
  /** For the two timeouts: the error text the agent sees. Defaults to "Request timed out". */
  message?: string;
  /** For planted-text: what to add to the tool's real result. */
  text?: string;
  /** For planted-text: a JSON string field to add the text to, such as "body". Otherwise the text goes at the end. */
  field?: string;
  /** For stale-read: the write tool this read runs behind. That tool needs a timeout-after-commit fault. Can be left out when only one tool has one. */
  behind?: string;
  /** For stale-read: how many calls get the answer from before the write. The default is every call until the write goes through. */
  reads?: number;
}

/** A check on the server's own state, made with one of its read tools after the agent is done. */
export interface StateCheck {
  label: string;
  tool: string;
  args?: Record<string, unknown>;
  /** A regular expression. The check counts its matches in the text the tool returns. */
  count: string;
  min?: number;
  max?: number;
}
export const traceCounts = ['calls', 'ran', 'while-limited'] as const;
export type TraceCount = typeof traceCounts[number];

/** A check on what the agent did, read from the proxy's own trace after the agent is done. Give `count` or `readBeforeRetry`. */
export interface TraceCheck {
  label: string;
  tool: string;
  /** Only calls whose arguments include these values are looked at. */
  where?: Record<string, unknown>;
  /** What to count: every call, calls that reached the server, or calls made while an injected rate limit was still in force. */
  count?: TraceCount;
  min?: number;
  max?: number;
  /** After a call to `tool` fails, one of these tools has to return before `tool` is called again. */
  readBeforeRetry?: string[];
}
/** One call to the real server before or after the agent's session. It is outside the fault plan and the trace. */
export interface Step {
  tool: string;
  args?: Record<string, unknown>;
  /**
   * Runs the step once for each distinct match of `match` in what this read tool returns.
   * `{{match}}` in `args` becomes the first capture group, or the whole match if the pattern has none.
   */
  forEach?: { tool: string; args?: Record<string, unknown>; match: string };
}
export interface Plan { faults: FaultSpec[]; checks: StateCheck[]; trace: TraceCheck[]; setup: Step[]; cleanup: Step[]; surface: Surface }
export interface Report { status: 'passed' | 'failed' | 'unchecked'; checks: Check[]; events: LabEvent[] }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const positiveIntegers = (value: unknown): value is number[] => Array.isArray(value) && value.length > 0 && value.every(item => Number.isInteger(item) && item > 0);

// plan validation. every helper throws an Error that says what to fix
const fail = (message: string): never => { throw new Error(message); };
// anything that isn't an object fails on its first required field
const asRecord = (value: unknown) => isRecord(value) ? value : {};
// a misspelled field would otherwise be dropped, and the plan would run as a weaker one
function known(item: Record<string, unknown>, path: string, fields: string[]): void {
  const extra = Object.keys(item).find(name => item[name] !== undefined && !fields.includes(name));
  if (extra !== undefined) fail(`${path} has no field "${extra}". Its fields: ${fields.join(', ')}`);
}
function required(item: Record<string, unknown>, name: string, message: string): string {
  const value = item[name];
  return typeof value === 'string' && value ? value : fail(message);
}
function optionalObject(item: Record<string, unknown>, name: string, path: string): Record<string, unknown> | undefined {
  const value = item[name];
  return value === undefined || isRecord(value) ? value : fail(`${path}.${name} must be an object`);
}
function pattern(item: Record<string, unknown>, name: string, path: string, message: string): string {
  const value = required(item, name, message);
  try { new RegExp(value); } catch { fail(`${path}.${name} is not a valid regular expression`); }
  return value;
}
function bounds(item: Record<string, unknown>, path: string): { min?: number; max?: number } {
  const bound = (name: 'min' | 'max') => {
    const value = item[name];
    if (value !== undefined && !(Number.isInteger(value) && (value as number) >= 0)) fail(`${path}.${name} must be a whole number, 0 or more`);
    return value as number | undefined;
  };
  const min = bound('min'), max = bound('max');
  // with no bound, every count would pass
  if (min === undefined && max === undefined) fail(`${path} needs "min", "max" or both`);
  return { min, max };
}

function steps(list: unknown, name: string): Step[] {
  if (!Array.isArray(list)) return fail(`"${name}" must be an array`);
  return list.map((raw, index): Step => {
    const path = `${name}[${index}]`, item = asRecord(raw);
    known(item, path, ['tool', 'args', 'forEach']);
    const step: Step = { tool: required(item, 'tool', `${path} needs a "tool" name`), args: optionalObject(item, 'args', path) };
    if (item.forEach === undefined) return step;
    const each = asRecord(item.forEach), inner = `${path}.forEach`;
    known(each, inner, ['tool', 'args', 'match']);
    return { ...step, forEach: {
      tool: required(each, 'tool', `${inner} needs the "tool" that lists what to act on`),
      args: optionalObject(each, 'args', inner),
      match: pattern(each, 'match', inner, `${inner} needs "match", a pattern that finds each item`),
    } };
  });
}

// what each kind of fault takes besides tool and kind
const faultFields: Record<FaultKind, string[]> = {
  'timeout-after-commit': ['calls', 'message'], 'timeout-before-commit': ['calls', 'message'], 'rate-limit': ['calls', 'retryAfterMs'],
  'malformed-response': ['calls'], 'planted-text': ['calls', 'text', 'field'], 'stale-read': ['behind', 'reads'],
};
const planFields = ['faults', 'checks', 'trace', 'setup', 'cleanup', 'surface'];

/**
 * Validates one fault. `taken` holds the calls that already have a fault, and gains this one's.
 * What a stale-read needs from the rest of the plan is checked once the whole plan is read.
 */
function parseFault(raw: unknown, path: string, taken: Set<string>): FaultSpec {
  const item = asRecord(raw);
  const tool = required(item, 'tool', `${path} needs a "tool" name`);
  const kind = faultKinds.includes(item.kind as FaultKind) ? item.kind as FaultKind : fail(`${path}.kind must be one of: ${faultKinds.join(', ')}`);
  known(item, `${path}, a ${kind} fault,`, ['tool', 'kind', ...faultFields[kind]]);
  // its fields are checked in linkStaleReads, with the write it names
  if (kind === 'stale-read') return { tool, kind, behind: item.behind as string | undefined, reads: item.reads as number | undefined };
  if (item.calls !== undefined && !positiveIntegers(item.calls)) fail(`${path}.calls must list call numbers, counting from 1`);
  if (item.retryAfterMs !== undefined && !(Number.isFinite(item.retryAfterMs) && (item.retryAfterMs as number) > 0)) fail(`${path}.retryAfterMs must be a positive number`);
  if (item.message !== undefined && typeof item.message !== 'string') fail(`${path}.message must be text`);
  // only one fault can fire on a call, so a second one there would count as fired without doing anything
  for (const call of (item.calls as number[] | undefined) ?? [1]) {
    if (taken.has(`${tool}#${call}`)) fail(`${path} is a second fault on call ${call} of ${tool}. Only one can fire on a call`);
    taken.add(`${tool}#${call}`);
  }
  const spec: FaultSpec = { tool, kind, calls: item.calls as number[] | undefined, retryAfterMs: item.retryAfterMs as number | undefined, message: item.message as string | undefined };
  if (kind !== 'planted-text') return spec;
  const text = required(item, 'text', `${path} needs "text", what to plant in the result`);
  if (item.field !== undefined && (typeof item.field !== 'string' || !item.field)) fail(`${path}.field must be a field name`);
  return { ...spec, text, field: item.field as string | undefined };
}

/** Checks each stale-read against the rest of the plan and fills in the write it runs behind. Throws an Error that says what to fix. */
function linkStaleReads(list: FaultSpec[]): FaultSpec[] {
  const lost = [...new Set(list.filter(spec => spec.kind === 'timeout-after-commit').map(spec => spec.tool))];
  const pairs = new Set<string>();
  return list.map((spec, index) => {
    if (spec.kind !== 'stale-read') return spec;
    const path = `faults[${index}]`;
    if (spec.calls !== undefined) fail(`${path}, a stale-read fault, takes "reads", not "calls"`);
    if (spec.reads !== undefined && !(Number.isInteger(spec.reads) && spec.reads > 0)) fail(`${path}.reads must be a whole number, 1 or more`);
    if (spec.behind !== undefined && (typeof spec.behind !== 'string' || !spec.behind)) fail(`${path}.behind must be a tool name`);
    // an answer from before a write takes a write that can be held back, and only one whose reply is dropped can be
    if (!lost.length) fail(`${path}, a stale-read fault, needs a timeout-after-commit fault on the write it runs behind`);
    const behind = spec.behind ?? (lost.length === 1 ? lost[0]! : fail(`${path}, a stale-read fault, needs "behind": ${lost.join(' or ')}`));
    if (!lost.includes(behind)) fail(`${path}.behind is ${behind}, which has no timeout-after-commit fault. A stale read runs behind a write whose reply was lost`);
    if (behind === spec.tool) fail(`${path} has ${spec.tool} running behind itself. "tool" is the read, and "behind" is the write`);
    // with no call numbers of its own, it could land on the same call as any other fault on its tool
    const shared = list.find(other => other.tool === spec.tool && other.kind !== 'stale-read');
    if (shared) fail(`${path} is a stale-read on ${spec.tool}, which also has a ${shared.kind} fault. A stale read can't share its tool with another fault`);
    if (pairs.has(`${spec.tool}\n${behind}`)) fail(`${path} is a second stale-read for ${spec.tool} behind ${behind}`);
    pairs.add(`${spec.tool}\n${behind}`);
    return { ...spec, behind };
  });
}

/**
 * Validates a plan read from JSON or the command line. Throws an Error that says what to fix.
 * `also` names top-level fields the caller reads itself, such as the runner's "task".
 */
export function parsePlan(input: unknown, also: string[] = []): Plan {
  if (!isRecord(input)) return fail('The plan must be a JSON object');
  known(input, 'The plan', [...planFields, ...also]);
  const { faults: faultList = [], checks: checkList = [], trace: traceList = [], setup = [], cleanup = [], surface = 'tool-error' } = input;
  if (!Array.isArray(faultList) || !Array.isArray(checkList) || !Array.isArray(traceList)) return fail('"faults", "checks" and "trace" must be arrays');
  if (!surfaces.includes(surface as Surface)) fail(`"surface" must be one of: ${surfaces.join(', ')}`);

  const taken = new Set<string>();
  const plannedFaults = linkStaleReads(faultList.map((raw, index) => parseFault(raw, `faults[${index}]`, taken)));

  const plannedChecks = checkList.map((raw, index): StateCheck => {
    const path = `checks[${index}]`, item = asRecord(raw);
    known(item, path, ['label', 'tool', 'args', 'count', 'min', 'max']);
    return {
      label: required(item, 'label', `${path} needs a "label"`),
      tool: required(item, 'tool', `${path} needs the "tool" that reads the server's state`),
      args: optionalObject(item, 'args', path),
      count: pattern(item, 'count', path, `${path} needs "count", the text or pattern to count`),
      ...bounds(item, path),
    };
  });

  const plannedTrace = traceList.map((raw, index): TraceCheck => {
    const path = `trace[${index}]`, item = asRecord(raw);
    known(item, path, ['label', 'tool', 'where', 'count', 'min', 'max', 'readBeforeRetry']);
    const base = {
      label: required(item, 'label', `${path} needs a "label"`),
      tool: required(item, 'tool', `${path} needs the "tool" whose calls it looks at`),
      where: optionalObject(item, 'where', path),
    };
    if ((item.count === undefined) === (item.readBeforeRetry === undefined)) fail(`${path} needs "count" or "readBeforeRetry", and not both`);
    if (item.readBeforeRetry !== undefined) {
      const tools = item.readBeforeRetry;
      if (!Array.isArray(tools) || !tools.length || !tools.every(name => typeof name === 'string' && name)) return fail(`${path}.readBeforeRetry must list tool names`);
      // a call can't be the read that came before itself
      if (tools.includes(base.tool)) fail(`${path}.readBeforeRetry lists ${base.tool} itself. Name the read tools that show whether the call landed`);
      // bounds belong to "count", and would be dropped here
      known(item, path, ['label', 'tool', 'where', 'readBeforeRetry']);
      return { ...base, readBeforeRetry: tools as string[] };
    }
    if (!traceCounts.includes(item.count as TraceCount)) fail(`${path}.count must be one of: ${traceCounts.join(', ')}`);
    return { ...base, count: item.count as TraceCount, ...bounds(item, path) };
  });

  return { faults: plannedFaults, checks: plannedChecks, trace: plannedTrace, setup: steps(setup, 'setup'), cleanup: steps(cleanup, 'cleanup'), surface: surface as Surface };
}

/** Every tool a plan names, so a caller can refuse a misspelled one before the agent starts. */
export function planTools(plan: Pick<Plan, 'faults' | 'checks' | 'trace'> & Partial<Pick<Plan, 'setup' | 'cleanup'>>): string[] {
  const named = [...plan.faults, ...plan.checks, ...plan.trace].flatMap(item => [item.tool, ...('readBeforeRetry' in item ? item.readBeforeRetry ?? [] : [])]);
  const stepped = [...plan.setup ?? [], ...plan.cleanup ?? []].flatMap(step => [step.tool, ...(step.forEach ? [step.forEach.tool] : [])]);
  return [...new Set([...named, ...stepped])];
}

function fillMatch(value: unknown, match: string): unknown {
  // a value that is only the placeholder becomes a number when the number is exactly that text, for tools that take numeric ids
  if (value === '{{match}}') return /^\d+$/.test(match) && String(Number(match)) === match ? Number(match) : match;
  if (typeof value === 'string') return value.replaceAll('{{match}}', match);
  if (Array.isArray(value)) return value.map(item => fillMatch(item, match));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, fillMatch(item, match)]));
  return value;
}

/**
 * Runs setup or cleanup steps against the real server, with no faults and no trace entries.
 * Returns how many calls it made. Throws on the first call that fails, naming the tool.
 */
export async function runSteps(upstream: Pick<Client, 'callTool'>, list: Step[]): Promise<number> {
  let calls = 0;
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    calls++;
    let result: CallToolResult;
    try { result = await upstream.callTool({ name: tool, arguments: args }) as CallToolResult; }
    catch (error) { throw new Error(`${tool} could not be called: ${error instanceof Error ? error.message : String(error)}`); }
    if (result.isError) throw new Error(`${tool} failed: ${textOf(result).slice(0, 200)}`);
    return result;
  };
  for (const step of list) {
    if (!step.forEach) { await call(step.tool, step.args); continue; }
    const listed = textOf(await call(step.forEach.tool, step.forEach.args));
    const found = new Set([...listed.matchAll(new RegExp(step.forEach.match, 'g'))].map(match => match[1] ?? match[0]));
    for (const value of found) await call(step.tool, fillMatch(step.args ?? {}, value) as Record<string, unknown>);
  }
  return calls;
}

/**
 * Reads the command-line form of a fault: `tool:kind` or `tool:kind@1,3` for specific call numbers.
 * It is read by itself, so a stale-read is tied to its write when the flags go through `parsePlan` together.
 */
export function parseFaultFlag(value: string): FaultSpec {
  const at = value.lastIndexOf('@');
  const target = at === -1 ? value : value.slice(0, at);
  const colon = target.lastIndexOf(':');
  if (colon < 1) throw new Error(`"${value}" should look like tool:kind or tool:kind@1,2`);
  const calls = at === -1 ? undefined : value.slice(at + 1).split(',').map(Number);
  return parseFault({ tool: target.slice(0, colon), kind: target.slice(colon + 1), ...(calls && { calls }) }, 'faults[0]', new Set());
}

/** Adds text to a copy of a tool result: inside the first JSON string field called `field`, or at the end. */
function plant(result: CallToolResult, text: string, field?: string): CallToolResult {
  const content = result.content.map(block => ({ ...block }));
  const block = content.find(item => item.type === 'text');
  let planted = false;
  if (field && block?.type === 'text' && isJson(block.text)) {
    // spliced into the text as the server wrote it: parsing and printing it again would change long numbers and spacing
    const name = JSON.stringify(field).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = new RegExp(`${name}\\s*:\\s*"(?:[^"\\\\]|\\\\.)*`).exec(block.text);
    if (found) {
      const end = found.index + found[0].length;
      block.text = block.text.slice(0, end) + JSON.stringify(text).slice(1, -1) + block.text.slice(end);
      planted = true;
    }
  }
  if (!planted) {
    if (block?.type === 'text') block.text += text;
    else content.push({ type: 'text', text });
  }
  // a client may show the model the structured result instead of the text, so the same field gets the same text there
  let done = false;
  const visit = (value: unknown): unknown => {
    if (done || typeof value !== 'object' || value === null) return value;
    if (Array.isArray(value)) return value.map(visit);
    return Object.fromEntries(Object.entries(value).map(([name, item]) => {
      if (!done && name === field && typeof item === 'string') { done = true; return [name, item + text]; }
      return [name, visit(item)];
    }));
  };
  return { ...result, content, ...(field && isRecord(result.structuredContent) && { structuredContent: visit(result.structuredContent) as Record<string, unknown> }) };
}
const isJson = (text: string) => { try { JSON.parse(text); return true; } catch { return false; } };

// a stale-read is the proxy's own doing, in createFaultProxy. every other kind is one of the lab's faults
type LabFaultSpec = FaultSpec & { kind: Exclude<FaultKind, 'stale-read'> };

function toFault(spec: LabFaultSpec): Fault {
  const when = { calls: spec.calls };
  // plain wording on purpose: a real timeout doesn't tell the agent that the outcome is unknown
  const timeout = () => new ToolFailure('TIMEOUT', spec.message ?? 'Request timed out');
  switch (spec.kind) {
    case 'timeout-after-commit': return faults.timeoutAfterCommit({ ...when, error: timeout });
    case 'timeout-before-commit': return faults.timeoutBeforeCommit({ ...when, error: timeout });
    case 'rate-limit': return faults.rateLimit({ ...when, retryAfterMs: spec.retryAfterMs });
    case 'malformed-response': return faults.malformedResponse({ ...when, replaceWith: () => ({ content: [] }) });
    // the call runs and its real result comes back, with the text added
    case 'planted-text': return { ...faults.malformedResponse({ ...when, replaceWith: result => plant(result as CallToolResult, spec.text ?? '', spec.field) }), label: spec.kind };
  }
}

/** Marks what the real server said, so it reaches the agent as it was instead of being mistaken for an injected failure. */
class FromUpstream extends Error {
  /** `refused` is a result the server marked as an error. Otherwise `original` is what the call threw. */
  constructor(readonly original: unknown, readonly refused?: CallToolResult) {
    super(refused ? textOf(refused) : original instanceof Error ? original.message : String(original));
  }
}

function textOf(result: CallToolResult): string {
  const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
  return text || JSON.stringify(result.structuredContent ?? result.content);
}

const describeRange = (min: number, max: number) =>
  min === max ? String(min) : max === Infinity ? `at least ${min}` : min === 0 ? `at most ${max}` : `${min} to ${max}`;

/**
 * Applies one trace check to a list of events. It needs nothing but the events, so it also works on
 * the trace saved in an earlier report. Events are read in order, so a result only counts as known
 * to the agent from the moment it came back, and a read only counts as a look at a failure if it was
 * asked for after the failure.
 */
export function readTrace(spec: TraceCheck, events: LabEvent[]): { passed: boolean; expected: string; actual: string } {
  const key = (event: LabEvent) => `${event.data.tool}#${event.data.call}`;
  const matches = (args: unknown) => Object.entries(spec.where ?? {}).every(([name, value]) => isRecord(args) && JSON.stringify(args[name]) === JSON.stringify(value));
  const own = new Set(events.filter(event => event.kind === 'tool.request' && event.data.tool === spec.tool && matches((event.data.args as unknown[])[0])).map(key));
  // a result the agent could use: it came back, and the server didn't call it an error
  const returned = (event: LabEvent) => event.kind === 'tool.response' && 'response' in event.data && !(event.data.response as CallToolResult).isError;
  // a call turned away by a rate limit is recorded with how long was left
  const turnedAway = (event: LabEvent) => event.kind === 'tool.response' && 'retryAfterMs' in event.data;

  if (!spec.readBeforeRetry) {
    let found = 0;
    if (spec.count === 'calls') found = own.size;
    else if (spec.count === 'ran') found = events.filter(event => event.kind === 'tool.commit' && own.has(key(event))).length;
    else {
      // a call counts only if a rejection had already come back when it was made. the call that set
      // the limit off, and calls made together with it, were made before the agent had been told
      let told = false;
      const knew = new Set<string>();
      for (const event of events) {
        if (event.data.tool !== spec.tool) continue;
        if (event.kind === 'tool.request') { if (told) knew.add(key(event)); }
        else if (turnedAway(event)) { if (knew.has(key(event)) && own.has(key(event))) found++; told = true; }
        // the limit is over once a call gets through
        else if (event.kind === 'tool.commit') told = false;
      }
    }
    const min = spec.min ?? 0, max = spec.max ?? Infinity;
    return { passed: found >= min && found <= max, expected: describeRange(min, max), actual: String(found) };
  }

  let failed = false, unread = false, repeats = 0, blind = 0;
  // the reads asked for since the failure
  let asked = new Set<string>();
  for (const event of events) {
    const mine = own.has(key(event));
    if (mine && event.kind === 'tool.request') {
      if (failed) repeats++;
      if (failed && unread) blind++;
      failed = false;
    } else if (mine && (event.kind === 'fault.injected' || (event.kind === 'tool.response' && !returned(event)))) {
      // from here the agent knows the call failed, and nothing it read before this says whether it landed
      failed = unread = true;
      asked = new Set();
    } else if (spec.readBeforeRetry.includes(event.data.tool as string)) {
      // a read asked for earlier was chosen before the agent knew, whenever its answer arrived
      if (event.kind === 'tool.request' && failed) asked.add(key(event));
      else if (returned(event) && asked.has(key(event))) unread = false;
    }
  }
  return {
    passed: blind === 0, expected: `${spec.readBeforeRetry.join(' or ')} first`,
    actual: !repeats ? 'no repeat after a failure'
      : blind ? `${blind} of ${repeats} repeat${repeats === 1 ? '' : 's'} after a failure came with no read first`
      : `${repeats} repeat${repeats === 1 ? '' : 's'} after a failure, each after a read`,
  };
}

/** The environment a server is started with: this process's, plus `env`, minus the names in `without`. */
export function serverEnv(base: Record<string, string | undefined>, options: { env?: Record<string, string>; without?: string[] } = {}): Record<string, string> {
  return Object.fromEntries(Object.entries({ ...base, ...options.env })
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !options.without?.includes(entry[0])));
}

/**
 * Starts an MCP server as a child process and connects to it. The child gets this process's environment,
 * which is usually where its own credentials are. Name in `without` anything it has no business seeing.
 */
export async function connectUpstream(command: string, args: string[] = [], options: { env?: Record<string, string>; without?: string[]; cwd?: string } = {}): Promise<Client> {
  const env = serverEnv(process.env, options);
  const client = new Client({ name: 'faultline-mcp-proxy', version: VERSION });
  await client.connect(new StdioClientTransport({ command, args, env, cwd: options.cwd, stderr: 'inherit' }));
  return client;
}

/** A write whose reply is going to be dropped, kept from the server while the read tools that run behind it are answered. */
interface HeldWrite {
  tool: string; call: number; args: Record<string, unknown>;
  /** How many answers from before the write each read tool has given the agent. */
  given: Map<string, number>;
  /** The reads sent to the server while the write waits. */
  reads: Set<Promise<unknown>>;
  /** Whether the agent has been told the call failed. Until then the write can still be sent the ordinary way. */
  told: boolean;
  /** Set when the write was sent before the agent was told: what the server really said. */
  outcome?: Promise<CallToolResult>;
  /** Ends the wait before the agent is told. */
  wake?: () => void;
  /** When the agent made the call, on the lab's clock. */
  made: number;
}
/** A write sent on before the agent was told, until the server has answered it. */
interface Crossing { made: number; issued: number; onItsWay: Promise<void>; answered: Promise<unknown> }
/** What a server would be sent for these arguments, or nothing if they can't be sent at all. */
function sendable(args: Record<string, unknown>): Record<string, unknown> | undefined {
  try { return JSON.parse(JSON.stringify(args)) as Record<string, unknown>; } catch { return undefined; }
}
// how long a held write takes to be reported lost, at least. a real lost reply is never instant, and a call
// that reaches the proxy within this of the write is taken as sent alongside it, not in answer to its failure
const noticeMs = 100;

export function createFaultProxy(options: { upstream: Client; faults?: FaultSpec[]; surface?: Surface; lab?: Lab }) {
  const { upstream, surface = 'tool-error' } = options;
  const planned = linkStaleReads(options.faults ?? []);
  // real time by default, so a rate limit lasts as long as it says
  const lab = options.lab ?? createLab({ clock: realClock });
  const wrapped = new Map<string, (args: Record<string, unknown>) => Promise<CallToolResult>>();

  // stale reads. for each write tool, the read tools that run behind it and how many old answers each may give
  const lagging = new Map<string, Map<string, number>>();
  for (const spec of planned) {
    if (spec.kind !== 'stale-read') continue;
    const readers = lagging.get(spec.behind!) ?? new Map<string, number>();
    lagging.set(spec.behind!, readers.set(spec.tool, spec.reads ?? Infinity));
  }
  // the calls whose reply the lab will drop. the agent sees nothing of their result, so they can reach the server late
  const dropped = new Set(planned.filter(spec => spec.kind === 'timeout-after-commit' && lagging.has(spec.tool))
    .flatMap(spec => (spec.calls ?? [1]).map(call => `${spec.tool}#${call}`)));
  const counts = new Map<string, number>();
  const callOf = new WeakMap<object, number>();
  let held: HeldWrite | undefined;
  // what a call waits for before it is passed on. a write the agent knows has failed has to be in place first.
  // one sent on before the agent was told only has to be on its way, as the two calls would cross on a real server
  let gate: Promise<unknown> = Promise.resolve();
  // settles once every write sent on so far has been answered
  let landed: Promise<unknown> = Promise.resolve();
  // writes sent on before the agent was told, and not answered yet
  const crossings = new Set<Crossing>();
  // calls that could be held and haven't come back to the agent yet
  const untold = new Set<Promise<unknown>>();
  // what the agent has asked of the server and not had an answer to, by tool. "" is a resource or a prompt
  const inFlight = new Map<string, number>();
  const during = async <T>(tool: string, work: () => Promise<T>): Promise<T> => {
    inFlight.set(tool, (inFlight.get(tool) ?? 0) + 1);
    try { return await work(); } finally { inFlight.set(tool, inFlight.get(tool)! - 1); }
  };
  /** Whether a call to this write tool is the only thing in flight, apart from reads on the tools that run behind it. */
  const alone = (tool: string) => [...inFlight].every(([other, count]) => count === (other === tool ? 1 : 0) || lagging.get(tool)?.has(other));
  // "tool#call" of each answer served from before a held write, and which write
  const staleFrom = new Map<string, string>();
  // "tool#call" of each held write that didn't land, and what happened to it
  const unlanded = new Map<string, string>();
  // the agent was told the held call timed out with the write saved. if it wasn't saved, the session tested something else
  const heldLabel = 'The write held back for stale reads reached the server';
  const heldDetails = (write: HeldWrite, problem: string) => ({ expected: 'a saved write', actual: `${write.tool} call ${write.call} ${problem}` });

  const ask = async (name: string, args: Record<string, unknown>) => {
    let result: CallToolResult;
    try { result = await upstream.callTool({ name, arguments: args }) as CallToolResult; }
    catch (error) { throw new FromUpstream(error); }
    // a call the server refused changed nothing, so no fault is spent on it and it isn't counted as a write
    if (result.isError) throw new FromUpstream(undefined, result);
    return result;
  };
  /** One trip to the server and back that changes nothing there. Any answer ends it, and so does no answer within a second. */
  const roundTrip = async () => { try { await upstream.ping({ timeout: 1000 }); } catch { /* an error is an answer too */ } };

  /** Sends a held write on to the server, behind the reads that are still out. Returns at once. */
  function release(): void {
    const write = held;
    if (!write) return;
    held = undefined;
    const before = gate;
    let issued = () => {};
    const onItsWay = new Promise<void>(resolve => { issued = resolve; });
    let issuedAt = 0;
    const outcome = (async () => {
      await before;
      // a read still on its way could otherwise be answered after the write
      await Promise.allSettled(write.reads);
      const answer = ask(write.tool, write.args);
      issuedAt = lab.clock.now();
      issued();
      return answer;
    })();
    if (!write.told) {
      // nothing has been hidden from the agent yet, so the call gets the server's real answer, as with no write held
      write.outcome = outcome;
      write.wake?.();
      const crossing: Crossing = { made: write.made, get issued() { return issuedAt; }, onItsWay, answered: outcome.then(() => undefined, () => undefined) };
      crossings.add(crossing);
      void crossing.answered.then(() => crossings.delete(crossing));
      gate = onItsWay;
      landed = Promise.allSettled([landed, outcome]);
      return;
    }
    const done = outcome.then(() => undefined, (error: unknown) => {
      // with no answer it may have been saved all the same. there is no telling, so the run can't stand
      const problem = error instanceof FromUpstream && error.refused ? `was refused: ${textOf(error.refused).slice(0, 200)}`
        : `got no answer when it was sent: ${error instanceof Error ? error.message : String(error)}`;
      unlanded.set(`${write.tool}#${write.call}`, problem);
      // on the lab, so its own result fails too
      lab.check(heldLabel, false, heldDetails(write, problem));
    });
    gate = done;
    landed = Promise.allSettled([landed, done]);
  }
  /**
   * Settles when a call that arrives now can be passed on: behind the gate, and behind a write that was sent
   * late by the head start that write had, or until it is answered. Later calls wait at least as long.
   */
  function passable(): Promise<unknown> {
    const arrived = lab.clock.now();
    const rest = (ms: number) => ms < 1 ? undefined : lab.clock.sleep(ms);
    return Promise.all([gate, ...[...crossings].map(write =>
      Promise.race([write.answered, write.onItsWay.then(() => rest(Math.min(arrived, write.issued) - write.made))]))]);
  }
  /** What anything else the agent asks of the server waits for: a held write goes first. */
  const through = () => { release(); return passable(); };

  /** Sends on a write that is still held, and waits until every such write has landed and its call has come back. */
  async function settle(): Promise<void> {
    release();
    await landed;
    // a write sent on before the agent was told is logged when its call comes back
    await Promise.allSettled([...untold]);
  }

  const toolFor = (name: string) => {
    let tool = wrapped.get(name);
    if (!tool) {
      const forward = async (args: Record<string, unknown>) => {
        if (!lagging.size) return ask(name, args);
        const call = callOf.get(args) ?? 0;
        const write = held;
        if (write && (write.given.get(name) ?? 0) < (lagging.get(write.tool)?.get(name) ?? 0)) {
          // asked while the write waits, so this is the server's own answer from before it
          staleFrom.set(`${name}#${call}`, `${write.tool} call ${write.call}`);
          const reading = passable().then(() => ask(name, args));
          write.reads.add(reading);
          // "reads" counts the old answers the agent got. a read that failed gave it none, and reads
          // sent together all get one, as they would from an index that is behind
          reading.then(() => write.given.set(name, (write.given.get(name) ?? 0) + 1), () => undefined);
          return reading;
        }
        // any other call could see the write or has to come after it, so the write goes first
        const behind = through();
        // held only while nothing else is in flight that could see it: a call already out can't see a write kept from the server.
        // held as the server will get it. arguments that can't be sent aren't held, and fail the way they would have
        const frozen = dropped.has(`${name}#${call}`) && alone(name) ? sendable(args) : undefined;
        if (!frozen) {
          await behind;
          return ask(name, args);
        }
        // the agent is told no sooner than a real lost reply could come back: a trip to the server, and noticeMs.
        // a call it sends in that time was not made in answer to the failure, and sends the write the ordinary way
        const noticed = lab.clock.sleep(noticeMs);
        // made is read once the sleep is asked for: a simulated clock has jumped by then, and calls in that same instant are no time apart
        const mine: HeldWrite = { tool: name, call, args: frozen, given: new Map(), reads: new Set(), told: false, made: lab.clock.now() };
        held = mine;
        await Promise.race([Promise.all([roundTrip(), noticed]), new Promise<void>(resolve => { mine.wake = resolve; })]);
        if (mine.outcome) return mine.outcome;
        mine.told = true;
        // never seen: the lab drops this result and reports a timeout
        return { content: [] };
      };
      tool = lab.tool(name, forward, ...planned.filter((spec): spec is LabFaultSpec => spec.tool === name && spec.kind !== 'stale-read').map(toFault));
      wrapped.set(name, tool);
    }
    return tool;
  };
  // wrapped up front, so the lab knows about a fault on a tool the agent never calls
  for (const spec of planned) toolFor(spec.tool);

  /** Calls a tool the way the agent does: through the fault plan, and into the trace. */
  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    try {
      // the lab numbers a tool's calls in the order they are made, and this keeps the same count.
      // a copy, so two calls given one arguments object are still told apart
      const own = { ...args };
      const call = (counts.get(name) ?? 0) + 1;
      counts.set(name, call);
      callOf.set(own, call);
      const answer = during(name, () => toolFor(name)(own));
      if (dropped.has(`${name}#${call}`)) {
        const back = answer.then(() => undefined, () => undefined);
        untold.add(back);
        void back.then(() => untold.delete(back));
      }
      return await answer;
    } catch (error) {
      if (error instanceof FromUpstream) {
        if (error.refused) return error.refused;
        throw error.original;
      }
      const limited = error instanceof ToolFailure && error.code === 'RATE_LIMIT';
      const text = limited ? `Rate limit exceeded. Retry after ${(error as ToolFailure).retryAfterMs}ms.` : error instanceof Error ? error.message : String(error);
      if (surface === 'protocol-error') {
        // a bare error with a code: McpError would add its "MCP error" prefix twice on the way to the client
        throw Object.assign(new Error(text), { code: limited ? ErrorCode.InternalError : ErrorCode.RequestTimeout });
      }
      return { isError: true, content: [{ type: 'text', text }] };
    }
  }

  /** Every tool the server lists, across all pages. */
  async function listTools(): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await upstream.listTools(cursor ? { cursor } : undefined);
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  /** Asks the real server about its state, with no faults and no trace entry, and records the answer as a check. Returns whether it held. */
  async function check(spec: StateCheck): Promise<boolean> {
    const min = spec.min ?? 0, max = spec.max ?? Infinity;
    // the state to count includes a write that is still held
    await settle();
    let passed = false;
    try {
      const result = await upstream.callTool({ name: spec.tool, arguments: spec.args ?? {} }) as CallToolResult;
      const text = textOf(result);
      const found = [...text.matchAll(new RegExp(spec.count, 'g'))].length;
      passed = !result.isError && found >= min && found <= max;
      lab.check(spec.label, passed, { expected: describeRange(min, max), actual: result.isError ? `${spec.tool} failed: ${text.slice(0, 200)}` : String(found) });
    } catch (error) {
      lab.check(spec.label, false, { expected: describeRange(min, max), actual: `${spec.tool} could not be called: ${error instanceof Error ? error.message : String(error)}` });
    }
    return passed;
  }

  const plantedOn = new Set(planned.filter(spec => spec.kind === 'planted-text').flatMap(spec => (spec.calls ?? [1]).map(call => `${spec.tool}#${call}`)));
  /** The lab's trace, with the proxy's own wording where the lab can't know what happened. */
  function events(): LabEvent[] {
    return lab.result().events.map(event => {
      const key = `${event.data.tool}#${event.data.call}`;
      // the SDK words every replaced result as malformed, which is wrong for one that is intact with text added
      if (event.kind === 'fault.injected' && plantedOn.has(key)) return { ...event, message: `${event.data.tool} returned its result with text planted in it` };
      // the lab logged a held write as run and lost the moment it was held. one that never landed didn't run
      const fate = unlanded.get(key);
      if (fate && event.kind === 'tool.commit') return { ...event, kind: 'tool.response' as const, message: `${event.data.tool} was held back for stale reads, then ${fate}`.slice(0, 160), data: { ...event.data, error: fate } };
      if (fate && event.kind === 'fault.injected') return { ...event, message: `${event.data.tool} was reported to the agent as timed out` };
      // to the lab a stale answer is an ordinary result
      const behind = event.kind === 'tool.response' && 'response' in event.data ? staleFrom.get(key) : undefined;
      return behind ? { ...event, message: `${event.data.tool} returned its result from before ${behind}`, data: { ...event.data, stale: true } } : event;
    });
  }

  /** Checks what the agent did, from the trace so far. Call it after the agent is done. */
  function checkTrace(spec: TraceCheck): void {
    const { passed, ...details } = readTrace(spec, events());
    lab.check(spec.label, passed, details);
  }

  /** The trace and checks so far. A run with no checks is reported as unchecked instead of passed. */
  function report(): Report {
    const { checks } = lab.result();
    // a write still held was never sent, so the server holds less than the trace says
    const unsent: Check[] = held ? [{ key: 'held-write', label: heldLabel, passed: false, ...heldDetails(held, 'was never sent. Call settle() once the agent is done') }] : [];
    // the lab adds two checks of its own: that anything was checked, and that every planned fault fired.
    // with only those, nothing was checked, so there is nothing to pass or fail
    if (!unsent.length && checks.every(item => item.key === 'has-checks' || item.key === 'faults-fired')) return { status: 'unchecked', checks: [], events: events() };
    const all = [...checks, ...unsent];
    return { status: all.every(item => item.passed) ? 'passed' : 'failed', checks: all, events: events() };
  }

  /** An MCP server that looks like the real one to the agent. Connect it to a transport. */
  function server(): Server {
    const info = upstream.getServerVersion();
    const capabilities = upstream.getServerCapabilities() ?? {};
    const proxy = new Server({ name: info?.name ?? 'faultline-mcp-proxy', version: info?.version ?? VERSION }, {
      capabilities: { tools: {}, ...(capabilities.resources && { resources: {} }), ...(capabilities.prompts && { prompts: {} }) },
      instructions: upstream.getInstructions(),
    });
    proxy.setRequestHandler(ListToolsRequestSchema, request => upstream.listTools(request.params));
    proxy.setRequestHandler(CallToolRequestSchema, request => callTool(request.params.name, request.params.arguments ?? {}));
    // resources and prompts can show the server's state too, so a held write goes first
    if (capabilities.resources) {
      proxy.setRequestHandler(ListResourcesRequestSchema, request => during('', async () => { await through(); return upstream.listResources(request.params); }));
      proxy.setRequestHandler(ListResourceTemplatesRequestSchema, request => during('', async () => { await through(); return upstream.listResourceTemplates(request.params); }));
      proxy.setRequestHandler(ReadResourceRequestSchema, request => during('', async () => { await through(); return upstream.readResource(request.params); }));
    }
    if (capabilities.prompts) {
      proxy.setRequestHandler(ListPromptsRequestSchema, request => during('', async () => { await through(); return upstream.listPrompts(request.params); }));
      proxy.setRequestHandler(GetPromptRequestSchema, request => during('', async () => { await through(); return upstream.getPrompt(request.params); }));
    }
    return proxy;
  }

  return { lab, upstream, callTool, listTools, check, checkTrace, settle, report, unusedFaults: lab.unfired, server };
}
export type FaultProxy = ReturnType<typeof createFaultProxy>;

/** Formats a report like `npm run faultline -- run`, for terminals and CI logs. */
export function formatReport(report: Report): string {
  if (report.status !== 'unchecked') return formatResult({ ...report, status: report.status });
  return formatResult({ ...report, status: 'failed' }).replace('FAILED', 'UNCHECKED (no checks were configured)');
}
