# GLORIFIER Issue #471 — MCP authority-header repair candidate

Observed base: fdca2e5684cf421742489b36dd9eeb9c2c63249a
Fetched main source blobs: src/lib/github-mcp.ts a159eab788c7b74f2eb7b60ef796fb59163794af; src/worker.test.ts 7895603b41e5c54e8b84b26d8f3d34c1e07f9fda.

Patch SHA-256: 0a74ae08a750ba20f479aca304ace12aa1bbd320a3130f597179a4179bdd877d

The patch modifies only the MCP authority-header validator and its existing Worker regression cases. It rejects malformed Origin/Host syntax before URL normalization. It does not change routing, permissions, supported tools, rate limits, or production configuration. It does not prove all DNS-rebinding cases are solved or that any official conformance assertion has passed after the change.

Evidence: Node.js 22.16.0 executed 20 tests against the exact extracted before/after validator (10 pass / 10 fail before; 20 pass / 0 fail after). The patch applied to exact fetched excerpt fixtures. Full checkout access was unavailable; full repository CI, signed publication, review, deployment and live probes were not executed.

## Integration
Use an isolated worktree based on the current independently verified signed main. First verify both original Git blob IDs and the patch checksum. Run `git apply --check 471-mcp-origin-hardening.patch`, then apply only if compatible. Run `npm run test:cloudflare-worker`, `npm run lint`, the repository's MCP offline and header diagnostic tests and `npm run build`. Publish through the existing approved Digital Me signed route, obtain independent approval and required checks; do not bypass protected branches. Then use an explicitly authorized no-cost staging release and the external conformance workflow to distinguish real transport regressions from unsupported capabilities. Keep #471 open.

To reproduce isolated checks, extract the archive and run `ORIGIN_SOURCE=origin-before.ts node --test origin-regression.test.mjs` (expected failure) then `node --test origin-regression.test.mjs` (expected pass). The before/after files are extracted functions for reproduction, not standalone repository replacement files.

## A2A staging boundary
The existing production Worker config has production Hyperdrive and service bindings, required secrets, and a cron schedule. Do not clone it directly into a new staging Worker. Prepare a reviewed staging-specific deployment configuration and isolated backend/task store, no production credentials or data, no cron, no inference or paid egress. The existing Worker A2A JSON-RPC proxy also needs a reachable authenticated staging backend implementing the actual task lifecycle; an Agent Card alone is insufficient. Set the existing a2a-tck-staging environment's exact hostname variable and scoped bearer secret only through authorized secret management. Run the existing A2A TCK on staging after verifying its deployment and credential scope.
