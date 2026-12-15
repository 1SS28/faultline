# Changelog

Changes to `faultline-sdk`, newest first. The dates are when each version went to npm.

## 0.2.0, 2026-11-23

Each of these closes a way a test could pass without testing anything, so a test that passed on 0.1.0 can fail on this version.

- A test fails when a planned fault never fired.
- Two faults on the same call of a tool are refused.
- A failure of the tool's own function is recorded in the trace.
- A wait that isn't a number is refused.

## 0.1.0, 2026-10-21

The first release: `createLab`, the four faults (`timeoutAfterCommit`, `timeoutBeforeCommit`, `rateLimit`, `malformedResponse`), checks, a real and a virtual clock, and `formatResult`.
