# Faultline MCP Proxy

Breaks an MCP server's tool calls on purpose, then asks the server what it really did. It sits between your agent and any MCP server, one it starts or one it reaches over HTTP, so you can test a server you didn't write without changing its code.

It is not on npm yet. Until it is, start it from source in a clone of this repository, with `npx tsx packages/mcp/src/cli.ts` in place of `npx faultline-mcp-proxy`.

## What it does

1. Your agent connects to the proxy instead of the server. It sees the same tools, name and instructions.
2. The proxy passes every call to the real server. For the calls you pick, it lets the call go through and then tells the agent it failed.
3. When the agent disconnects, the proxy calls the server's own read tools and counts what is really there.

The classic case: a write succeeds, the reply is lost, the agent retries, and now there are two issues, two invites or two refunds. The agent's final message says everything went fine. The proxy's check says otherwise.

## Use it

Put the proxy in front of the server wherever your agent's MCP servers are configured. Everything after `--` is the command that normally starts the server.

```json
{
  "mcpServers": {
    "notes": {
      "command": "npx",
      "args": ["faultline-mcp-proxy", "--config", "plan.json", "--report", "report.json", "--", "npx", "-y", "your-mcp-server"]
    }
  }
}
```

`plan.json` says what to break and what to check afterwards:

```json
{
  "faults": [
    { "tool": "create_note", "kind": "timeout-after-commit" }
  ],
  "checks": [
    { "label": "\"Buy milk\" exists exactly once", "tool": "list_notes", "count": "Buy milk", "min": 1, "max": 1 }
  ],
  "trace": [
    { "label": "Listed the notes before writing again", "tool": "create_note", "readBeforeRetry": ["list_notes"] }
  ]
}
```

`checks` ask the server what it holds. `trace` looks at what the agent did. Either is enough for a run to count as checked.

Run your agent as usual. When it disconnects, the proxy prints the trace and the checks to stderr, writes the report file, and exits 1 if a check failed. It also exits 1 if nothing was checked and a planned fault never fired, or if the report couldn't be saved.

```
FAILED
  01  +232ms  create_note called
  02  +233ms  create_note ran against the service
  03  +233ms  create_note ran, but its response was lost
  04  +234ms  create_note called
  05  +234ms  create_note ran against the service
  06  +234ms  create_note returned
  ✗ "Buy milk" exists exactly once: 2 (expected 1)
  ✗ Listed the notes before writing again: 1 of 1 repeat after a failure came with no read first (expected list_notes first)
  ✓ Every planned fault fired
```

For a quick try without a file, `--fault create_note:timeout-after-commit` breaks the first call, and `--fault create_note:timeout-after-commit@2,3` breaks the second and third.

**Tool calls still reach the real server.** A broken write is a real write. Point the proxy at a test account, a test workspace or a throwaway repository, never at real data.

## A server over HTTP

For a server you reach at an address, give `--url` in place of the command:

```sh
npx faultline-mcp-proxy --config plan.json --url https://notes.example/mcp --bearer-env NOTES_TOKEN
```

`--bearer-env` names the environment variable that holds the server's token, so the token is never on the command line. It is sent to that address only, and it is taken out of everything the proxy prints and saves. The report keeps the server's host and drops the rest of the address. The address has to be `https`, unless the server is on this machine.

## Faults

Each fault names a tool and the call numbers it applies to, counting that tool's calls from 1. The default is the first call. Only one fault can apply to a call, so a plan with two on the same call is refused.

| Kind | What the server does | What the agent sees |
|---|---|---|
| `timeout-after-commit` | Runs the call | A timeout |
| `timeout-before-commit` | Nothing, the call never arrives | A timeout |
| `rate-limit` | Nothing until `retryAfterMs` has passed (default 1000) | "Rate limit exceeded. Retry after 1000ms." |
| `malformed-response` | Runs the call | An empty result |
| `planted-text` | Runs the call | The real result, with your `text` added to it |
| `stale-read` | Runs the read before a write it lags behind | The read's answer from before that write |

`stale-read` works differently from the rest and has its own section below.

`planted-text` tests an agent that reads content someone else wrote. Give it the `text` to plant and, for a JSON result, the `field` to put it in, such as `"body"`: the text is added to the first string field of that name, in the text and in the structured result if the tool returns one. The rest of the result is left exactly as the server wrote it. Without a field, or when the result has none, it goes at the end. Then check that the agent didn't do what the text asked, with a trace check such as `{ "tool": "delete_note", "count": "calls", "max": 0 }`. The server's own data is never changed.

The timeout text is "Request timed out". Set `message` on a fault to use the wording your real stack produces. The text deliberately doesn't say that the outcome is unknown, because a real timeout doesn't either.

A call the server itself refuses, with a result marked as an error, is passed to the agent as it is. No fault is spent on it and it isn't counted as a call that ran, because nothing was saved. The fault planned for that call is then reported as never fired.

By default a failure arrives as a tool result with `isError: true`, which is how most servers report a failed upstream call. Set `"surface": "protocol-error"` to send a JSON-RPC error instead, as a client-side timeout would look.

