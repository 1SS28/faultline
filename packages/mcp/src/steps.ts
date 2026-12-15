import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Step } from './plan.js';
import { brief, isRecord, said, textOf } from './util.js';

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
    catch (error) { throw new Error(`${tool} could not be called: ${said(error)}`); }
    if (result.isError) throw new Error(`${tool} failed: ${brief(result)}`);
    return result;
  };
  for (const step of list) {
    if (!step.forEach) { await call(step.tool, step.args); continue; }
    const listed = textOf(await call(step.forEach.tool, step.forEach.args));
    const found = new Set([...listed.matchAll(new RegExp(step.forEach.match, 'g'))].map(match => match[1] ?? match[0]));
    for (const value of found) await call(step.tool, fillMatch(step.args, value) as Record<string, unknown> | undefined);
  }
  return calls;
}
