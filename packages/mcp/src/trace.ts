import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { LabEvent } from 'faultline-sdk';
import type { TraceCheck } from './plan.js';
import { isRecord } from './util.js';

export const describeRange = (min: number, max: number) =>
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
      if (event.kind === 'tool.request') asked.add(key(event));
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