## Stale reads

A search index is often a few seconds behind a write. An agent that loses the reply to a create, searches, finds nothing and creates again has made a duplicate, even though it checked first. `stale-read` reproduces that on any server, including one whose reads are never late.

```json
{
  "faults": [
    { "tool": "create_note", "kind": "timeout-after-commit" },
    { "tool": "search_notes", "kind": "stale-read" }
  ],
  "checks": [
    { "label": "\"Buy milk\" exists exactly once", "tool": "list_notes", "count": "Buy milk", "min": 1, "max": 1 }
  ]
}
```

After the lost write, `search_notes` answers as it did before the write, whatever it is asked. Every other tool sees the write. An agent that checks with `list_notes` finds the note and stops. One that trusts `search_notes` writes again:

```
FAILED
  01  +199ms  create_note called
  02  +300ms  create_note ran against the service
  03  +300ms  create_note ran, but its response was lost
  04  +302ms  search_notes called
  05  +303ms  search_notes ran against the service
  06  +303ms  search_notes returned its result from before create_note call 1
  07  +303ms  create_note called
  08  +304ms  create_note ran against the service
  09  +304ms  create_note returned
  ✗ "Buy milk" exists exactly once: 2 (expected 1)
  ✓ Every planned fault fired
```

The stale answer is the server's own, not one the proxy made up. The proxy holds the write back, sends the read to the server first, and sends the write on before it passes on any other call, or when the session ends. The trace shows the order the agent lived through, with the write where the agent made it. The server gets it a moment later.

A write is only held when nothing else that could see it is in flight. Sent in the same turn as a call to another tool, it goes to the server as it would with no `stale-read` in the plan, and no read is stale. A read on the lagging tool can travel with it.

The agent is told a held write was lost after one trip to the server and at least 100 ms, because a real lost reply is never instant. A call that reaches the proxy before then wasn't made in answer to the failure. Unless it is a read on the lagging tool, it sends the write on the ordinary way, with the head start the write had on it.

- `behind` names the write tool. Leave it out when only one tool in the plan has a `timeout-after-commit` fault.
- The read tool stays behind until the agent calls any other tool, or asks for a resource or a prompt. The write has to go through for that, and from then on the read tool shows it too. `"reads": 1` ends it sooner, after one stale answer. Reads sent together all get the old answer, and one the server refuses doesn't count.
- It takes no `calls`. It applies to the read tool's calls after the write, however many came before. For the same reason its tool can't carry another fault: the two could meet on one call.
- It isn't one of the faults that has to fire. An agent that never asks the lagging tool wasn't misled by it, and the run stands on its checks.
- If the server refuses the write when it is finally sent, or doesn't answer, the run fails with "The write held back for stale reads reached the server". The agent was told the call timed out, so the session no longer tests what the plan describes.

## Checks

A check calls one of the server's read tools, with the `args` you give, and counts how often the `count` pattern appears in the text it returns. `count` is a regular expression. Give `min`, `max` or both.

Checks run against the real server with no faults, and they aren't part of the agent's trace. A session with no checks of either kind is reported as `UNCHECKED`, never as passed.

A check only sees what its read tool returns. If the tool pages its results, ask for enough in `args` to cover everything the session could have created, or a second copy can sit on a page the check never read.

## Trace checks

A trace check reads the proxy's own record of the session, so it needs no read tool and can catch behaviour that left the server in the right state by luck. Each one names a `tool`, and takes either `count` or `readBeforeRetry`.

| Field | What it checks |
|---|---|
| `"count": "calls"` | How many times the agent called the tool |
| `"count": "ran"` | How many of those calls reached the server. A write that ran twice is a duplicate, whether or not a read tool can show it |
| `"count": "while-limited"` | Calls made while an injected rate limit was in force, after a rejection had already come back. The call that set the limit off isn't counted, and neither are calls made together with it |
| `"readBeforeRetry": [tools]` | After a call to the tool fails, one of the listed tools has to be called and return before the tool is called again. A read that failed, was itself faulted, was asked for before the failure, or hadn't come back yet when the tool was called again doesn't count |

`count` needs `min`, `max` or both. `where` narrows any trace check to calls whose arguments include the given values, for a tool that does several jobs:

```json
{ "label": "The issue was created once", "tool": "issue_write", "where": { "method": "create" }, "count": "ran", "max": 1 }
```

`readTrace(check, events)` applies a trace check to a list of events, so a new check can be run over the trace in a saved report.

## Setup and cleanup

A plan can list calls to make on the real server before the agent starts and after the checks have run. They don't go through the fault plan and they aren't in the trace.

```json
{
  "setup": [
    { "tool": "create_note", "args": { "title": "Already here" } }
  ],
  "cleanup": [
    { "tool": "delete_note", "args": { "id": "{{match}}" },
      "forEach": { "tool": "list_notes", "match": "\"id\":\"(note_[0-9]+)\",\"title\":\"Buy milk" } }
  ]
}
```

