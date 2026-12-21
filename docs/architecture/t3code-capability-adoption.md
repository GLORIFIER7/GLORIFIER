# T3 Code capability adoption into Digital Me

**Observed:** 2026-12-21. **Disposition:** upstream review only; native scoped
routing implementation proposed for review. No source-code import, installation,
provider activation, production deployment, model training or additional expenditure.

## Source provenance

- Public upstream: [pingdotgg/t3code](https://github.com/pingdotgg/t3code).
- Immutable revision: [60863d9108824a9a56626b591b4bbc59942e35cd](https://github.com/pingdotgg/t3code/commit/60863d9108824a9a56626b591b4bbc59942e35cd).
  GitHub reported a valid commit signature; the repository was not archived.
- [Root license](https://github.com/pingdotgg/t3code/blob/60863d9108824a9a56626b591b4bbc59942e35cd/LICENSE):
  MIT; Git blob `55ee675bb1de9e580b69f3dd68684df2a4dffba7`;
  SHA-256 `935d8f2af0c703f9c39517ee57cc4930b19d02d533be930b63f0e82f93614b43`.
  This observation does not clear individual files, assets or dependencies.
  Preserve applicable notices if code is ever reused; retain GLORIFIER branding.
- Reference [architecture](https://github.com/pingdotgg/t3code/blob/60863d9108824a9a56626b591b4bbc59942e35cd/docs/internals/01_architecture.md),
  [provider boundary](https://github.com/pingdotgg/t3code/blob/60863d9108824a9a56626b591b4bbc59942e35cd/docs/internals/03_providers.md),
  [ACP provider behavior](https://github.com/pingdotgg/t3code/blob/60863d9108824a9a56626b591b4bbc59942e35cd/docs/user/providers-acp.md),
  [permission modes](https://github.com/pingdotgg/t3code/blob/60863d9108824a9a56626b591b4bbc59942e35cd/docs/user/permission-modes.md) and
  [source control](https://github.com/pingdotgg/t3code/blob/60863d9108824a9a56626b591b4bbc59942e35cd/docs/user/source-control.md).
  The architecture and selected orchestration sources were read, not executed.
- GLORIFIER reference baseline: signed main
  `04f64864a510166e9274076717f1ff7503a6be39`. This patch does not change
  the existing model adapters, signer, durable mission store or schedules.

## Refine, do not duplicate

| Upstream pattern | GLORIFIER destination | Disposition |
| --- | --- | --- |
| Capabilities tied to a concrete provider instance, not provider brand | Digital Me collaborator registry and GEAS verification | Native scoped, bounded proposal implemented; no connection |
| Execution environment owns its workspace, agent sessions and credentials | Existing isolated coding-agent worktree and trusted runner | Scope is represented in proposal; actual isolation requires host verification |
| Command acceptance, durable command receipt, transactional persistence, outbox and settlement are separate | Existing Autopilot and Digital Me mission ledger, receipt binding and reconciliation | Evaluate exact transaction and recovery gaps before a separate patch; do not add a parallel database |
| Separate turn completion from checkpoint/diff/PR verification | Digital Me signer, receipt verification, #471 and evidence ledger | Plan evidence and approval stay separate; no new completion claim |
| Capability-based ACP adapters and handoff | Existing provider adapters, COORD/1, A2A, MCP | ACP compatibility is a future adapter experiment; do not claim A2A/MCP conformance |
| One server supports authenticated clients | Existing authenticated GLORIFIER observability surfaces | Future read-only client; no remote shell or T3 UI clone |

T3 Code is an orchestration system, not model weights or a model subscription
transfer mechanism. No new vendor APIs or dependencies are needed for this phase.
The upstream source-control guide describes forwarding selected GitHub credentials
to agent processes; GLORIFIER must **not** adopt that behavior. Similarly, do not
adopt full-access approval defaults, provider auto-installs, shared credential
stores, or remote Git publication from model processes.

## Implemented native contract

`digital-me/src/agent-capabilities.mjs` adds a pure selector without changing the
existing legacy routing contract. Its test lives in the existing Digital Me suite.
The expected scope is requester, mission, environment, worktree and immutable
revision. Only in-scope observations for the exact requested intent with verified
evidence, observed native capability and zero-additional-cost readiness are eligible.
Multiple instances of one collaborator are represented independently. The selector
returns only instance/receipt references, not live credentials, executable args,
provider text or authority. Mixed scope, duplicate instance ID or receipt digest, malformed input
or ambiguous input fails closed before any partial result. The registry remains
the allowlist; unknown ACP agents cannot be routed simply because advertised.

The output is a deterministic advisory proposal. Source and receipt digests are
identifiers, not cryptographic proof of receipt contents or cost. The function
does not verify signatures, freshness, capability claims, process containment,
workspace ownership or external effects. No network calls, process launch, writes,
provider inference, scheduler, or deployment are performed by the selector.

## Acceptance before any live integration

1. Independently verify the pinned source, code patch and exact-head CI; publish
   only with the existing authorized signed-PR path. Review file-specific licensing
   and supply-chain evidence before future upstream code import.
2. Bind authenticated verifier receipts (instance, requester, environment,
   worktree, intent, source revision, freshness and cost) to the already existing
   mission ledger; never let model messages create a trusted observation.
3. Require verified provider-native sandbox capabilities, isolated worktree
   identity and zero-cost policy before each dispatch. Do not auto-install ACP
   packages, pass repository-write credentials, reuse another account, or fall
   back to billed inference.
4. Use existing leases and attempt fences; quarantine uncertain side effects across
   restart. Validate cancellation, duplicate receipts, readback and review
   independence against disposable fixtures before any approved $0 canary.
5. Treat provider completion, workspace checkpoint, signed publication and
   independently verified task outcomes as separate states. No automatic merges
   or production deployment. Continue through existing GEAS and architecture watch
   lanes rather than creating another schedule.

No live/production verification or ACP conformance has been established by this
offline adoption. No changes to branch rules, signer or GEAS authorization.
