import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export const fail = (message: string): never => { throw new Error(message); };
export const said = (error: unknown) => error instanceof Error ? error.message : String(error);

export function textOf(result: CallToolResult): string {
  const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
  return text || JSON.stringify(result.structuredContent ?? result.content);
}
// as much of a server's answer as a message or a report line carries
export const brief = (result: CallToolResult) => textOf(result).slice(0, 200);
