# Changelog

Changes to `faultline-mcp-proxy`, newest first.

## 0.1.0, not published yet

What the first release will hold:

- `faultline-mcp-proxy`, the proxy. Six faults (`timeout-after-commit`, `timeout-before-commit`, `rate-limit`, `malformed-response`, `planted-text`, `stale-read`), checks on the server's state, checks on the trace, and setup and cleanup steps. It starts the server from a command, or reaches it over HTTP with `--url`.
- `faultline-mcp-survey`, which tries a server's write tools with no model: it loses the reply to a write, repeats the call, and counts the copies.
- `faultline-mcp-evaluate`, which runs a Claude model through the proxy for repeated trials. It needs `@anthropic-ai/sdk` installed beside it.
- The proxy as a library: `createFaultProxy`, `connectUpstream`, `connectRemote`, `parsePlan`, `runSteps`, `readTrace` and `formatReport`.
