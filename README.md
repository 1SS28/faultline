# Faultline

Crash tests for AI agent tool workflows. Inject a failure, inspect the actual side effects, and turn the failure into a repeatable regression test.

Faultline ships a React dashboard, a TypeScript simulation engine, a CLI, a local HTTP API, PostgreSQL persistence, and regression tests. The bundled agents are deterministic fixtures, not live LLMs. Claude and OpenAI adapters are available through the evaluation CLI, with explicit model selection and cost opt-in. A small SDK adds the same faults to your own agent's tools, and a proxy adds them in front of any MCP server. A learning deployment in `infra/` runs the same job code on AWS with Lambda, SQS and RDS.

## Found with Faultline

- **A duplicate event in google-calendar-mcp.** Its bulk `create-events` tool reported an event as failed when Google had saved it and the reply timed out, so retrying the failed list made a second event and a second invite. Found with the SDK, reported as [issue 226](https://github.com/nspady/google-calendar-mcp/issues/226), and fixed in [pull request 227](https://github.com/nspady/google-calendar-mcp/pull/227), which the maintainer merged in December 2026.
- **A search that runs behind in GitHub's MCP server.** The server tells agents to search before creating an issue, but a new issue takes 2 to 10 seconds to show up in search. After a lost reply, a model that checked with search alone created a duplicate in 14 of 15 trials. Reported as [issue 3973](https://github.com/github/github-mcp-server/issues/3973), which is open with no maintainer reply yet.

`docs/SURVEY.md` has what a repeated write does on seven MCP servers.

## Run the demo

Requires Node.js 22.12 or newer.

```sh
npm ci
npm run demo
```

The simulated refund commits, but its response times out. A naive agent retries and refunds $258 for a $129 request. A resilient agent reuses a stable idempotency key and refunds $129 exactly once. The demo exits successfully only when it detects the naive failure and verifies the resilient recovery.

No API key, Docker, cloud account, or payment service is needed. Local data uses PGlite (embedded PostgreSQL) in `.faultline/data`, and reports land in `.faultline/reports`. Only one process can own an embedded data directory, so don't run the CLI and the API against the same one. Use server PostgreSQL for multiple processes, or set a different `FAULTLINE_DATA_DIR`.

## Open the dashboard

```sh
npm run build
npm start
```

Open http://127.0.0.1:4310, pick a fault, click Run comparison, and inspect each agent's trace, service ledger, and assertions. Run history revisits saved executions, and Export evidence downloads a comparison as JSON.

For hot reload, run `npm run dev` and open http://127.0.0.1:5173. That starts the API on 4310 and Vite on 5173. The dev proxy assumes the default API port, so stop the normal server first.

Nothing in the dashboard is precomputed. Every comparison executes the simulator and persists evidence through the API, and earlier CLI runs show up in history.

## Product website

`site/` is the public product page, live at https://getfaultline.vercel.app. Its demo imports `src/core` and runs the real simulator in the visitor's browser, so it needs no API, database or key.

```sh
npm run dev:site
npm run build:site
npm run preview:site
```

`dev:site` serves on http://127.0.0.1:5174 and `build:site` writes static files to `dist/site`. To host it on Vercel, import the repository with the default settings. `vercel.json` sets the install command, build command and output folder.

## Commands

```sh
npm run check
npm run evaluate -- --provider fixture --agent resilient --trials 3
npm run faultline -- run rate-limit resilient
npm run faultline -- run malformed-response naive
npm run faultline -- history
npm run faultline -- summary
npm run faultline -- regressions
npm start
```

A single `run` exits 1 on a detected regression, 0 on success, and 2 for invalid arguments. `evaluate` uses the same codes. The deliberately broken fixture should fail. `npm run demo` compares two agents, so its exit semantics differ. `regressions` lists scenarios where an agent version passes less often than the version first tested before it, and exits 1 if there are any, so CI can use it as a gate.

Scenarios: `baseline`, `timeout-after-commit`, `rate-limit`, `malformed-response`, `timeout-no-key`. The last one loses the reply on a service with no idempotency keys, so a retry pays twice and the safe outcome is to escalate.

## Local API

The API binds to `127.0.0.1:4310` by default. There is no authentication, so keep it local. `.env.example` documents the configuration; environment files are not loaded automatically.

```sh
curl -s http://127.0.0.1:4310/health
curl -s -X POST http://127.0.0.1:4310/api/runs \
  -H 'Content-Type: application/json' \
  -d '{"scenario":"timeout-after-commit","strategy":"naive"}'
curl -s http://127.0.0.1:4310/api/runs
curl -s http://127.0.0.1:4310/api/summary
```

- `GET /api/scenarios`: supported fixtures and failures.
- `POST /api/runs`: run a short deterministic fixture and persist the evidence. Returns 201 even when the tested agent fails.
- `GET /api/runs`: latest 50 runs.
- `GET /api/runs/:id`: full trace, ledger, and assertions.
- `GET /api/summary`: SQL aggregation of pass rates by scenario and agent version.
- `GET /api/regressions`: scenarios where an agent version passes less often than the version before it, found with SQL window functions.

The dashboard goes through the durable queue instead:

- `POST /api/jobs`: persist a fixture job. An optional `Idempotency-Key` deduplicates requests.
- `GET /api/jobs`: latest jobs and their execution states.
- `GET /api/jobs/:id`: job status and full attempt history.

`POST /api/runs` stays as a synchronous fixture-only compatibility endpoint. `docs/QUEUE.md` covers worker leases, retries, recovery, and operational limits.

## PostgreSQL

The same schema serves embedded development and a PostgreSQL server:

```sh
docker compose up -d db
DATABASE_URL=postgresql://faultline:faultline@localhost:5432/faultline npm run demo
```

The Compose service is for local development only and hasn't been run yet. Server PostgreSQL has: the AWS worker and API in `infra/` run against RDS. Every automated database test runs against embedded PostgreSQL.

`sql/001_initial.sql` defines normalized runs, events, assertions, and refund evidence, with foreign keys, indexes, and a unique constraint on each run's idempotency keys. Saving a run is atomic. `src/db/store.ts` holds the parameterized queries and the pass-rate aggregation.

## Testing your own agent

To test an agent you already have, wrap the tool functions it calls with the SDK in `packages/sdk` and check your own service's records afterwards. See `packages/sdk/README.md`.

To run a custom agent against the built-in refund scenarios instead, `runAgent(scenario, agentVersion, agent)` takes a trusted TypeScript callback. Route the agent's refund tool through `context.issueRefund` and its waits through `context.wait`, then return `{status: 'completed', refundId}` or `{status: 'escalated'}`. See `src/core/agents.ts` for examples.

The callback runs in this process. It gets no execution sandbox and no wall-clock timeout, so don't point it at untrusted uploaded code. The simulator has a tool-call budget but can't stop an infinite loop inside adapter code. The HTTP API exposes only the two built-in fixtures.

## Testing an MCP server

To test an MCP server you didn't write, put the proxy in `packages/mcp` between your agent and the server. It passes tool calls through, breaks the ones you pick, and then uses the server's own read tools to count what is really there.

```sh
npx tsx packages/mcp/src/cli.ts --config plan.json --report report.json -- npx -y your-mcp-server
```

Tool calls still reach the real server, so point it at a test account. For a server reached over HTTP, give `--url` in place of the command. See `packages/mcp/README.md` for the plan file, the faults and the limits.

`npm run survey` asks one question of a server with no model involved: after a lost reply and an identical second call, how many copies are there? See `docs/SURVEY.md` for the servers tried so far.

To put a Claude model on the other side instead of your own agent, `npm run evaluate:mcp` runs repeated trials of one task through the proxy and reports a pass rate. It can also check the trace of what the model did, and have a second model read the final answer so its claims can be compared with what happened. See `docs/LIVE-EVALUATION.md`.

## What the results mean

Assertions inspect the ledger independently of whatever the agent claims. They check for duplicate refunds, the authorized amount, a confirmation matching the right order, and recovery of the workflow. Safe escalation can pass the safety checks while failing the completion check.

Simulation time is virtual: a 1000ms retry delay advances the test clock without sleeping, while `durationMs` records real execution time. The simulator's idempotency behavior assumes the underlying service honors keys with matching semantics, since a client key alone can't make an arbitrary provider idempotent.

These tests establish behavior for the supplied fixtures and failure model, not a general guarantee of agent reliability. The Claude adapter has run live. `claude-sonnet-5-5` passed all 40 trials of the first four scenarios. On a refund tool with no idempotency key, the recovery prompt made it refund twice in 10 of 10 trials, while the baseline prompt escalated in 10 of 10. The fixed recovery prompt passed 30 of 30 across all five scenarios. The OpenAI adapter works against simulated responses but hasn't made a paid call yet. Arbitrary HTTP fault injection, container isolation, and hosted authentication are still open. See `docs/LIVE-EVALUATION.md`.

## Project map

- `src/core/`: simulator, fixtures, adapter contract, and state-based assertions.
- `src/db/`: embedded and server database adapters, plus transactional persistence.
- `src/api/`: local REST API.
- `src/jobs/`: durable SQL queue, lease management, and subprocess worker.
- `src/agents/`: Claude and OpenAI adapters, sharing one prompt and tool set.
- `packages/sdk/`: fault injection for your own agent's tools, packaged as `faultline-sdk` under Apache-2.0.
- `packages/mcp/`: a proxy that injects the same faults in front of any MCP server, with the survey and the model runner beside it, as `faultline-mcp-proxy` under Apache-2.0. Not on npm yet.
- `src/evaluation/`: repeated trials, usage accounting, and JSON reports.
- `src/cli.ts`: demo, regression command, and history.
- `web/src/`: React dashboard and API client.
- `site/`: public product page, deployable to Vercel as static files.
- `infra/`: AWS setup as CDK code: a private network, RDS PostgreSQL, an SQS job queue, a Lambda worker and an API Gateway API. GitHub Actions deploys it from `main`.
- `tests/`: behavioral, database, and API tests.
- `docs/ROADMAP.md`: what is done and what comes next.
- `docs/STATUS.md`: what works, what isn't verified, and known gaps.

## License

Apache License, Version 2.0. See `LICENSE` and `NOTICE`. The packages in `packages/sdk` and `packages/mcp` carry their own copies of the same license.
