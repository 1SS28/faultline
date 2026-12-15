# Roadmap

Written 2026-11-23. `STATUS.md` says what works today. This says what comes next and why.

## Where it stands

- The tool finds real failures. A Claude model refunded an order twice in 10 of 10 trials under a prompt meant to make it safer, and on GitHub's MCP server a dropped reply led to a duplicate issue in 9 of 10 trials.
- Nobody outside this project uses it. The SDK is on npm, but the MCP proxy and the runner only work from a clone of this repository.
- The engineering is ahead of the evidence that anyone wants it.

So the next few months go to two things in this order: results other people can check, and a tool they can install. New features come after those, and only where a real run asked for one.

## Now: through December

1. **Report what the tool has already found.** Send the search-lag finding to GitHub's MCP server with the saved evidence. A finding only counts once the maintainers have seen it. Sent 2026-11-26 as issue 3973. No maintainer has replied yet.
2. **Publish the proxy to npm.** SDK 0.2.0, which it depends on, is published. The proxy needs a package name that doesn't clash with the existing Faultline on npm.
3. **Ship the runner as a command.** Built 2026-12-13: the runner and the survey moved into the proxy's package as `faultline-mcp-evaluate` and `faultline-mcp-survey`. They reach other people when the package is published.
4. **Ship plans for well-known MCP servers.** The GitHub plans sit in an ignored folder. A `plans/` directory lets anyone repeat a published result with one command.

## Next: January and February

5. **Remote MCP servers.** Many production servers are reached over HTTP. Built 2026-12-13 for the proxy, as it was for the survey: `--url` with a bearer token. It has only run against the project's test server. A server that needs an OAuth sign-in is still out of reach, and the runner still only starts servers.
6. **A second model provider in the MCP runner.** It drives Claude models only. The OpenAI adapter exists for the refund scenarios and has never made a live call. Results on one provider invite the question of whether the failure is the model's or the tool's.
7. **Failures that arrive late.** Today the failure reaches the agent the moment the write lands, which is the worst case for a read that lags. A delay option makes the test match a real timeout.
8. **A stale-read fault.** Built 2026-12-04, see `packages/mcp/README.md`. GitHub's duplicate came from a search that was a few seconds behind, and this reproduces that on any server without depending on the server's own timing. The proxy holds the lost write back and sends the read first, instead of replaying an earlier result as first planned: in the saved GitHub runs, only 3 of the 31 trials that searched after the lost write had made the same search before it. The first live run, on the project's test server, is in `LIVE-EVALUATION.md`. It hasn't been pointed at an outside server.
9. **A survey of MCP servers.** Run the lost-reply plan against the most used servers that have write tools, and publish which ones protect against a repeated write. Most of it needs no model, so it is cheap, and it is the clearest demonstration of what the tool is for. Started 2026-12-05: `npm run survey` and the first seven servers are in `SURVEY.md`.

## Later: March and April

10. **One place for results.** Refund runs go to PostgreSQL and the dashboard. MCP evaluations go to JSON files, and SDK results go nowhere. Storing all three together gives MCP runs the regression query the refund runs already have.
11. **A GitHub Action** that runs a plan on a pull request and fails it when a pass rate drops.
12. **Checks that look up what a trial created**, by its id, and a clean state for every trial.
13. **Decide what to do with the AWS build** before the free plan ends on 2027-05-04: tear it down, or pay for it because something uses it.

## Not planned until someone asks

- Hosting it for other people: sign-in, separate tenants, billing.
- Running untrusted agent code in containers.
- More fault types for the refund simulator. It is a demo now, and the MCP proxy is where real servers get tested.

## How to tell it is working

- A maintainer fixes something this tool reported. Done 2026-12-11: the maintainer of `google-calendar-mcp` merged the fix for a duplicate-event bug the SDK found (pull request 227).
- Someone outside the project runs it on their own agent or server and says what happened.
- A published result is repeated by someone else from the shipped plans.

The other two haven't happened yet. Pricing and willingness to pay are untested.

## Upkeep

- The Anthropic SDK is at 0.135 and 1.x is out. Upgrade before the next round of live runs.
- The price table in `packages/mcp/src/evaluate.ts` is dated 2026-11-03. Check it before trusting a cost limit on a new model.