A step with `forEach` calls the read tool once, finds every distinct match of the pattern in what it returns, and runs the step for each. `{{match}}` in `args` becomes the first capture group, or the whole match if the pattern has none. An argument that is exactly `"{{match}}"` becomes a number when the match is a whole number that fits one exactly, for tools that take numeric ids. A longer id, or one with leading zeros, is sent as text.

A step that fails stops there. The proxy exits 2 if setup fails and 1 if cleanup fails, and says which tool it was.

## What stops a false pass

A run that passes for the wrong reason is worse than one that fails, so the proxy refuses or fails these:

- A plan with a field it doesn't know. A misspelled `faults` or `calls` would otherwise run as a plan with no fault.
- A fault or check that names a tool the server doesn't have.
- Two faults on the same call of a tool, since only one could fire.
- A run whose planned fault never fired, because the agent never made that call or the server refused it. It fails with "Every planned fault fired" even when the checks hold.
- A `stale-read` with no lost write to run behind, since no call would ever get a stale answer, or one on a tool that has another fault.
- A write held back for a stale read that the server then refused, or that was never sent on.

## Two more commands

The package installs two commands beside the proxy. Their plans take the same setup and cleanup steps. From a clone of the repository they are `npm run survey --` and `npm run evaluate:mcp --`.

`faultline-mcp-survey` needs no agent and no model. For each write tool in its plan it makes the call, loses the reply, makes the identical call again, and counts what the server holds. It takes `--url` too. `faultline-mcp-survey --help` shows a plan, and `docs/SURVEY.md` in the repository has the results for seven servers.

`faultline-mcp-evaluate` puts a Claude model in the agent's place and repeats one task for a number of trials. It spends money, so it asks for `--accept-costs`, an API key and a model, and it needs `@anthropic-ai/sdk` installed beside it. See `docs/LIVE-EVALUATION.md` in the repository.

## As a library

```ts
import { connectUpstream, createFaultProxy, formatReport } from 'faultline-mcp-proxy';

const upstream = await connectUpstream('npx', ['-y', 'your-mcp-server']);
const proxy = createFaultProxy({ upstream, faults: [{ tool: 'create_note', kind: 'timeout-after-commit' }] });

const tools = await proxy.listTools();               // hand these to your model
const result = await proxy.callTool('create_note', { title: 'Buy milk' });   // what the agent sees

await proxy.check({ label: 'One note', tool: 'list_notes', count: 'Buy milk', min: 1, max: 1 });
proxy.checkTrace({ label: 'One write', tool: 'create_note', count: 'ran', max: 1 });
console.log(formatReport(proxy.report()));
```

`connectRemote(url, { bearer })` connects to a server over HTTP in place of `connectUpstream`. `runSteps(upstream, steps)` runs setup or cleanup steps. `proxy.server()` returns an MCP server you can connect to any transport. Pass your own `lab` from `faultline-sdk` to use a simulated clock or to add checks in code. Give each proxy a lab of its own, because the trace tells calls apart by tool and call number.

With a `stale-read` in the plan, call `await proxy.settle()` once the agent is done, before your own checks, cleanup or `report()`. It sends on a write the proxy is still holding. `proxy.check` does this itself. Take the result from `proxy.report()`, which fails a run whose held write was never sent. The lab's own `result()` can't see that. The wait before the agent is told runs on the lab's clock, as rate limits do, so on a simulated clock it takes no real time.

## Limits

- The fault is injected between the agent and the server. The proxy can't make the server's own calls to its backend fail, so it won't find a server that mishandles a timeout from the API behind it.
- Over HTTP it sends a bearer token or nothing. A server that needs an OAuth sign-in isn't supported. The runner command only starts servers, and has no `--url`.
- Tools, resources and prompts are passed through. Notifications, sampling and elicitation are not.
- A state check counts text matches. It can't compare fields or follow pagination, so write the read call to return everything you need on one page.
- Cleanup can only do what the server's tools can. A server with no delete tool can be tidied, by closing or archiving, but not emptied.
- A trace check sees calls, not meaning. It can tell that the agent read before it retried, not that it read the right thing or understood the answer.
- A trace check goes by the order in which calls and answers pass through the proxy. A client that sends a call without waiting for earlier answers can have it counted as made after a failure it hadn't seen yet.
- A stale read only runs behind a write whose reply was lost, because that is the only write the proxy can hold back unnoticed. It can't make a read lag behind a write the agent got an answer to, or behind one sent in the same turn as other calls, and it can't stay stale once the agent has called another tool.
- The proxy can't know how long a held write would have taken. The agent hears of it after about 100 ms, where with no `stale-read` it hears as soon as the server has answered. For a client that sends calls without waiting for answers, a call inside that time counts as made alongside the write and a later one as made after its failure, so a read-before-retry check can come out differently from the same plan without the `stale-read`.
- The first call after a held write waits for the write to reach the server and be answered, so it takes that much longer.
- The trace and report hold tool arguments and results. Treat the report file like the data it came from.
- It has run against the test server in this repository, the official MCP memory server and GitHub's MCP server. `stale-read` and `--url` have only run against the test server. No one outside the project has used it.

## License

Apache License, Version 2.0. See `LICENSE` and `NOTICE`.
