import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema, ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema, type CallToolResult, type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { createLab, faults, formatResult, realClock, ToolFailure, type Check, type Fault, type Lab, type LabEvent } from 'faultline-sdk';
import { linkStaleReads, type FaultKind, type FaultSpec, type StateCheck, type Surface, type TraceCheck } from './plan.js';
import { describeRange, readTrace } from './trace.js';
import { VERSION } from './upstream.js';
import { brief, isRecord, said, textOf } from './util.js';

export interface Report { status: 'passed' | 'failed' | 'unchecked'; checks: Check[]; events: LabEvent[] }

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
    if (typeof value !== 'object' || value === null) return value;
    if (Array.isArray(value)) return value.map(visit);
    return Object.fromEntries(Object.entries(value).map(([name, item]) => {
      if (!done && name === field && typeof item === 'string') { done = true; return [name, item + text]; }
      return [name, visit(item)];
    }));
  };
  return { ...result, content, ...(isRecord(result.structuredContent) && { structuredContent: visit(result.structuredContent) as Record<string, unknown> }) };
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
    super(refused ? textOf(refused) : said(original));
  }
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
  try { return JSON.parse(JSON.stringify(args)); } catch { return undefined; }
}
// how long a held write takes to be reported lost, at least. a real lost reply is never instant, and a call
// that reaches the proxy within this of the write is taken as sent alongside it, not in answer to its failure
const noticeMs = 100;

export function createFaultProxy(options: { upstream: Client; faults?: FaultSpec[]; surface?: Surface; lab?: Lab }) {
  const { upstream, surface } = options;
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
  // what a call waits for before it is passed on: a write the agent knows has failed has to be in place first.
  // each such write waits for the one before, so this settles once they all have
  let gate: Promise<unknown> = Promise.resolve();
  // writes sent on before the agent was told, and not answered yet. a call only waits for one to be on its way,
  // as the two would cross on a real server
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
      return;
    }
    const done = outcome.then(() => undefined, (error: unknown) => {
      // with no answer it may have been saved all the same. there is no telling, so the run can't stand
      const problem = error instanceof FromUpstream && error.refused ? `was refused: ${brief(error.refused)}`
        : `got no answer when it was sent: ${said(error)}`;
      unlanded.set(`${write.tool}#${write.call}`, problem);
      // on the lab, so its own result fails too
      lab.check(heldLabel, false, heldDetails(write, problem));
    });
    gate = done;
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
    await gate;
    // a write sent on before the agent was told is logged when its call comes back
    await Promise.allSettled([...untold]);
  }

  const toolFor = (name: string) => {
    let tool = wrapped.get(name);
    if (!tool) {
      const forward = async (args: Record<string, unknown>) => {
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
      // at most one per planned call, so they are kept
      if (dropped.has(`${name}#${call}`)) untold.add(answer);
      return await answer;
    } catch (error) {
      if (error instanceof FromUpstream) {
        if (error.refused) return error.refused;
        throw error.original;
      }
      const limited = error instanceof ToolFailure && error.code === 'RATE_LIMIT';
      const text = limited ? `Rate limit exceeded. Retry after ${error.retryAfterMs}ms.` : said(error);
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
      lab.check(spec.label, passed, { expected: describeRange(min, max), actual: result.isError ? `${spec.tool} failed: ${brief(result)}` : String(found) });
    } catch (error) {
      lab.check(spec.label, false, { expected: describeRange(min, max), actual: `${spec.tool} could not be called: ${said(error)}` });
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
      if (fate && event.kind === 'tool.commit') return { ...event, kind: 'tool.response', message: `${event.data.tool} was held back for stale reads, then ${fate}`.slice(0, 160), data: { ...event.data, error: fate } };
      if (fate && event.kind === 'fault.injected') return { ...event, message: `${event.data.tool} was reported to the agent as timed out` };
      // to the lab a stale answer is an ordinary result
      const behind = 'response' in event.data ? staleFrom.get(key) : undefined;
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
    proxy.setRequestHandler(CallToolRequestSchema, request => callTool(request.params.name, request.params.arguments));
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
