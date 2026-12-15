import { fail, isRecord } from './util.js';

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

// plan validation. every helper throws an Error that says what to fix
const positiveIntegers = (value: unknown): value is number[] => Array.isArray(value) && value.length > 0 && value.every(item => Number.isInteger(item) && item > 0);
// anything that isn't an object fails on its first required field
const asRecord = (value: unknown) => isRecord(value) ? value : {};
// a misspelled field would otherwise be dropped, and the plan would run as a weaker one
export function known(item: Record<string, unknown>, path: string, fields: string[]): void {
  const extra = Object.keys(item).find(name => item[name] !== undefined && !fields.includes(name));
  if (extra !== undefined) fail(`${path} has no field "${extra}". Its fields: ${fields.join(', ')}`);
}
export function required(item: Record<string, unknown>, name: string, message: string): string {
  const value = item[name];
  return typeof value === 'string' && value ? value : fail(message);
}
export function optionalObject(item: Record<string, unknown>, name: string, path: string): Record<string, unknown> | undefined {
  const value = item[name];
  return value === undefined || isRecord(value) ? value : fail(`${path}.${name} must be an object`);
}
export function pattern(item: Record<string, unknown>, name: string, path: string, message: string): string {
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
export function linkStaleReads(list: FaultSpec[]): FaultSpec[] {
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
      return { ...base, readBeforeRetry: tools };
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
  return parseFault({ tool: target.slice(0, colon), kind: target.slice(colon + 1), calls }, 'faults[0]', new Set());
}
