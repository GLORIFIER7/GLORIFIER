# Copilot SDK pattern gap matrix for the Digital Me/GEAS harness

Requested in [#1034 comment 7757455215](https://github.com/GLORIFIER7/GLORIFIER/issues/1034#issuecomment-7757455215) (2026-12-16). This is an engineering assessment, not an execution grant, deployment approval or #471 acceptance evidence.

## Baseline and provenance

| Item | Value |
| --- | --- |
| GLORIFIER base | signed `main` `1dc9335798a731ab4b2c3cd3289a9d419966045c` (GitHub verification: valid) |
| Upstream | `microsoft/copilot-sdk` `main` at `99cddbb6ef74016031e1538d02693e02de0441ac`, read 2026-12-16 |
| Upstream licence | MIT, "Copyright GitHub, Inc." (repository `LICENSE`). The SDK's native runtime and model inference have separate distribution and usage terms. |
| Upstream documents read | `docs/features/hooks.md`, `docs/hooks/pre-tool-use.md`, `docs/setup/multi-tenancy.md`, `docs/features/mcp.md`, `docs/features/custom-agents.md`, `docs/auth/byok.md` |
| Source copied | None. Patterns are re-implemented against GLORIFIER primitives; no dependency is added. |

## Matrix

"Existing" names the GLORIFIER primitive that already covers the pattern. "Gap" is what was missing on the base commit. "Action" describes what the new gate implements. The gate has no production caller yet, so these gaps stay **open** on the live harness, Autopilot and Digital Me paths until a caller is wired in, reviewed and verified.

| Pattern (upstream source) | Existing in GLORIFIER | Gap on base | Action |
| --- | --- | --- | --- |
| Provider-neutral session lifecycle (`multi-tenancy.md`, session IDs scoped by tenant) | `src/lib/ai/agent-harness.ts` sessions with durable store; Autopilot missions with leases (`src/lib/autopilot-orchestrator.ts`) | Harness sessions have no owning principal, so any caller holding a session ID can drive it. | Gate checks the session owner on every attempt (`resolveSessionPrincipal`). Adding an owner field to `AgentSession` is a follow-up because it touches the durable store schema. |
| Explicit tool catalog, `mode: "empty"` (`multi-tenancy.md`) | Fixed read-only GitHub tools (`src/lib/github-mcp.ts`); Autopilot's four read and three write operations; `allowedTools` in `src/lib/governance/agent-control-plane.ts` | `executeAgentTurn` accepts caller-declared tools with caller-declared risk. | Gate takes a frozen catalog with catalog-owned risk, capability, timeout, retry limit and zero cost. No discovery. |
| Deny-by-default permissions (`pre-tool-use.md`; upstream default is allow when a hook returns nothing) | `evaluateDelegatedOperation` (`digital-me/src/delegated-authority.mjs`), `authorizeAgentAction`, `evaluateGeasPolicy` | Harness approvals bind only to a tool ID: no principal, mission or target, no expiry and reusable. | Gate requires a trusted grant matching principal + mission + tool + target, not revoked, unexpired, `VERIFIED` and zero-cost; high and irreversible tools also need `humanApproved`. Hooks can only deny. |
| Recheck at execution | Autopilot re-runs capability and GEAS checks before dispatch | Harness checks once, before an opaque `run()`. | Gate re-reads the grant and session owner before every attempt, so a revocation between retries stops the call. |
| Pre/post tool hooks (`hooks.md`) | None in the harness | No interception point. | `preToolUse` (deny only, gets a private copy of arguments, errors fail closed) and `postToolUse` (transform or redact; errors withhold the result). |
| Cancellation and bounded execution | Autopilot leases, `AbortSignal.timeout` in GitHub reads | Harness has no timeout or cancellation. | Per-tool timeout with `AbortSignal` passed to the handler, external cancellation, and at most 3 attempts for idempotent tools only. Non-idempotent failures are marked `reconciliationRequired`. |
| Replay and duplicate execution | Autopilot idempotency keys; Digital Me receipts | Harness has none. | Gate claims each `callId` once through a caller-supplied durable ledger before any other check. |
| Per-principal credentials and state (`multi-tenancy.md` `baseDirectory`, `sessionFs`) | Provider credentials stay in the provider layer (`secretsStayOutsideAgentContext`) | No per-session state partition. | Gate-held state is keyed by principal + session per gate instance; `endSession` drops it. Credentials are never passed to the gate. |
| Structured events and receipt correlation (`hooks.md` lifecycle hooks) | `recordAgentTrace` (`src/lib/governance/agent-observability.ts`); Digital Me receipt publisher | Harness emits nothing. | Gate emits `tool.*` events and returns a receipt with call, session, mission, principal and grant IDs plus SHA-256 digests of canonical arguments and results. Raw arguments and results never enter events or receipts. |
| Quota boundary | Repository provider budget (`src/lib/ai/repository-provider-budget.ts`); three owner inference flags | Harness does not check quota. | Gate requires `consumeQuota` to succeed; tools with non-zero cost are rejected when the gate is created. |
| Custom agents and subagent allowlists (`custom-agents.md`) | Collaborator registry (`digital-me/src/agent-capabilities.mjs`), bounded Autopilot graph | None found that needs new code. | No change. |
| MCP server registration (`mcp.md`) | GLORIFIER MCP server and A2A runtime under #471 | No gap for this request; #471 owns conformance. | No change. |
| BYOK (`byok.md`) | Provider adapters and owner inference flags | Not applicable: BYOK moves billing to the key holder and does not prove free inference. | No change. |

## Optional Copilot adapter: not warranted now

The gate implements the controls above with existing primitives, as a source-only module with no production caller; the live paths remain ungated until that wiring is done and verified. A Copilot SDK adapter is not needed for these controls. It would also need, before any work: a separately sandboxed runtime host (the in-process native runtime is not a sandbox), proof that the runtime runs on an eligible host (Cloudflare Workers support is not shown), and an independently verified hard $0 account and quota boundary. None of these is verified, so no adapter, dependency, key or service is added.

## Candidate change

- `src/lib/ai/agent-harness-tool-gate.ts`: the governed tool-call gate described above (implemented and tested offline; not deployed or wired). It has no network access of its own and no production caller yet; wiring it into Autopilot or Digital Me is separate work that needs its own review.
- `src/lib/ai/agent-harness-tool-gate.test.ts`: offline tests with a fake transport. They cover unauthorized tools, principal mismatch, replay, stale and revoked grants, quota exhaustion, absent authority, cross-session state, timeout, cancellation, bounded retries, redaction, duplicate execution and the absence of network calls. They run inside the existing `npm run test:harness` CI step.

## Follow-ups that need the owner path

- A dedicated `test:tool-gate` script in `package.json` (protected manifest), if the owner prefers it to the import in `agent-harness.test.ts`.
- An owning principal on `AgentSession` and a durable `claimCall` ledger table (database migration).
- Recording `microsoft/copilot-sdk` in `docs/architecture/geas-upstream-ecosystem-sources.json` if GEAS should track the upstream on its cadence.
