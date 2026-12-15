import Anthropic from '@anthropic-ai/sdk';

export type ClaudeResponse = Pick<Anthropic.Message, 'id' | 'content' | 'stop_reason' | 'usage'>;
export type ClaudeTransport = (request: Anthropic.MessageCreateParamsNonStreaming, signal: AbortSignal) => Promise<ClaudeResponse>;

export function anthropicTransport(apiKey: string, timeoutMs = 30_000): ClaudeTransport {
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: timeoutMs });
  return async (request, signal) => {
    try { return await client.messages.create(request, { signal }); }
    catch (error) {
      // plain messages only: no headers, payloads or credentials reach a report
      if (signal.aborted) throw new Error('Model execution deadline exceeded');
      if (error instanceof Anthropic.APIError) throw new Error(`Model request failed (HTTP ${error.status ?? 'unknown'})`);
      throw new Error('Model request could not be completed');
    }
  };
}
