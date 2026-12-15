# Releasing

Two packages are published from this repository: `faultline-sdk` in `packages/sdk` and `faultline-mcp-proxy` in `packages/mcp`. Each has its own version and its own `CHANGELOG.md`.

1. Add the version and the date to the package's `CHANGELOG.md`.
2. Set `version` in its `package.json`. For the proxy, set `VERSION` in `packages/mcp/src/upstream.ts` to the same. A test fails if the two differ.
3. Run `npm run check`, push, and wait for CI. Its `packages` job installs each packed package somewhere empty and runs it on every Node version the package claims.
4. In the package's folder, run `npm publish --dry-run` and read the list of files.
5. Run `npm publish` there. Packing builds the package first.
6. Tag the commit with the package's name and version, such as `faultline-sdk-v0.2.0`, and push the tag.

The proxy depends on `faultline-sdk` by version, so when both change the SDK goes first.
