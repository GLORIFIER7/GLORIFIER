# Interoperability gap register

Status: **PARTIALLY VERIFIED — audit baseline only; no universal interoperability claim.**

Audit date: 2026-11-13  
Repository: `GLORIFIER7/GLORIFIER`

This register records gaps from a targeted read-only inspection of the default-branch source. It is not a claim that every source file, workflow, adapter, or remote endpoint was tested. Update each item only with linked source, test, CI, and (where applicable) live-probe evidence.

## Evidence reviewed

- `package.json`: provider and protocol test scripts; TypeScript/Node.js application dependencies.
- `src/lib/ai/registry.ts`: provider registry, governed fallback policy, bounded retry/cooldown logic, capability-based eligibility, and trace summarization.
- `src/lib/ai/provider-discovery.ts`: provider inventory, endpoint probes, provider status classification, and discovery metadata.
- `src/lib/ai/providers/nvidia-provider.test.ts`: mocked NVIDIA chat-completions response; explicitly not live inference evidence.
- `src/lib/ai/providers/anthropic.test.ts`: mocked Anthropic response and rate-limit behavior.
- `src/lib/ai/agent-harness.test.ts`: tool authorization and human approval behavior.
- `src/lib/federated-a2a-v3.test.ts`: lifecycle and governance invariants.
- `src/lib/asap-bridge.test.ts` and `docs/architecture/asap-protocol-integration.md`: handoff policy tests and explicit absence of live ASAP transport.
- `docs/architecture/cloudflare-workers-only-migration.md`: documents that the application still has unported backend routes and that Worker health does not prove provider, database, or authentication readiness.

## Gap register

| ID | Area | Observed evidence | Gap / required remediation | Acceptance evidence |
|---|---|---|---|---|
| INT-001 | AI provider contract | Registry unifies message generation and provider identity. | Define and test a versioned canonical request/response/error contract, including usage, finish reason, tool calls, structured output, streaming, and multimodal payload limits. | Contract tests for every adapter; schema compatibility tests; deterministic fixtures. |
| INT-002 | Capability-aware routing | Registry filters on discovery capabilities; discovery declares capability arrays. | Verify each advertised capability against actual model/provider support. Do not infer tool-calling, JSON mode, streaming, or multimodal support from provider identity alone. | Per-model capability evidence with tests; routing rejects unsupported features. |
| INT-003 | Provider discovery and authorization | Discovery distinguishes configured, authenticated, availability, and authorization states. | Test every status mapping, stale observations, timeouts, malformed JSON, non-JSON errors, and provider-specific model-list formats. Ensure discovery never equates an HTTP success with usable inference unless that is the probe contract. | Unit tests for each status class plus bounded live probes with redacted evidence. |
| INT-004 | Credential handling | Provider probes use server-side environment variables. | Review every adapter for credentials in URLs, telemetry, exceptions, logs, and persisted metadata. Prefer authorization headers where supported. | Secret-canary tests; log/trace redaction tests; no credentials in URLs or evidence records. |
| INT-005 | Retry and failover | Registry implements cooldowns and bounded retry/fallback policy. | Classify retryable errors structurally; ensure retries/failover cannot duplicate tool side effects or billable non-idempotent operations. Respect Retry-After and total deadlines. | Deterministic retry matrix, fake clock, attempt ceiling, idempotency tests. |
| INT-006 | MCP | The GitHub MCP Worker exposes a fixed, read-only stateless subset (`server/discover`, `tools/list`, `tools/call`) with legacy protocol compatibility. Local transport and tool-contract tests exist; this does not establish full protocol conformance. Historical TCK evidence and its provenance limits are recorded in the 2026-11-20 checkpoint below. | Re-run the pinned MCP 2026-07-28 TCK and legacy 2025-11-25 scenario against the exact repaired commit. Record the tested source SHA, workflow run, artifact, and protocol revision. Separate failures in advertised behavior from unsupported-capability tests, skipped/unscored extensions, and dependent checks that were not testable. Verify discovery/list/call with an independent client before expanding claims. | Exact-head Worker/Linux CI; pinned TCK results with source SHA and artifact; legacy scenario result; independent external-client evidence; Host/Origin, rate-limit, argument-validation, and error-envelope regression evidence. |
| INT-007 | A2A | A2A 1.0 JSON-RPC implements authenticated `SendMessage` task creation/continuation, `GetTask`, requester-scoped `ListTasks` with durable cursor pagination, and `CancelTask` for queued requester-owned tasks. Cancellation is constrained by task ID, requester ID, and `status = 'queued'`; running tasks are deliberately returned unchanged because the executor has no provider-interruption signal. These are local source/CI contracts, not full A2A conformance. Streaming/subscription, history, raw/URL file parts, duplicate-message idempotency, full artifact/history semantics, retry behavior, and external TCK/client evidence remain unverified. | Complete remaining lifecycle and transport semantics without overstating queued-only cancellation; add provider cancellation only when the executor exposes a real interrupt signal. Pin A2A 1.0.1 fixtures and run the official TCK plus a controlled two-agent staging exchange. | Exact-head CI for A2A JSON-RPC, durable runtime, SQL-binding, Express, and authenticated-exchange tests; official A2A 1.0.1 TCK report, authenticated external-client tests, and a controlled two-agent integration report. |
| INT-008 | ASAP | Adapter seam and policy tests exist; documentation says no live transport is enabled. | Keep feature default-off until a concrete transport includes signature validation, replay protection, idempotency, endpoint allowlists, bounded retries, and audit persistence. | Security tests, upstream schema validation, staging handoff evidence, owner approval. |
| INT-009 | Language adapters | All eleven first-party HTTP/JSON SDKs are present: Python, Go, Java, Kotlin, C#/.NET, Rust, PHP, Ruby, Swift, Dart, and JavaScript/TypeScript. Each package has shared wire-fixture tests and a named CI target documented in `sdk/README.md`. | Keep every SDK claim limited to its exact tested runtime, OS, and architecture. These mocked/local HTTP contract suites do not prove a live Neural origin, external A2A/MCP conformance, or universal platform coverage. An inventory validator now requires the eleven package paths, documentation rows, capability records and language-specific CI jobs to stay aligned. | Exact-head SDK CI on every documented target, with shared fixture parity; separate live-origin and external-protocol evidence for broader claims. |
| INT-010 | OpenAPI and schema distribution | A canonical OpenAPI 3.1 contract exists at `docs/architecture/openapi/glorifier-neural-adapter.openapi.json` for the Neural HTTP task adapter. It does not describe the full Worker, A2A, MCP, or provider API surface; no root-level unified `openapi.yaml` or `mcp.json` was found. A contract/source drift gate now exists in `src/lib/governance/neural-openapi-adapter-drift.test.ts` (wired into `prebuild:frontend` via `npm run test:neural-openapi-drift`); it compares the documented Neural adapter paths and methods against the Worker route table `NEURAL_ADAPTER_ROUTE_TABLE`. It covers that adapter boundary only and does not establish a unified Worker, A2A, MCP, or provider API inventory. | Extend or generate a unified API inventory from the canonical source contracts without creating duplicate schemas. Pin protocol revisions and make schema/source drift fail CI. | Every advertised endpoint and protocol operation maps to a canonical versioned schema; generated schemas validate and a drift test passes. |
| INT-011 | Observability and evidence | Registry tracing summarizes provider attempts/statuses and filters provider IDs. | Verify secret/PII redaction, correlation IDs, stable error codes, latency/usage fields, and evidence links across all providers and protocols. | Redaction tests, trace contract tests, correlation propagation tests. |
| INT-012 | Runtime proof | Worker migration document records some live endpoint checks but explicitly leaves provider/authentication and other dependencies unprobed. | Keep source tests, mocked tests, CI, live provider inference, and production readiness as distinct evidence levels. | Timestamped endpoint-specific probe records; no inference from Worker liveness to provider readiness. |


## MCP conformance evidence checkpoint — 2026-11-20

Historical result summaries are retained for traceability, not as proof of full conformance or the current final PR head.

- Public Pages runs on 2026-11-16 used main source SHA `eebc2fa17b32fa1cbe05b4bf888b5c7f68eda984`: [#43860648984](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/43860648984) reported 64 passed / 97 failed; [#43862723023](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/43862723023) reported 64 passed / 96 failed. Both predate PR #941 and do not include its repairs.
- Initial branch-local run [#44643922029](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/44643922029), artifact [#14586439361](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/44643922029/artifacts/14586439361), tested PR #941 source SHA `affe861d6339ad6c6a917b3136ec9d547f91d9a2` and reported 102 passed / 63 failed. It preceded the subsequent Host/Origin and protocol-version repairs.
- Follow-up run [#44645410285](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/44645410285), artifact [#14588875543](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/44645410285/artifacts/14588875543), tested PR #941 source SHA `4808431fa31acac0729bf37024a40d80597d5d92` and reported 104 passed / 61 failed. The nine commits between the two tested heads include the Host/Origin authority validation fixes, empty/malformed-header guards, and supported-protocol-version alignment (commits `220343c8`, `bda4cea0`, `0240d35b`, `377e8b6b`, `3a78452e`, `634b551b`, `2467afb9`, and `683c47f3`); this follow-up therefore includes those PR repairs, but it does not test the final PR head. The downloaded artifact contains 181 individual records (107 `SUCCESS`, 61 `FAILURE`, 7 `SKIPPED`, 5 `WARNING`, and 1 `INFO`); these record totals are not interchangeable with the official scored conformance summary.

The 61 failures in the follow-up are scored failures, not the extension/pending cases. They include scenarios for prompts/resources/completion, input-required/elicitation, tasks, multimedia/progress, and dependent assertions that cannot succeed when a prerequisite or unadvertised capability is absent. A remaining missing-capability diagnostic exercises a sampling-dependent tool intentionally not exposed by this read-only endpoint; its companion HTTP-status assertion was reported as not testable. These outcomes do not establish a defect in every advertised read tool, but they do mean the official full-server suite is not passing. The separate extension/pending group contains 13 unscored scenarios (12 with failure status); the runner states these do not affect the conformance score and they are not included in the 61 scored failures. Skipped and warning checks are likewise recorded separately, not counted as passes.

The exact tested SHAs above establish provenance for these historical runs. Neither run tested the current PR #941 final head; the latest TCK result remains 104 passed / 61 failed on `4808431fa31acac0729bf37024a40d80597d5d92`. The next accepted result must record its source SHA and separate scored assertions, unscored extension scenarios, skipped checks, and warnings. Full MCP conformance remains **NOT VERIFIED**.

## Required implementation order

1. **Inventory and contract:** locate all adapters and existing schemas; avoid creating a parallel contract if one already exists.
2. **Deterministic tests:** add shared provider/protocol fixtures and failure matrices before modifying adapter behavior.
3. **Security fixes:** eliminate credential leakage; enforce endpoint allowlists, payload bounds, authorization, and idempotency where applicable.
4. **Conformance:** validate MCP and A2A implementations against explicit protocol versions and upstream schemas; keep ASAP disabled until its gates pass.
5. **Language parity:** apply the same contract fixtures to each language adapter that actually exists.
6. **CI enforcement:** add drift detection and required test commands only after confirming the repository's current workflow conventions.
7. **Staging verification:** run controlled integration probes with approved credentials; record status, timestamp, model/version, latency, and redacted evidence.
8. **Release decision:** require human review for secrets, production configuration, merges, deployment, and financial actions.

## Truthful status rules

- Dependency present != adapter conformant.
- Credential configured != authenticated.
- Authenticated != inference available.
- Mocked test pass != live provider pass.
- Agent card discovered != remote agent trusted.
- Fixed-scope GitHub MCP endpoint != general-purpose MCP provider interoperability or full protocol conformance.
- A2A task lifecycle unit test != cross-agent interoperability.
- Worker health != application/provider/database readiness.
- No observed failure != verified success.

Use `NOT VERIFIED` until acceptance evidence exists; use `DEGRADED` only when an actual failed observation supports that state. This register does not authorize deployment, credential changes, external calls, merges, or paid operations.

## Mintlify MCP discovery — 2026-10-26

| ID | Area | Observed evidence | Gap / required remediation | Acceptance evidence |
|---|---|---|---|---|
| INT-015 | Cross-platform SDK coverage | Native SDK CI on PR #728 head `319897d4316862f8c73726c6825c1b6ff7270aad` passed all eleven SDK jobs. Python 3.12, Go 1.26.x, and Node.js 24.12.0 passed on Windows Server 2022 x86_64 and macOS 15 ARM64; Swift also passed on macOS 15 ARM64. Evidence is retained in capability records and [run #42402454620](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42402454620). | The exact combinations passed are now recorded. Windows for the other seven SDKs, Linux ARM64, other OS/architecture/runtime tuples, and every untested language binding remain NOT VERIFIED. | Add each new platform only with its own exact runtime/OS/architecture CI evidence; never extrapolate one SDK's result to another. |
| INT-014 | JavaScript/TypeScript Node SDK | `sdk/javascript` adds a dependency-free Node.js HTTP client, TypeScript declarations, shared fixture tests, and origin/auth/redirect/timeout/size guards. The exact Node.js 24.12.0 / Ubuntu 24.04 x86_64 CI job passed 9/9 tests in run #42016850741. | Retain the exact Node.js 24.12.0 CI evidence and extend the runtime matrix only with deliberate supported-version policy. | Successful exact-head CI on Node.js 24.12.0 / Ubuntu 24.04 x86_64, plus regression checks for shared fixtures, auth scope, origin allowlists, timeouts, and bounded bodies. |
| INT-013 | Mintlify documentation discovery | Mintlify Admin MCP can list the `glorifier` deployment, enumerate its navigation, and read `index.mdx` and `quickstart.mdx`. A PARTIALLY VERIFIED capability record was added to `docs/architecture/interoperability-capabilities.json`. | This proves read-only connector access only. The inspector has not been shown to call Mintlify programmatically at runtime, validate MCP protocol behavior, or synchronize documentation evidence automatically. Both inspected pages still contain starter-template text. | Add a least-privilege Mintlify connector adapter behind the existing inspector contract; redact credentials and page-sensitive metadata; test unavailable/unauthorized responses, pagination, timeouts, stale evidence, and schema validation; retain redacted test/CI evidence. Do not elevate status without those results. |

## Fresh evidence checkpoint — 2026-10-30T03:48:17Z

Default-branch baseline at audit start: `cab3ba28faf4b6cb66552dc09fe36655569ffdd2`.

The exact-main-commit Interoperability Linux validation run [#40998469483](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/40998469483) completed successfully:
- Ubuntu 22.04 x86_64 source job passed evidence freshness policy, MCP interoperability registry policy, registry and capability validation, TypeScript, Worker/interoperability boundary tests, chain-specific read-only verifier test vectors, frontend build, and static output verification.
- Ubuntu 24.04 x86_64 source job passed the same checks.
- Ubuntu 24.04 x86_64 container job built both distroless and Ubuntu images and passed health and graceful-shutdown smoke tests.

This establishes repository CI behavior for the named Ubuntu x86_64 targets only. It does not establish live provider inference, a deployed Neural origin, external MCP or A2A conformance, production egress configuration, or live EVM/BNB/Solana RPC reachability.

### Live evidence freshness correction

The registry's previous live observations for Neural health/readiness, Worker runtime verification, operational reports, and identity were last recorded on 2026-10-29T03:45:21Z. At this checkpoint they are more than 24 hours old. Their live status is therefore now `NOT OBSERVABLE`; historical HTTP results remain recorded as historical evidence and have not been rewritten as current success or current failure.

A new approved read-only production probe is required before any of those live capability rows can be promoted. No production configuration, secrets, provider egress, database writes, deployment, or blockchain transactions were performed for this refresh.



## Protocol conformance boundary review — 2026-10-30

This source review pins the standards targets for the next implementation work. It does **not** promote either adapter to VERIFIED.

### A2A target: specification 1.0.1

- Normative discovery URI: `/.well-known/agent-card.json`.
- **The standard Agent Card is implemented on GLORIFIER main.** `src/worker.ts` serves `GET /.well-known/agent-card.json` directly from the Worker using `buildA2AAgentCard` in `src/lib/a2a-v1.ts`. It declares the JSON-RPC interface at `/api/a2a/v1`, protocol version 1.0, and bearer authentication. Streaming, push notifications, and extended Agent Card are explicitly false; they are not claimed as supported.
- **The A2A request path is also present in main source.** The Worker accepts authenticated `POST /api/a2a/v1` requests using `application/a2a+json` or `application/json` and forwards the request to the configured backend. `src/lib/a2a-v1-express.ts` provides the backend JSON-RPC route, binds task ownership to the authenticated requester, and requires persistent task storage before handling requests. The task handler exposes SendMessage, GetTask, ListTasks, and requester-scoped cancellation for queued tasks; running work is not represented as canceled without a real executor interrupt.
- These changes were merged by [PR #629](https://github.com/GLORIFIER7/GLORIFIER/pull/629) (merge commit `7d11085a40f2a935a7ff226a9cb8f63c311b224d`). Its exact PR head was `1b3771267cccbab86087eb5b668fb320120e9c21`; the PR record reports the Worker build, Linux interoperability, Build and Test, CodeQL, SDK, and governance checks successful. Main-branch A2A task-persistence, JSON-RPC, Express, and authenticated-exchange tests also passed in [run #43019184537](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/43019184537) on exact main commit `30573ff17d8b06f84004b9ec8f7f6575dcfde80f`.
- **This is implementation and CI evidence, not external conformance.** The 2026-11-11 production release checkpoint deployed Worker v1002 from `038fe738e9fdc5fbbb0472343198c19d75cd7643`; its GET-only smoke did not exercise an authenticated A2A task POST or an independent client. No live authenticated task exchange, independent A2A client, official A2A 1.0.1 TCK report, or controlled two-agent lifecycle test is recorded. The route can remain unavailable when its backend origin, credentials, or persistent task store are not configured.
- The upstream A2A TCK's v1.0.1 transport-error mapping alignment is still under review in [a2aproject/a2a-tck#232](https://github.com/a2aproject/a2a-tck/pull/232) as observed on 2026-11-13. Do not count an unaligned or incomplete TCK run as conformance evidence.

Normative source: [A2A 1.0.1 specification — Agent Card discovery and supported interfaces](https://github.com/a2aproject/A2A/blob/3303592588e388e62e0f69f701af531d2f4e3991/docs/specification.md#8-agent-discovery-the-agent-card).

Reproducible upstream snapshot: repository commit `3303592588e388e62e0f69f701af531d2f4e3991` (release tag `v1.0.1`); `docs/specification.md` Git blob SHA-1 `382185a53b312cd6a60f5ac536ec5a356437ce77`. The full commit and blob identifiers, not the moving default branch, define this audit reference. Full acceptance still requires a current official TCK report, independent authenticated client interoperability, and a controlled two-agent task test against an explicitly authorized endpoint.

### MCP target: specification revision 2026-07-28

- The selected target revision is `2026-07-28`; future or earlier revisions must be treated as separate compatibility targets.
- For this revision, the server discovery operation is `server/discover`; it reports supported protocol versions, capabilities, and server identity. It is not itself proof that tool/resource/prompt operations or transports are implemented.
- The conformance plan must not assume the older initialize/notifications/initialized sequence is mandatory for the selected stateless Streamable HTTP design. Legacy stdio compatibility is a separate transport concern.
- Current GLORIFIER source includes a fixed-scope `POST /mcp` GitHub bridge. It implements JSON-RPC `initialize`, `ping`, `tools/list`, and `tools/call` for four read-only tools pinned to the public `GLORIFIER7/GLORIFIER` repository. The route is POST-only, returns JSON, and does not implement a GET SSE stream or session state. Its Worker tests cover initialization at `2025-03-26`, tool discovery/calls with mocked upstream responses, request bounds, origin checks, and rate limiting.
- This bridge does not implement the selected `2026-07-28` `server/discover` operation or establish resources, prompts, general-purpose provider adapters, A2A 1.0.1, or external client interoperability. The handler's later protocol version strings are not conformance evidence by themselves; the checked-in Worker test explicitly verifies `2025-03-26` only.
- The `server/discover` operation in the selected specification reports supported protocol versions, its supported capabilities, and server identity. This describes the target specification, not current GLORIFIER implementation. The agent harness's tool authorization is not MCP conformance.

Normative source: [MCP 2026-07-28 server/discover](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/b488c16623e5202a3961e551886044577ae0f096/docs/specification/2026-07-28/server/discover.mdx).

Reproducible upstream snapshot: repository commit `b488c16623e5202a3961e551886044577ae0f096`; `docs/specification/2026-07-28/server/discover.mdx` Git blob SHA-1 `f6fc1acf974819d99338d2be25ad953fcb9e57a6`. The selected MCP reference-server examples are pinned to repository commit `cabf72d388c0b9a82d4ac77aee1843c215a23e8b` (2026-10-28). Acceptance requires a revision-pinned protocol fixture suite, implemented transport and discovery, tools/list and tools/call behavior where tools are advertised, authorization/error/cancellation/timeout/body-size tests, and a real client/server integration test using local fixtures.

### Explicit non-claims

Neither A2A nor the broader MCP adapter capability is currently marked VERIFIED. PR #595 added the fixed-scope GitHub MCP route and was merged on 2026-11-01; Cloudflare deployment metadata for the Worker was observed separately. Public endpoint reachability and an external MCP client handshake remain NOT OBSERVABLE / NOT VERIFIED from this audit environment. The next code changes must be test-first and separately reviewable.

## Source implementation checkpoint — 2026-11-03

This section updates the 2026-10-30 source-only gap review above. It records draft PR #629 implementation and CI evidence; it does **not** promote the A2A/MCP capability to VERIFIED or claim a production rollout.

### A2A 1.0.1 discovery

Draft [PR #629](https://github.com/GLORIFIER7/GLORIFIER/pull/629) adds the standard `GET /.well-known/agent-card.json` endpoint to the Cloudflare Worker. The Worker constructs the Agent Card locally, serves GET and HEAD only, rejects other methods, and does not require the legacy backend to be reachable for discovery. The card advertises the existing `/api/a2a/v1` JSON-RPC interface, A2A protocol version 1.0, its current supported capabilities, and the Bearer authentication requirement.

The inaccurate `bearerFormat: JWT` claim was removed because the exact production token format has not been established. The A2A HTTP boundary now accepts the A2A 1.0.1 preferred `application/a2a+json` media type while retaining `application/json` for backwards compatibility.

**Important boundary:** The card is discovery metadata only. The Worker `/api/a2a/v1` endpoint remains a Bearer-authenticated proxy to the configured backend. This change does not create a new native A2A message/task runtime, prove that the backend is configured, or establish authenticated cross-agent task exchange.

### MCP 2026-07-28 discovery and stateless request versioning

The same draft PR adds MCP 2026-07-28 `server/discover` to the existing fixed-scope, stateless GitHub MCP route. Modern requests must include matching `io.modelcontextprotocol/protocolVersion` metadata in the JSON-RPC request and `MCP-Protocol-Version: 2026-07-28` in the HTTP header. The server reports its supported versions, the implemented tools capability, server identity metadata, and a public cache scope. Modern `tools/list` and `tools/call` return the modern completion envelope; unsupported or mismatched versions return the protocol-version error `-32022`.

The older 2025 `initialize`, `ping`, `tools/list`, and `tools/call` path remains available for backward compatibility. The modern stateless path does not require the legacy initialize handshake.

The endpoint continues to expose exactly four read-only GitHub tools, pinned to the single public `GLORIFIER7/GLORIFIER` repository. It does not advertise resources or prompts because those operations are not implemented. It retains the existing HTTPS GitHub API origin restriction, repository/path validation, bounded request and response sizes, timeout, origin policy, per-client tool-call rate limiting, and no credential forwarding.

### Source and CI evidence

- [PR #629](https://github.com/GLORIFIER7/GLORIFIER/pull/629) is open as a draft and unmerged.
- The PR's dedicated [Cloudflare Worker validate-and-build run #41595118378](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41595118378) passed TypeScript, Worker tests, integration registry/data-truth tests, Neon adapter tests, production smoke contract tests, OpenSea read-only tests, frontend build/static-output checks, and Wrangler dry-run. Its production deployment job was correctly skipped.
- [Interoperability Linux run #41595118106](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41595118106) passed the Ubuntu 22.04 and Ubuntu 24.04 source checks. Each source job passed evidence-freshness and MCP-registry policy tests, A2A 1.0 JSON-RPC and Express contract tests, A2A runtime formatting, pinned A2A/MCP protocol-boundary tests, capability-registry validation, Worker/interoperability tests, chain-specific read-only verifier fixtures, TypeScript, frontend build, and static output verification. The Ubuntu 24.04 container-build job was still running at the time these records were added.
- These are draft-branch source/test and CI observations. Test fixtures use controlled upstream responses; they do not prove live public MCP client connectivity, a production A2A task exchange, or live EVM/BNB/Solana RPC reachability.

### Remaining acceptance gates

The overall `protocol.a2a-mcp-adapters` capability remains **NOT VERIFIED**. It must not be upgraded based solely on local tests or CI. Remaining evidence includes:
- review and merge of PR #629 after exact-head checks and independent review;
- external MCP clients successfully discover the deployed server, list tools, and execute a read-only call using the selected 2026-07-28 request contract;
- an A2A 1.0.1 client discovers the deployed Agent Card and completes an authenticated message/task exchange against an owner-configured, reachable backend;
- production deployment and endpoint-specific health evidence after the protected release gate is run.

No production route, traffic percentage, secret, domain, Neural origin, database, provider, or blockchain state was changed in this source update.


### Exact-head verification refresh — 2026-11-03

The following checks completed successfully on PR #629 head `156674a5442173ac0ea8d5355aa7d3eeacfc7c28`:
- [Cloudflare Worker validate-and-build run](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41596260158): type-check, Worker regression tests, integration registry/data-truth, Neon Hyperdrive adapter, production smoke contracts, OpenSea read-only integration, frontend build/static output, and Wrangler dry-run passed. The production deploy job was skipped.
- [Interoperability Linux run](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41596260044): Ubuntu 22.04 and 24.04 source checks passed, including protocol-boundary, MCP registry, A2A 1.0 contract/Express, and chain-verifier fixture tests. Distroless and Ubuntu 24.04 images passed build, health and graceful-shutdown checks.
- [GLORIFIER CI](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41596260037): build, Supabase default-privilege integration, and agent-state/Postgres integration passed.
- [GLORIFIER Build and Test](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41596260022): passed.
- [SDK conformance](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41596260117): Python 3.10/3.11/3.12 and Go 1.26.x/1.27.x passed.
- [CodeQL](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41596260054): passed.
- Snyk, DeepScan, CircleCI Worker validation, and Netlify deploy preview checks: passed for the same exact PR head.
- The npm workflow validated package metadata, dependencies, lint, frontend build and publish contents; its actual npm publish job was skipped.

The Docker image PR workflow was still running at the time of this checkpoint. No package was published. The overall A2A/MCP capability remains **NOT VERIFIED**: all evidence above is source, test, static-analysis, or CI evidence. It does not demonstrate external MCP client discovery/tool calls, a live authenticated A2A task exchange, or production availability. The protected production deployment remains skipped and the two draft PRs remain unmerged.


## JavaScript / TypeScript SDK implementation checkpoint — 2026-11-05

A server-side Node.js package now exists on branch `feat/javascript-typescript-sdk-interoperability` at `sdk/javascript`. It implements the existing language-neutral HTTPS/JSON task contract and reuses the canonical shared fixture set. The native SDK workflow now includes a Node.js job using the repository's pinned `.node-version` (24.12.0).

Exact target-runtime evidence: the JavaScript / TypeScript job passed 9/9 tests on Node.js 24.12.0 / Ubuntu 24.04 x86_64 at PR #663 head `23d43cd19e0333e57d813759f2efb9a199610c69` in [run #42016850741](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42016850741). The capability is VERIFIED only for this named target; other runtimes/platforms and live Neural/provider behavior are not covered.

This does not change the status of live Neural origin configuration, provider inference, MCP/A2A external conformance, operating-system/architecture breadth, blockchain RPC reachability, or production deployment. No external credentials, production secrets, or deployments were changed; the CI workflow source was extended on this branch only. The exact Node.js 24.12.0 target is now verified by run #42016850741.


## Live production evidence checkpoint — 2026-11-05T15:00:25Z

Repository: `GLORIFIER7/GLORIFIER`; public Worker: `https://glorifier.glorifier.workers.dev`.

The GitHub Actions full-stack smoke run #42050507342 produced the following sequential read-only observations:

- `GET /api/health`: HTTP 200 in 166 ms. This proves Worker/assets health only.
- `GET /api/identity`: HTTP 503 with the explicit `not-ready` contract. The canonical domain and primary organization email are not configured; no domain identity is claimed.
- `GET /api/reports/summary`: HTTP 502 after 5,068 ms with `NEON_REPORTS_QUERY_FAILED`. Cloudflare's retained issue occurrence contains a `hyperdrive_connect` span of approximately 5,008 ms.
- `GET /api/runtime-verification`, immediately afterward: HTTP 200 in 816 ms; the response reports a successful Neon Hyperdrive exact-count query in 701 ms and 30 registered connection rows. Neural origin is not configured; authentication and AI execution were not probed.

The Neon control-plane inspection showed that main compute uses `suspend_timeout_seconds: 0`. The failed report request's timestamp coincided with the compute wake-up timestamp; once awake, the existing `glorifier_worker_ro` role could read the aggregate-only operational-count view. The six observed counts were: connection approvals 9; connection events 251,212; connection registry 30; intelligence analyses 266; intelligence evidence 1,099; intelligence reports 133. These are operational counts, not revenue or independently verified business outcomes.

### Remediation under review

[PR #669](https://github.com/GLORIFIER7/GLORIFIER/pull/669) proposes a bounded 15-second Hyperdrive connection timeout, preserves the existing 5-second per-statement SQL timeout, and gives only the reports smoke probe a 35-second deadline (connect + up to three read-only statements + transport margin); all unrelated smoke probes retain 10 seconds. The branch includes regression tests for the connection budget and route-specific smoke deadline. Its current final-head CI is being rerun after this refinement. Production deployment remains skipped. Until the PR passes final-head CI, is merged through the repository's required review process, deployed, and a new live smoke passes, the operational report capability remains **DEGRADED**.

## Linux host-agent implementation checkpoint — 2026-11-08

A bounded pull-based Linux host-agent implementation is being prepared on branch `feat/linux-host-agent-pull-runtime-20261108`. It adds owner-gated enrollment and task approval, per-host bearer credentials stored as SHA-256 digests, outbound HTTPS heartbeat/task polling, lease-bound task results, task-history inspection, and credential revocation. The Python agent exposes only three fixed read-only diagnostics (`host.info`, `memory.info`, and `disk.info`) and is designed to run as an unprivileged systemd service.

The implementation intentionally does not expose arbitrary shell execution, sudo, service control, file writes, package installation, or privilege escalation. A task is approved only when created through the owner-authenticated API route. Stale heartbeats are treated as offline; expired leases cannot accept late results.

**Status: NOT VERIFIED.** This is source implementation only. No authorized host has been enrolled, installed, heartbeated, or used to complete a task. The API requires a deployed backend, database access, and the reviewed Worker backend origin/exact-host allowlist where the Worker is the public entry point. Exact-head CI, human review, deployment, real-host heartbeat, task-result and revocation evidence are required before promotion.

See [the Linux host-agent integration contract](./linux-host-agent.md) and [the agent installation guide](../../agents/linux-host-agent/README.md).


### Current read-only GLR chain refresh — 2026-11-13

Observation time: `2026-11-13T02:53:07Z`. These calls used the existing GLORIFIER Alchemy app and were read-only. No signing, transaction submission, wallet use, token transfer, mint, or contract write was performed.

| Network | Current observation | Result |
| --- | --- | --- |
| Ethereum Mainnet | `eth_chainId`, `eth_blockNumber`, `eth_getCode`, and read-only `eth_call` against the owner-designated GLR ERC-20 | Chain ID `0x1`; block `0x192e15f`; non-empty code; name `GLORIFIER`; symbol `GLR`; 18 decimals; total supply 1,000,000,000 GLR |
| BNB Smart Chain Mainnet | Same read-only RPC methods against the owner-designated GLR BEP-20 | Chain ID `0x38`; block `0x7f19dc4`; non-empty code; name `GLORIFIER`; symbol `GLR`; 18 decimals; total supply 1,000,000,000 GLR |
| Solana Mainnet Beta | `getGenesisHash`, finalized `getBlockHeight`, `getTokenSupply`, and parsed finalized `getAccountInfo` for the GLR Token-2022 mint | Mainnet genesis hash matched; finalized height 446781316; supply 1,000,000,000 GLR at 9 decimals; initialized GLORIFIER / GLR mint; mint, freeze, metadata-pointer and metadata-update authorities are null |

The three chain capabilities remain **PARTIALLY VERIFIED**. These observations verify current read-only RPC reachability and token metadata only; they do not prove a transfer receipt, recipient settlement, or the production payment-verification path. The second same-deployer Ethereum GLORIFIER/GLR contract identity remains unresolved.


### Fresh read-only GLORIFIER–NEURAL and A2A discovery probe — 2026-11-13

Observation time: `2026-11-13T02:58:54Z`. The Cloudflare API confirmed GLORIFIER Worker v1002 at 100% traffic (deployment `20ca85d6-a1b5-487e-a43e-d7b459611a66`, version `3c93b20d-e602-4e9e-b3bb-3c139a311024`) and standalone NEURAL Worker v36 at 100% traffic (deployment `ab78475f-dcf6-46a1-b7a4-e823bd1559ca`, version `f1a26f39-e46f-4d9d-b982-f66f21f2e115`). GLORIFIER's `GLORIFIER_NEURAL` service binding is present. In both versions, external data egress, model inference, and paid-inference authorization remain `false`; no secret values were read.

Fresh public GET results:

| Route | Result | Interpretation |
| --- | --- | --- |
| GLORIFIER `/api/neural/health` | JSON `PARTIALLY VERIFIED`; process `VERIFIED`; providers/database/PyTorch `NOT VERIFIED` | Proxy reaches NEURAL process; this is not provider/database readiness |
| NEURAL `/health` | Same JSON `PARTIALLY VERIFIED` | Process responds directly; dependencies are not verified |
| GLORIFIER `/api/neural/ready` | HTTP 503 | Readiness not available under the current default-deny configuration |
| NEURAL `/ready` | HTTP 503 | Readiness not available under the current default-deny configuration |
| GLORIFIER `/.well-known/agent-card.json` | Fetch intercepted by Cloudflare Access: `login_required` | The standard source route exists, but unauthenticated external discovery was not observable from this probe context |

No authenticated task POST, provider prompt, model inference, external egress, or database mutation was performed. A2A external discovery/client interoperability remains **NOT VERIFIED**; the Access result is not a route-absence finding and must not be treated as a successful Agent Card fetch.

### Remaining universal-interoperability gates

- The eleven first-party SDKs have bounded language-specific CI evidence. This does not establish every operating system, architecture, runtime version, or live NEURAL connection.
- **A2A source:** the standard Agent Card route and authenticated JSON-RPC proxy/backend handler are merged on GLORIFIER main (PR #629). Local task-lifecycle and authenticated-exchange tests passed in the cited exact-main run. This does not prove that a live backend is currently configured or that an independent A2A client can complete a task.
- **A2A external acceptance:** official v1.0.1 TCK, authenticated external-client interoperability, and a controlled two-agent lifecycle test remain **NOT VERIFIED**. The TCK's v1.0.1 transport-error mapping alignment is still under review upstream in PR #232; do not overstate any TCK result.
- **MCP external acceptance:** the official MCP 2026-07-28 server TCK and independent client handshake/discovery/tools-list/read-only-call remain **NOT VERIFIED**. GLORIFIER PR #819 added a manual-only, read-only TCK workflow with its opt-in defaulting to false; no TCK run or external client result is recorded.
- **GLORIFIER–NEURAL production:** a fresh read-only Cloudflare deployment/API readback at `2026-11-13T02:58:54Z` confirms GLORIFIER Worker v1002 and NEURAL Worker v36 remain at 100% traffic, with the GLORIFIER_NEURAL service binding present. External egress, inference, and paid-inference authorization remain false on both exact versions. Fresh public GET checks through GLORIFIER `/api/neural/health` and directly against NEURAL `/health` each returned `PARTIALLY VERIFIED` (process verified; providers, database, and PyTorch not verified); both readiness GET routes returned HTTP 503. current live readiness is therefore NOT VERIFIED for an authenticated task/inference exchange. No authenticated task POST or model inference is recorded.
- **Linux host agent:** source and GitHub-hosted Ubuntu contract tests are merged, but no owner-authorized real Linux host enrollment, heartbeat, task claim/result receipt, lease expiry, or revocation is verified.
- **Blockchain:** fresh read-only Alchemy observations dated `2026-11-13T02:53:07Z` are recorded above for Ethereum, BNB Chain, and Solana. The three transfer/payment capabilities remain PARTIALLY VERIFIED; no transfer receipt, payment settlement, signing, mint, or contract write is claimed.
- **Identity and wider assurance:** canonical organization domain/email and a real owner authentication session remain unverified. Cryptographic agent identity, runtime sandbox isolation, GPU/Kubernetes/NVIDIA Dynamo deployment, provider billing reconciliation, and independent economic outcomes also remain unverified.
- The canonical OpenAPI document still covers the NEURAL adapter rather than a complete versioned API/protocol schema inventory; a repository-wide schema drift gate remains outstanding.

No production deployment, database setting change, privilege change, credential change, wallet signing, or financial action was performed in this checkpoint.


## Live GLORIFIER–NEURAL production evidence checkpoint — 2026-11-09

Observation window: **2026-11-09T15:33:23Z–15:33:47Z**. All requests in this checkpoint were unauthenticated, read-only GETs. No task POST, model inference, credential read/change, database mutation, or production deployment was performed.

### Deployed state

- Cloudflare reports the production `glorifier` Worker deployment `3292d6bf-d40c-4682-9b6d-ff5faf41aa1b` at **100% traffic**, Worker version **994**, created at `2026-11-09T01:53:21.985954Z`. Version metadata ties it to release commit `ba13862ac05ae26dc5096c4774c52a10a4e9d1ab`.
- That active GLORIFIER version contains `GLORIFIER_NEURAL_ORIGIN=https://glorifier-neural.glorifier.workers.dev` and the exact-host allowlist, but its deployed version binding inventory does **not** contain the `GLORIFIER_NEURAL` service binding.
- Cloudflare reports standalone `glorifier-neural` deployment `3d97535a-efc5-45b3-b5a3-be2bb4afda5c` at **100% traffic**, Worker version **33**, created at `2026-11-09T11:40:45.754352Z`.

### Fresh live observations

| Endpoint | Observation | Interpretation |
| --- | --- | --- |
| GLORIFIER `GET /api/neural/health` | HTTP 404, body `error code: 1042`, 2026-11-09T15:33:23Z | Production proxy cannot currently reach the same-zone Worker. |
| GLORIFIER `GET /api/neural/ready` | HTTP 404, body `error code: 1042`, 2026-11-09T15:33:25Z | No upstream readiness result is being returned through the proxy. |
| NEURAL `GET /health` | HTTP 200, `PARTIALLY VERIFIED`, 2026-11-09T15:33:43Z | Process is VERIFIED; provider, database, and PyTorch checks on this endpoint remain NOT VERIFIED. |
| NEURAL `GET /ready` | HTTP 200, `READY`, 2026-11-09T15:33:47Z | Provider, database, authentication, and rate-limit checks report VERIFIED; optional audit/task-run persistence are not configured; `inference_performed=false`. |
| GLORIFIER `GET /api/health` and `GET /api/runtime-verification?probeAi=false` | Cloudflare Access sign-in HTML was returned | HTTP 200 here is an Access interstitial, not application health or runtime-verification evidence. |

### Source repair and deployment gate

PR [#774](https://github.com/GLORIFIER7/GLORIFIER/pull/774) merged to `GLORIFIER7/GLORIFIER` main at `2026-11-09T14:48:42Z`. It adds the `GLORIFIER_NEURAL` Cloudflare service binding to `wrangler.jsonc` and changes `src/worker.ts` to call `env.GLORIFIER_NEURAL.fetch(...)` rather than ordinary public `fetch()` to the same-zone Worker. This is the appropriate source-level correction for the observed same-zone fetch failure; **it is not yet deployed** in active version 994.

The production release workflow [cloudflare-worker.yml](https://github.com/GLORIFIER7/GLORIFIER/blob/main/.github/workflows/cloudflare-worker.yml) requires a manual `workflow_dispatch` from `main`, `deploy_production=true`, `CLOUDFLARE_DEPLOY_ENABLED=true`, and the protected production environment. No workflow dispatch or Cloudflare deployment was performed in this checkpoint. Do not bypass that gate.


### NEURAL deployment configuration blocker — 2026-11-09 15:48 UTC

- NEURAL main commit `92d209544c02a3bf9c6f45eeb9d459b4a468426b` passed Python 3.11/3.12 CI and CodeQL; the Cloudflare bundle preparation/validation step also succeeded.
- The Cloudflare Workers Builds production deploy for the same commit failed because the required runtime secret `GLORIFIER_INTERNAL_SERVICE_TOKEN` is not configured. The workflow's post-deploy health/readiness smoke steps were skipped; this commit was not released by that build.
- PR #83's merged authentication hardening requires this internal service credential to be different from the public `GLORIFIER_API_TOKEN`. Do not reuse the public token, commit a secret, or place a secret value in issue comments. An authorized owner must provision a unique value directly in the Cloudflare secret manager, then trigger/retry the approved deployment and verify the deployed version and smoke checks.
- The last direct standalone NEURAL /health and /ready observations (version 33) predate this failed deployment attempt. They remain historical observations and do not prove that the newer main commit is deployed.

### CI and review status

- PR #774 source-level validation, Build and Test, Cloudflare Worker build, NEURAL Cloudflare Worker build, CodeQL, dependency review, npm security, Snyk, DeepScan, and CircleCI Worker validation reported success on the merged PR workflow set.
- The separate NEURAL Service CI run [#42632687338](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42632687338) passed Python 3.11 and 3.12 test jobs; its AI Review Policy job failed because the required formal current-head AI reviews were not present before timeout. Do not treat ordinary comments as formal reviews or weaken the policy.
- Standalone upstream [NEURAL PR #83](https://github.com/GLORIFIER7/GLORIFIER-NEURAL/pull/83) merged at `2026-11-09T15:46:39Z` as main commit `92d209544c02a3bf9c6f45eeb9d459b4a468426b`. Its authentication/provider hardening is on NEURAL main, but the Cloudflare Workers Builds production attempt for that exact commit failed because `GLORIFIER_INTERNAL_SERVICE_TOKEN` is missing; its post-deploy smoke steps were skipped. GitHub reports all 8 PR-head commits unsigned while the active NEURAL ruleset requires signed commits; the merge commit itself is verified. Preserve this as a signature-policy audit item rather than an open-PR review gate.

### Remaining issue #471 gates

1. Obtain explicit owner authorization for the protected production deployment, then deploy the already-merged main source through the guarded workflow.
2. Re-probe GLORIFIER `/api/neural/health` and `/api/neural/ready`; verify their responses match the direct NEURAL endpoints. Do not claim task execution or model inference without a separately authorized benign authenticated test.
3. Audit the required-signatures outcome for merged NEURAL PR #83: all 8 PR-head commits were unsigned, while merge commit `92d209544c02a3bf9c6f45eeb9d459b4a468426b` is verified; retain GitHub ruleset/audit evidence confirming the merge satisfied the active rule.
4. Ethereum, BNB Chain and Solana read-only Alchemy RPC probes were refreshed at `2026-11-09T16:25:54Z`. Remaining: resolve the second same-deployer Ethereum GLORIFIER/GLR contract's canonical identity and obtain independently verified transfer receipts/payment-path evidence for each chain. These read-only probes establish chain/contract/mint metadata only; they do not verify transfers or authorize signing, minting, or funds movement.
5. Keep broad external A2A/MCP conformance and Linux host-agent deployment marked NOT VERIFIED until authorized external-client/host evidence exists.

No signing, minting, transaction, wallet operation, financial action, secret rotation, or database migration was performed.


### NEURAL production release-gate mitigation — 2026-11-10

A Cloudflare Workers Builds configuration update and fresh API read-back at
`2026-11-10T01:29:19Z` confirm:
- The `glorifier-neural` Workers Builds trigger remains attached to branch
  `main`.
- Its production command is now
  `bash ./worker-build.sh --prepare-only`.
- The repository script's `--prepare-only` mode prepares and validates the
  Worker package, then exits before the final `exec npx wrangler "$mode"`;
  it does not upload or promote a Worker version.
- The Preview command remains `npx wrangler preview`.
- The protected GitHub workflow
  `.github/workflows/neural-cloudflare-worker.yml` remains the only configured
  production-promotion path: manual `workflow_dispatch`, `deploy=true`, from
  `main`, through the protected
  `glorifier-neural-cloudflare-production` environment.

The previous Workers Builds production command
`bash ./worker-build.sh deploy` has been replaced with validation-only
preparation. A separate Cloudflare Worker-version metadata read-back at
`2026-11-10T01:42:41Z` confirms that the active GLORIFIER production version
is still version `994`
(`12b2bfdc-ef46-436b-8f54-bab5e246ec5f`), created at
`2026-11-09T01:53:21.489073Z`, and that its deployed binding inventory does
**not** include `GLORIFIER_NEURAL`. It does include the configured origin and
exact-host allowlist. Thus source PR #774 is merged on `main`, but its service
binding correction is not deployed to the active 100%-traffic Worker. The
proxy repair remains pending the protected GLORIFIER release path and post-release
`/api/neural/health` and `/api/neural/ready` verification.

The latest deployment inventory still shows the prior NEURAL
100%-traffic deployment created at `2026-11-09T11:40:45.754352Z`; no new
version upload or production promotion was performed as part of this
mitigation.

The separate deployment blocker remains: NEURAL main commit
`92d209544c02a3bf9c6f45eeb9d459b4a468426b` cannot pass the protected deployment
preflight until an authorized owner provisions a unique
`GLORIFIER_INTERNAL_SERVICE_TOKEN` directly in Cloudflare. It must differ from
`GLORIFIER_API_TOKEN`; no secret value belongs in Git or evidence records.
After the token is provisioned through the approved secret manager, a human
must dispatch the protected workflow and verify the exact deployed version,
standalone health/readiness, and GLORIFIER proxy health/readiness. Do not infer
that this mitigation itself repaired live proxy reachability.

No secrets were read or changed, no Worker version was uploaded or promoted,
and no provider inference, authenticated task, database migration, signing,
minting, transaction, or financial action was performed.


### Fresh production configuration drift — 2026-11-10T08:58:02Z

Read-only Cloudflare API inspection was performed against the active production Worker deployments. The observation changed no settings, secrets, code, deployment, or traffic routing.

- GLORIFIER deployment `3292d6bf-d40c-4682-9b6d-ff5faf41aa1b` continues to route 100% of traffic to version `12b2bfdc-ef46-436b-8f54-bab5e246ec5f`. Its active binding inventory does not contain the `GLORIFIER_NEURAL` service binding, although main commit `72ddd4ac7af4d7fe3156a0f9f42ea5fc4d01c292` declares it in source.
- NEURAL deployment `3d97535a-efc5-45b3-b5a3-be2bb4afda5c` continues to route 100% of traffic to version `cfef05f3-1729-4583-a523-9cf7d43d3860`.
- NEURAL's deployed non-secret variables are `GLORIFIER_ENABLE_INFERENCE=true` and `GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS=true`. Checked-in `services/neural/cloudflare/wrangler.jsonc` on main defaults both to `false`. This is production configuration drift from the zero-budget default-deny posture.
- Secret-name inventory only: NEURAL has `GLORIFIER_API_TOKEN`, `NVIDIA_NIM_API_KEY`, and `OPENAI_API_KEY`; GLORIFIER has `GLORIFIER_SUPABASE_SERVICE_ROLE_KEY`, `OPENSEA_API_KEY`, and `OPENSEA_SCOPED_TOKEN`. The distinct `GLORIFIER_INTERNAL_SERVICE_TOKEN` is absent from both Workers; `GLORIFIER_API_TOKEN` is absent from GLORIFIER. No secret values were read.
- GLORIFIER's configured Neural origin and exact allowed hostname are present, but the active version does not have the service binding required by the merged source route repair.

Cloudflare versioning treats code and configuration changes as version changes; a new version must be explicitly deployed before it serves production traffic. Therefore the safe correction is to restore inference and external egress to `false` in the reviewed Worker configuration, then have the owner provision the shared `GLORIFIER_API_TOKEN` proxy value on both Workers plus separate, unique `GLORIFIER_INTERNAL_SERVICE_TOKEN` values per Worker through an owner-approved version-safe staging path. Do not use Dashboard Deploy or `wrangler secret put` against an active production Worker until the owner verifies the version-promotion behavior and approves the protected release sequence; the current secret preflight creates a bootstrap dependency that requires an owner-approved staging/release design. Do not create a version upload/promotion outside that workflow. After owner-authorized deployment, verify exact version IDs, service-binding presence, standalone NEURAL health/readiness, and GLORIFIER proxy health/readiness. A successful configuration read alone does not verify runtime behavior.
Cloudflare versioning treats code and configuration changes as version changes; a new version must be explicitly deployed before it serves production traffic. Therefore the safe correction is to restore inference and external egress to `false` in the reviewed Worker configuration, have the owner provision distinct required secrets directly in Cloudflare's secret manager, and then use the protected manual deployment workflow. Do not create a version upload/promotion outside that workflow. After owner-authorized deployment, verify exact version IDs, service-binding presence, standalone NEURAL health/readiness, and GLORIFIER proxy health/readiness. A successful configuration read alone does not verify runtime behavior.

This observation does not authorize provider inference, production task submission, signing, minting, transfer, paid RPC, database migration, or financial actions.


## Fresh production configuration inventory — 2026-11-10T23:42:17.818Z

Observation time: 2026-11-10T23:42:17.818Z UTC / 2026-11-11T06:42:17.818+07:00 Asia/Vientiane. This was a read-only Cloudflare API inventory of active deployment IDs, traffic percentages, non-secret Worker settings, binding names, and secret names. Secret values were not read.

### Active production state

- GLORIFIER deployment 3292d6bf-d40c-4682-9b6d-ff5faf41aa1b routes 100% traffic to Worker version 12b2bfdc-ef46-436b-8f54-bab5e246ec5f. The active version has GLORIFIER_NEURAL_ORIGIN and GLORIFIER_NEURAL_ALLOWED_HOSTS, but does not have the GLORIFIER_NEURAL service binding declared on current main c54c35e0353457f29cc966dea8db098978fcde1d.
- NEURAL deployment 3d97535a-efc5-45b3-b5a3-be2bb4afda5c routes 100% traffic to version cfef05f3-1729-4583-a523-9cf7d43d3860.
- NEURAL non-secret settings still contain GLORIFIER_ENABLE_INFERENCE=true, GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS=true, and GLORIFIER_PROVIDER=openai. The active bindings do not contain GLORIFIER_PAID_INFERENCE_AUTHORIZED.
- GLORIFIER's active secret names do not include GLORIFIER_API_TOKEN or GLORIFIER_INTERNAL_SERVICE_TOKEN. NEURAL's secret names include GLORIFIER_API_TOKEN but not GLORIFIER_INTERNAL_SERVICE_TOKEN. No secret values were read.

### Source and validation state

- GLORIFIER main is c54c35e0353457f29cc966dea8db098978fcde1d. Current main check-runs are complete with no failures or pending runs. Six conditional/guarded checks are skipped and are not treated as passes; production deployment was skipped.
- GLORIFIER has no open PRs at this inventory. Paid-inference default-deny and provider-recipe documentation changes are already merged to GLORIFIER main (PRs #796 and #797).
- NEURAL main remains 92adf8c3dee0371b197edde8e1f64f5d2052d3f0. PR #86 contains the mirrored paid-inference authorization guard and runbook updates; Python 3.11 and 3.12 each passed 427 tests on its exact head, but the PR remains draft/blocked: all 15 commits are unsigned while the active ruleset requires signed commits, both AI review-policy checks failed, and there is no formal approval. Do not bypass the signature or review requirements.

### Disposition

The live GLORIFIER-to-NEURAL route remains DEGRADED because the active GLORIFIER version lacks its service binding. The production inference/egress state remains inconsistent with the zero-budget default-deny source policy. The missing internal service credentials and GLORIFIER API token block the protected production release. Before any credential staging, the owner must first set GLORIFIER_ENABLE_INFERENCE=false and GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS=false through the protected release path and verify those false values on the active version. GLORIFIER_PROVIDER=openai is a live external-provider selection and must not be used to route prompts or tasks until the paid-inference guard is deployed and any later inference receives separate owner authorization. These are owner-managed release prerequisites; do not write secrets, edit live settings, upload/promote versions, or route traffic outside the approved deployment process. No provider request, paid inference, task submission, database migration, blockchain write, signing, mint, transfer, or financial operation was performed. This configuration inventory does not constitute an HTTP health probe or proof of model inference.


### Exact deployed-version binding confirmation — 2026-11-10T23:50:49.681Z

Observation time: 2026-11-10T23:50:49.681Z UTC / 2026-11-11T06:50:49.681+07:00 Asia/Vientiane. To eliminate ambiguity between script settings and active versions, the Cloudflare deployment records were matched to the version-specific GET endpoint for each version assigned 100% traffic.

- GLORIFIER deployment 3292d6bf-d40c-4682-9b6d-ff5faf41aa1b assigns 100% traffic to version 12b2bfdc-ef46-436b-8f54-bab5e246ec5f (version number 994). The exact version response's own bindings array does not contain GLORIFIER_NEURAL. It does contain GLORIFIER_NEURAL_ORIGIN and GLORIFIER_NEURAL_ALLOWED_HOSTS. Its secret-type bindings do not include GLORIFIER_API_TOKEN or GLORIFIER_INTERNAL_SERVICE_TOKEN.
- NEURAL deployment 3d97535a-efc5-45b3-b5a3-be2bb4afda5c assigns 100% traffic to version cfef05f3-1729-4583-a523-9cf7d43d3860 (version number 33). The exact version response's own bindings array confirms GLORIFIER_ENABLE_INFERENCE=true, GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS=true, and GLORIFIER_PROVIDER=openai. GLORIFIER_PAID_INFERENCE_AUTHORIZED and GLORIFIER_INTERNAL_SERVICE_TOKEN are absent; GLORIFIER_API_TOKEN, OPENAI_API_KEY, and NVIDIA_NIM_API_KEY appear as secret-type bindings.
- These conclusions are based on the deployed versions' own binding arrays, not on the unversioned script-settings endpoint. Secret values were not read. This is configuration evidence only, not a health check or proof that inference was performed.

### Corrective interpretation

The route remains DEGRADED. Before any credential staging, the protected release sequence must first restore and verify false inference/egress flags. Keep the live openai provider selection from routing task prompts until the paid-inference guard is deployed and separate owner authorization is granted. No live configuration, secret, version, or traffic change was made.

## Superseding CI and production smoke evidence — 2026-11-11

### Linux host-agent and protocol contract CI

- GLORIFIER PR [#809](https://github.com/GLORIFIER7/GLORIFIER/pull/809) merged as main commit `f1a7bcc70755a7bacd56e052bc6412f4e41e20d1`.
- Exact PR-head GLORIFIER CI run [#42960538845](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42960538845) passed. Its build job ran the Linux host-agent contract suite, interoperability protocol-boundary and evidence-policy suites, interoperability registry tests and validator, and polyglot SDK inventory tests and validator.
- The same exact-head validation completed Build and Test, workflow syntax validation, GEAS controls, dependency review, frontend build, Cloudflare Worker validation, npm security, and CodeQL Python and JavaScript/TypeScript jobs successfully.
- These are repository-level offline contract and CI results. They do not prove a real Linux host was enrolled, heartbeated, or used to execute a task, and do not establish external A2A/MCP client conformance.

### Production read-only smoke checkpoint

- Cloudflare production workflow run [#42941575720](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42941575720) completed successfully from GLORIFIER main commit `3a2bb65d4fabc3c1a3171e8303f51246c49506bf`.
- The recorded read-only smoke verified exact source provenance, Worker health, Neon Hyperdrive, exact row counts for all six reporting tables, Worker-to-NEURAL liveness, explicit default-deny NEURAL readiness, and public read models (11 integrations / 11 data records).
- NEURAL readiness remains intentionally unavailable while external data egress is disabled. No task was submitted and no model inference was performed.
- This production evidence is tied to the recorded deployment commit; it does not automatically prove that later main commits have been deployed.

### Remaining acceptance gates

- Obtain owner-authorized, harmless authenticated task-execution evidence before claiming end-to-end host task execution; do not enable paid inference or unrestricted egress as a substitute.
- Complete external A2A and MCP client conformance with exact protocol revisions, authenticated discovery/list/call or task exchange, and bounded staging endpoints.
- Enroll and test an authorized Linux host through heartbeat, fixed read-only diagnostics, task receipt, lease expiry, and revocation. Keep compatibility claims limited to tested distributions and architectures.
- Refresh independent read-only RPC observations for Ethereum, BNB Chain, and Solana. Keep signing, transfers, minting, and contract writes disabled.
- Keep cryptographic identity, sandbox isolation, GPU/Kubernetes/NVIDIA Dynamo, provider billing reconciliation, and independent economic outcomes NOT VERIFIED until their own evidence exists.

No production configuration, secrets, database records, provider settings, wallet, or blockchain state was changed by this documentation update.



## Superseding production configuration and source checkpoint — 2026-11-11 05:24 UTC

This checkpoint supersedes the historical 2026-11-10 statements above that production was still serving GLORIFIER v994 / NEURAL v33, that the GLORIFIER service binding or shared secret binding names were absent, that the active NEURAL inference/egress flags were true, or that NEURAL PR #86 was blocked.

### Exact active production versions

A read-only Cloudflare version/deployment inventory at 2026-11-11 05:24 UTC recorded:

- GLORIFIER Worker `glorifier`: version **1001**, version ID `dedb9c68-908f-4242-ba03-9141424d3d2c`, deployment `0d3cf454-3075-4875-9982-1a7adbb56277`, 100% traffic. Release provenance identifies source commit `3a2bb65d4fabc3c1a3171e8303f51246c49506bf` and workflow run [#42941575720](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42941575720).
- NEURAL Worker `glorifier-neural`: version **36**, version ID `f1a26f39-e46f-4d9d-b982-f66f21f2e115`, deployment `ab78475f-dcf6-46a1-b7a4-e823bd1559ca`, 100% traffic. NEURAL main is `042c50d5d570122eeb12036c7a68865330630da7`; PR [#86](https://github.com/GLORIFIER7/GLORIFIER-NEURAL/pull/86) merged at 2026-11-11 00:07 UTC. Its validate, deploy, and smoke jobs passed in [workflow run #629](https://github.com/GLORIFIER7/GLORIFIER-NEURAL/actions/runs/42938988897).
- Both exact active versions report `GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS=false`, `GLORIFIER_ENABLE_INFERENCE=false`, and `GLORIFIER_PAID_INFERENCE_AUTHORIZED=false`.
- GLORIFIER v1001 has the `GLORIFIER_NEURAL` service binding to `glorifier-neural`. Both versions expose the required secret binding **names** `GLORIFIER_API_TOKEN` and `GLORIFIER_INTERNAL_SERVICE_TOKEN`. No secret values were read. Binding presence does not prove values match or that an authenticated task succeeds.
- Both services report Neon/Hyperdrive bindings. This is configuration evidence, not proof of database parity or arbitrary data-store health.

### Production smoke and incomplete repeat probe

- Guarded production workflow [#42941575720](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42941575720) completed successfully at 2026-11-11 01:50 UTC from GLORIFIER release commit `3a2bb65d4fabc3c1a3171e8303f51246c49506bf`. Its read-only smoke verified Worker health, Neon Hyperdrive, exact counts for the six reporting tables, Worker-to-NEURAL liveness, explicit default-deny NEURAL readiness, and public read models (11 integrations / 11 data records). No task POST or inference was performed.
- A subsequent public-origin GET-only attempt at 05:24 UTC did not return a complete result: most endpoints timed out in the probe client; `/api/neural/ready` returned HTTP 503 but its response body was unavailable. Do not treat this attempt as a successful full smoke or as confirmation of the structured provider-disabled response.

### Source and release reconciliation

- GLORIFIER current main is `c12b62b7d81c885cca2aa63cd579a07fceea02a7`. PR [#802](https://github.com/GLORIFIER7/GLORIFIER/pull/802) merged the stricter exact-literal edge authorization check, so only the literal string `true` enables the gated edge behavior. Main CI on this commit passed the GLORIFIER CI, Cloudflare validation/dry-run, Build and Test, CodeQL JavaScript/TypeScript and Python, frontend, npm security, Android, GEAS, and E2E checks observed in the run inventory.
- The active GLORIFIER v1001 deployment still carries release provenance for earlier commit `3a2bb65d4fabc3c1a3171e8303f51246c49506bf`; it has not been demonstrated to contain the post-release PR #802 exact-literal guard. The main-branch push correctly skipped production deployment. Promotion remains gated by the manual `workflow_dispatch`, `deploy_production=true`, `CLOUDFLARE_DEPLOY_ENABLED=true`, and protected `production` environment in `.github/workflows/cloudflare-worker.yml`.
- PR [#811](https://github.com/GLORIFIER7/GLORIFIER/pull/811) merged at 2026-11-11 05:26 UTC as main commit `c12b62b7d81c885cca2aa63cd579a07fceea02a7`, repairing NVIDIA maintenance workflow validation/publication isolation and its regression contracts. Its successful source checks do not constitute a production deployment.

### Remaining #471 acceptance gates

1. Run the protected GLORIFIER production workflow against the intended current main source after confirming the environment is still default-deny; then read back the exact active version and repeat complete GET-only smoke. Do not enable inference or egress to make readiness return 200.
2. Perform a separately authorized harmless authenticated GLORIFIER-to-NEURAL task test only when the safe-mode policy and owner authorization are explicitly satisfied. Until then task execution and model inference remain NOT VERIFIED.
3. Complete external MCP client handshake/discovery/list/call and the official revision-pinned conformance suite; complete external A2A 1.0.1 authenticated two-agent/task lifecycle tests.
4. Enroll an authorized Linux host and verify heartbeat, fixed read-only task claim/result receipt, lease expiry, and revocation. GitHub-hosted Ubuntu source/container CI does not prove a live host is connected.
5. Refresh independent, timestamped read-only RPC evidence for Ethereum, BNB Chain, and Solana. Keep signing, minting, transfers, and contract writes disabled.
6. Keep cryptographic agent identity, runtime sandbox isolation, GPU/Kubernetes/NVIDIA Dynamo deployment, provider billing reconciliation, and independent economic outcomes NOT VERIFIED until their dedicated evidence is recorded.

No task, provider prompt, inference, paid call, credential value read, production setting mutation, database migration/write, deployment after the identified v1001 release, chain signing, mint, transfer, or financial action was performed during this evidence reconciliation.


## Superseding production release and smoke checkpoint — 2026-11-11 05:59 UTC / 12:59 Asia/Vientiane

This checkpoint supersedes earlier statements in this register that GLORIFIER production was still on v1001, that its release provenance predated current main, or that a complete post-release smoke was still pending.

### Production release and exact-version verification

- Guarded GitHub Actions run [#42969134766](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42969134766), job [#130353490598](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42969134766/job/130353490598), completed successfully. Both `validate-and-build` and `deploy-production` passed.
- The workflow checked out exact GLORIFIER main commit `038fe738e9fdc5fbbb0472343198c19d75cd7643` and deployed it to Cloudflare Worker `glorifier` version **1002**, version ID `3c93b20d-e602-4e9e-b3bb-3c139a311024`, deployment ID `20ca85d6-a1b5-487e-a43e-d7b459611a66`, with **100% traffic**.
- Exact-version Cloudflare API readback confirms `GLORIFIER_RELEASE_COMMIT=038fe738e9fdc5fbbb0472343198c19d75cd7643`, `GLORIFIER_RELEASE_RUN_ID=42969134766`, and the `GLORIFIER_NEURAL` service binding to `glorifier-neural`.
- The exact GLORIFIER v1002 and NEURAL v36 version records both show `GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS=false`, `GLORIFIER_ENABLE_INFERENCE=false`, and `GLORIFIER_PAID_INFERENCE_AUTHORIZED=false`. NEURAL v36 remains at 100% traffic. API/internal-service secret binding names are present; secret values were not read.

### GET-only production smoke results

- `/api/health`: Worker health contract passed.
- `/api/business-model`: Worker-native business-model response contract passed.
- `/api/app-state`: unauthenticated request correctly returned HTTP 401.
- `/api/identity`: HTTP 503 / `not-ready`; canonical organization domain and email identity remain unconfigured.
- `/api/runtime-verification?probeAi=false`: HTTP 200 / `verified-for-probed-dependencies`.
- `/api/reports/summary`: HTTP 200 / `operational-data-observed`, with exact operational-table counts.
- Worker-to-NEURAL process liveness passed. NEURAL readiness remained intentionally unavailable under the default-deny external-egress policy; this is not a reason to enable egress or inference.
- The public read models returned 11 integrations and 11 data records. These are operational read-model counts, not users, revenue, or independent economic outcomes.
- MCP was not probed: its protocol endpoint requires POST and is excluded from this GET-only production smoke. No authenticated task POST, provider prompt, model inference, paid call, database write, or blockchain action was performed.

### Remaining acceptance gates

1. **A2A 1.0.1:** complete official frozen-revision TCK coverage and authenticated external-client / controlled two-agent task lifecycle tests. Local adapters and CI are not external conformance.
2. **MCP 2026-07-28:** run the official revision-pinned conformance suite and an external client handshake, discovery, tools/list, and read-only tools/call against the authorized production or staging endpoint. No MCP POST was performed by run #42969134766.
3. **Linux host agent:** enroll an owner-authorized real Linux host and verify heartbeat, fixed read-only task claim/result receipt, lease expiry, and revocation. GitHub-hosted Ubuntu source/container checks are not live-host evidence.
4. **Blockchain:** refresh independent timestamped read-only RPC probes for Ethereum, BNB Chain, and Solana. Existing latest Alchemy evidence is dated 2026-11-09; no fresh chain query was performed in this checkpoint. Signing, minting, transfers, contract writes, and paid RPC actions remain disabled.
5. **Identity and authentication:** provide and verify the canonical organization domain/email, then separately test a real owner/user authentication session. The production identity route currently reports not-ready.
6. **NEURAL task execution:** keep inference, external egress, and paid authorization false by default. A harmless authenticated task exchange requires an explicitly authorized test plan; no such task was run here.
7. Keep cryptographic agent identity, runtime sandbox isolation, GPU/Kubernetes/NVIDIA Dynamo deployment, provider billing reconciliation, and independently verified economic outcomes as NOT VERIFIED until their dedicated evidence exists.

**Decision:** Issue #471 remains OPEN. Production synchronization to current main and the enumerated GET-only smoke are verified. The external protocol, real-host, fresh-chain, identity, and authenticated execution gates are not complete.


## Fresh independent GLR chain RPC checkpoint — 2026-11-11 06:53:06 UTC / 13:53:06 Asia/Vientiane

A new read-only probe was performed through the existing GLORIFIER Alchemy app. The app's usage summary immediately after these probes reported 1,072 compute units for the current billing period and **USD 0.00** month-to-date. No application, allowlist, billing, or provider configuration was changed.

| Network | Read-only observations | Result |
|---|---|---|
| Ethereum Mainnet | `eth_chainId`, `eth_blockNumber`, `eth_getCode`, and `eth_call` for `name()`, `symbol()`, `decimals()`, and `totalSupply()` | Chain ID `0x1`; block `0x192adf7` (26,390,007); non-empty code; GLORIFIER / GLR; 18 decimals; 1,000,000,000 GLR total supply |
| BNB Smart Chain Mainnet | Same read-only EVM methods against the owner-designated GLR BEP-20 contract | Chain ID `0x38`; block `0x7ec40ae` (132,923,566); non-empty code; GLORIFIER / GLR; 18 decimals; 1,000,000,000 GLR total supply |
| Solana Mainnet Beta | `getGenesisHash`, `getBlockHeight(finalized)`, `getTokenSupply(finalized)`, and `getAccountInfo(jsonParsed, finalized)` | Mainnet genesis hash matched; finalized height 446,046,054; GLORIFIER / GLR Token-2022 mint; 9 decimals; 1,000,000,000 GLR; mint, freeze, metadata-pointer, and metadata-update authorities are null |

### Evidence boundary

- This refresh closes the **fresh read-only network/contract-state observation gap** for the three named networks as of the timestamp above.
- Ethereum and BNB contract observations are against the owner-designated GLR contracts recorded in the capability registry. Ethereum's second same-deployer GLORIFIER/GLR contract canonical-identity question remains unresolved.
- The Solana observations verify the configured mint at finalized context slot 468029566, but do not substitute for an independent provenance review or a transfer verification.
- All three transfer-verifier capabilities remain **PARTIALLY VERIFIED**. No actual transfer, receipt validation, payment-path test, signing, minting, transaction, or state mutation was performed.
- These RPC results do not verify general blockchain interoperability, cross-chain asset equivalence, or any transaction/write capability.

Issue #471 remains OPEN. The external A2A/MCP, live Linux host, authenticated GLORIFIER–NEURAL task, owner identity, cryptographic identity, sandbox, GPU/Kubernetes/NVIDIA Dynamo, provider billing, and independently verifiable economic-outcome gates remain separate and unverified.


## Issue #471 — A2A / NEURAL orchestration source-hardening checkpoint — 2026-11-13

This checkpoint records source and branch-CI changes proposed in GLORIFIER PR [#833](https://github.com/GLORIFIER7/GLORIFIER/pull/833). It is not a production-deployment or external-conformance result.

### Federated A2A v3 lifecycle and evidence boundary

- Adds an explicit `ASSIGNED → RUNNING` handoff acknowledgement for the selected target agent.
- Moves lifecycle state changes through an audited persistence transition helper so in-memory state is not advanced before durable audit/persistence succeeds.
- Rejects caller-supplied booleans as proof of evidence. Promotion to `VERIFIED` requires a server-supplied independent evidence verifier, with a current observation timestamp and exact evidence-reference matching.
- The HTTP verification route is owner-only and fails closed because no authoritative independent verifier is configured. This prevents a task from being marked verified based only on an agent-provided URL or `qualifyingEvidence` flag.
- Rejects duplicate, empty, overlong, or control-character evidence references; protects terminal `VERIFIED`, `SETTLED`, and `FAILED` states; and bounds signed handoff-envelope TTLs to 1–300 integer seconds.
- Branch CI ran the Federated A2A v3 regression suite: five tests passed, including caller-asserted evidence rejection, terminal-state protection, TTL bounds, and assigned-target start transition.

### Official A2A TCK path

- Adds an owner-dispatched, main-only workflow pinned to signature-verified upstream A2A TCK commit `104a7b4ae0d83f65c075e3793e322953a830eaba`.
- The workflow is limited to the Agent Card's declared JSON-RPC binding, validates the public Agent Card, and requires a dedicated exact-host HTTPS staging allowlist plus a staging-only bearer credential.
- GitHub repository permissions are read-only; the workflow is not triggered by push, pull request, or schedule. Reports are retained as an artifact.
- The workflow has **not** been dispatched. The `a2a-tck-staging` GitHub Environment, `GLORIFIER_A2A_TCK_STAGING_HOST` variable, and `GLORIFIER_A2A_TCK_STAGING_BEARER_TOKEN` secret must be configured by an authorized owner. The TCK result, authenticated external client handshake, and controlled two-agent task lifecycle remain **NOT VERIFIED**.

### NEURAL, Linux, MCP, and execution boundaries

- The existing GLORIFIER–NEURAL safe-mode controls remain unchanged: external data egress, inference, and paid-inference authorization stay disabled by default. No production service setting was changed and no task or inference was submitted.
- The existing MCP conformance workflow remains a separate manually dispatched test path; an official external MCP client/server conformance result is not created by this PR.
- Linux source/container CI is not real-host enrollment evidence. No owner-authorized Linux host was enrolled or used for heartbeat, task claim/result, lease expiry, or revocation.
- A2A/MCP external protocol conformance, a live authenticated GLORIFIER–NEURAL task exchange, canonical organization identity, cryptographic agent identity, runtime sandbox isolation, GPU/Kubernetes/NVIDIA Dynamo execution, fresh chain RPC observations, provider billing reconciliation, and independent economic outcomes remain **NOT VERIFIED**.

**Decision:** Issue #471 remains OPEN. The branch hardens the source-level A2A/NEURAL orchestration path and adds a guarded external conformance workflow; it does not certify live interoperability or production execution.


## MCP 2026-07-28 external TCK execution checkpoint — 2026-11-16 12:01 UTC / 19:01 Asia/Vientiane

This checkpoint supersedes the earlier 2026-11-13 statement that the external MCP TCK had not yet been dispatched. The owner-dispatched, read-only workflow was run twice against the public Pages MCP ingress, `https://glorifier.pages.dev/mcp`, using main source commit `eebc2fa17b32fa1cbe05b4bf888b5c7f68eda984`.

| Run | Official MCP 2026-07-28 server requirements | Legacy 2025-11-25 tools-list | Modern stateless smoke |
|---|---|---|---|
| [#43860648984](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/43860648984) | Failed — 64 passed, 97 failed | Passed | Passed |
| [#43862723023](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/43862723023) | Failed — 64 passed, 96 failed | Passed | Failed — HTTP 429 |

### What the runs establish

- Both runs passed exact HTTPS endpoint/hostname validation, pinned official conformance-runner checkout, and runner installation/build.
- The legacy tools-list compatibility scenario passed in both runs.
- The official frozen 2026-07-28 server requirements suite failed in both runs. The run summaries include failures in server-stateless behavior, completion, multimedia and embedded tool content, progress, resources, prompts, DNS-rebinding protection, caching, and input-request capabilities.
- The runner separately identified 13 extension/pending scenarios (12 failing) as **not scored** and explicitly stated that those scenarios do not affect conformance. The suite's overall failing exit status remains; the unscored cases are not being represented as scored failures.
- In run #2, the modern smoke was ordered after the full suite and its final read-only `tools/call` returned HTTP 429. Run #1's smoke passed. This isolated CI-ordering issue is addressed by GLORIFIER PR [#902](https://github.com/GLORIFIER7/GLORIFIER/pull/902): the smoke is moved ahead of the high-volume TCK, while the official suite remains enabled independently and retains its failure signal. PR #902's checks are the acceptance gate for that workflow repair.

### Evidence boundary and decision

The production endpoint was reached by the official runner and passed legacy tools-list, but the official 2026-07-28 server requirements did not pass. The four-tool public GitHub bridge intentionally does not implement the wider resource, prompt, multimedia, sampling/elicitation, and other general-purpose MCP surface tested by the suite. This checkpoint is not a reason to add ungoverned capabilities or weaken the official TCK.

No independent external MCP client handshake, A2A TCK, authenticated two-agent exchange, Linux-host enrollment, provider inference, paid action, Worker deployment, or production setting mutation was performed during these runs. The overall `protocol.a2a-mcp-adapters` capability remains **NOT VERIFIED**.

**Decision:** Issue #471 remains OPEN. The test-order false-negative is being repaired in PR #902; the actual MCP full-server conformance, A2A interoperability, Linux host, identity, NEURAL execution, GPU/provider, and economic evidence gates remain separate and incomplete.


## MCP branch-local conformance and harness-hardening checkpoint — 2026-11-20

This checkpoint records branch-local validation separately from the earlier public-Pages TCK. The local test harness runs the repository's actual read-only MCP route on loopback; it is not a production endpoint test. Each report below is tied to the exact commit checked out by GitHub Actions.

| Workflow run | Tested source SHA | Recorded outcome |
|---|---|---|
| [#44643922029](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/44643922029) | `affe861d6339ad6c6a917b3136ec9d547f91d9a2` | Failed — 102 passed / 63 failed in the archived runner report. |
| [#44645410285](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/44645410285) | `4808431fa31acac0729bf37024a40d80597d5d92` | Failed — 104 passed / 61 failed in the archived runner report. |
| [#44652653951](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/44652653951) | `0b8e4f66c3e6facea1aa45d6f45a98f9d92d028b` | Passed — the `Official MCP TCK against exact PR source` job completed successfully. It included harness contract tests, an actual read-only `github_get_repository` call, the legacy 2025-11-25 `tools-list` scenario, and the advertised 2026-07-28 read-only scenarios (`tools-list`, `tools-call-error`, `dns-rebinding-protection`, and `http-header-validation`). Artifact: [#14591209371](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/44652653951/artifacts/14591209371). |

The 102/63 and 104/61 reports belong to their stated earlier revisions; they are not evidence for later commits. The successful #44652653951 run validates only the listed, advertised subset at SHA `0b8e4f66c3e6facea1aa45d6f45a98f9d92d028b`. The PR branch subsequently advanced to `57ca00496a48764cebf89e3e6d2b5a6da9369cc2`; the later changes are not covered by that earlier run and require their own exact-head CI result.

Correction (2026-12-11, #471): the 2026-07-28 `tools-call-error` result in that subset is not valid evidence. The scenario calls the reference fixture tool `test_error_handling`, which this read-only catalog does not register; it passed only because unknown tool names were answered with an `isError` tool result. Unknown tools now return JSON-RPC `-32602`, so the scenario is excluded from the loopback list until an isolated fixture target exists. Unknown-tool behavior is covered by `src/worker.test.ts`.

Extension/pending scenarios reported by the frozen runner as unscored are kept separate from scored failures and are not included in the failed counts. Unsupported prompts, resources, completions, tasks, multimedia, subscriptions, or progress features are not treated as supported capabilities.

**Decision:** The exact-source CI at SHA `0b8e4f66c3e6facea1aa45d6f45a98f9d92d028b` passed its declared read-only MCP subset. Full MCP 2026-07-28 server conformance and an independent external-client exchange against an authorized staging endpoint remain **NOT VERIFIED**.


## EDDI external workforce assessment — 2026-11-18

| ID | Area | Observed evidence | Gap / required remediation | Acceptance evidence |
|---|---|---|---|---|
| INT-016 | EDDI external agent workforce | Pinned upstream `labsai/EDDI` documentation describes config-driven agent orchestration, A2A, a Streamable HTTP MCP server, persistent memory/RAG, group conversations, structured artifacts, human oversight, a secrets vault and tenant spend controls. GLORIFIER main already has GEAS, Specialist Council, A2A source and a fixed-scope GitHub MCP server. | No GLORIFIER general-purpose external MCP client, authenticated EDDI endpoint, EDDI-specific A2A task exchange, OIDC trust configuration, tool allowlist or spend reconciliation has been verified. EDDI's documented OIDC default is disabled until `quarkus.oidc.tenant-enabled=true`; its MCP surface is broad and includes non-idempotent write operations. | Pin an EDDI release/image digest; verify OIDC and role mapping; run an authorized staging Agent Card and MCP handshake; test a minimal read-only tool allowlist and authenticated A2A task exchange; verify origin/redirect, schema, size, timeout, rate-limit, retry, audit, tenant and spend controls. Keep all external conformance NOT VERIFIED until these tests pass. |

Assessment source: [EDDI adoption boundary](eddi-agent-workforce-adoption.md), pinned to upstream commit `4255562f6aa0f773851ff1689ddbafb1eec6922b`. No endpoint was configured or contacted and no code from EDDI was imported.

### A2A self-service machine identity (source only)

**Disabled by default.** The Express server supplies no affirmative `isEnabled` decision. Machine discovery, registration and token issuance return unavailable, machine identity resolution stays off and the Agent Card defaults to bearer authentication. Database and signing configuration alone cannot enable enrollment. The following describes the adapter tested in isolation.

- Registration at `POST /api/a2a/oauth/register` binds a client to `client_secret_basic` by default or an explicitly requested `client_secret_post`. Only the registered method can be used at `POST /api/a2a/oauth/token`. The registration response gives the secret expiry as Unix seconds, 30 days from issuance. An access token needs at least 10 minutes of secret life remaining.
- Reenrollment requires a reviewed new registration. Clients missing the method or expiry, including legacy rows after migration, cannot obtain or use tokens. No migration extends an old secret. The owner can revoke an old client through `POST /api/a2a/oauth/clients/:clientId/revoke`. Expiry and revocation also stop resolution of issued tokens.
- PostgreSQL serializes admissions across server instances, limits active clients to 10,000 and admits at most 100 registrations in the preceding hour. Revocation releases an active slot without refunding hourly capacity. Admission cleans up clients retired for at least 24 hours and caps retained rows at 12,400. Per-client HTTP limits are additional controls. Before release, review proxy trust and rate-limit identity on the actual network path.
- A 10-minute HS256 `at+jwt` derived from `GLORIFIER_A2A_SIGNING_SECRET` is limited to the requester-scoped `a2a:tasks` scope on `POST /api/a2a/v1`. Human-owner approval remains necessary for task execution. Independent deployed registration, token issuance and authenticated exchange remain **NOT VERIFIED**.


## A2A staging conformance checkpoint — 2026-12-02

Scope: signed source `089c4f8c51f47b6c5b5addaee05926096ddd6d16`, isolated Worker version 11, deployment `14a01cae-0247-46a1-8192-bd6125045cdd`, [dry-run artifact 15570205822](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/46807986514/artifacts/15570205822). Independent [live run 46809728574](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/46809728574) passed 14/14 local probe tests and all ten live check groups (59 requests, 12 reported new receipts, bilateral principal isolation PASS). This demonstrates only the declared bounded staging operations, not production or autonomous general-purpose execution.

Pinned upstream TCK `104a7b4ae0d83f65c075e3793e322953a830eaba`, [run 46810198606](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/46810198606), [report artifact 15571245360](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/46810198606/artifacts/15571245360): **60.3% automated compatibility**. The existing authenticated transport adapter was used; the raw outcome is not reclassified as a pass.

The downloaded report ZIP (SHA-256 `3abfaba519fa36b3d435af925ae781cb80692b09e56b42981f0998ee5a4fbfaa`) contains two different reporting units:

- **Pytest test cases:** 263 total = 51 passed + 11 failed + 199 skipped + 2 xfailed (console output). `junitreport.xml` records 263 tests, 11 failures, 0 errors and 201 skipped entries; the latter includes the two explicitly marked `pytest.xfail` cases (CORE-MULTI-001 and CORE-MULTI-002). The two xfails are separate from the 11 hard pytest failures.
- **TCK requirement IDs:** `compatibility.json` aggregates test cases by requirement, including manual and not-tested requirements.

| Requirement level | PASS | FAIL | SKIPPED | MANUAL | NOT TESTED | Total |
|---|---:|---:|---:|---:|---:|---:|
| MUST | 40 | 8 | 43 | 7 | 17 | 115 |
| SHOULD | 4 | 0 | 6 | 2 | 2 | 14 |
| MAY | 0 | 2 | 2 | 0 | 0 | 4 |
| Total | 44 | 10 | 51 | 9 | 19 | 133 |

The 11 hard pytest failures map to eight distinct MUST requirement IDs: four artifact test cases share DM-ART-001, while the other seven failures map one-to-one. The two MAY xfails map to the two MAY requirement failures; they are included in the ten failed requirement IDs, **not** in the eleven hard pytest failures. Test-case counts must not be added to or compared as if they were requirement-ID counts. The automated compatibility score is reproduced as `44 / (44 + 10 + 19) = 60.3%` rounded to one decimal, including not-tested requirements and excluding skipped/manual requirements. The pytest pass/fail-only ratio (51/62) is a different metric, not the TCK score.

### Fixture reconciliation (upstream changes proposed, not applied)

- [Artifact tests](https://github.com/a2aproject/a2a-tck/blob/104a7b4ae0d83f65c075e3793e322953a830eaba/tests/compatibility/core_operations/test_artifacts.py#L55-L73): all four artifact tests and direct reply test send the same literal text. Their message ID prefixes are not instructions to the agent. Introduce an explicit configurable SUT test profile supplying request parts and expected output for each capability, with unchanged structural assertions and explicit reporting of unconfigured scenarios. Do not infer behavior from fixture IDs or mutate responses. Independent staging already exercises explicit rendering and direct replies.
- [Requirement definitions](https://github.com/a2aproject/a2a-tck/blob/104a7b4ae0d83f65c075e3793e322953a830eaba/tck/requirements/core_operations.py) and [dispatcher](https://github.com/a2aproject/a2a-tck/blob/104a7b4ae0d83f65c075e3793e322953a830eaba/tck/transport/dispatch.py): `tck_id("complete-task")` is session-unique, not requirement-unique. Distinct payloads reuse that key within one transport. Generate a unique ID for each independent requirement sample, keeping intentionally shared IDs only in explicit replay/lifecycle tests. Preserve the transport suffix and run namespace. Four observed hard failures and one MAY xfail are consistent with the collision; do not relax fingerprint comparison or delete durable state.
- CORE-SEND-003 omits `expected_error` despite requiring ContentTypeNotSupportedError. Import `CONTENT_TYPE_NOT_SUPPORTED_ERROR` from `tck.requirements.base` and add `expected_error=CONTENT_TYPE_NOT_SUPPORTED_ERROR` to this requirement. Its existing validator then checks JSON-RPC -32005. Independent live probe verifies that error code.
- CORE-MULTI-002a expects rejection but omits an expected-error binding. For the selected rejected-context fixture, the runner must validate an error rather than requiring success; verify that no replacement context/task was created. Do not require TaskNotFoundError for all agents unless the spec mandates it; the current isolated implementation returns -32001 and independent live tests verify it. CORE-MULTI-002 (accept arbitrary client context) is optional and must not override requester ownership; the current staging contract accepts only existing owned contexts. Keep the MAY failure visible.

### Acceptance gates

Reproduce upstream fixture changes independently, submit them for upstream review, and retain the original pinned TCK report. Any locally adapted fixture run must be explicitly labeled diagnostic, with distinct provenance and no official pass claim. Re-run a reviewed upstream revision before claiming a corrected formal score. Preserve cross-principal isolation, durable replay fingerprints, credential scope, request limits and rejected blocking execution. Manual signature/TLS and untested requirements remain open; MCP, general-purpose execution and Issue #471 are not closed. The companion probe hardening in this proposal validates success/error media types and JSON-RPC error structure, plus repeated runs over the same SQLite store; it does not change deployed server behavior.

## MCP reference-fixture conformance profile — 2026-12-11

Issue #471. The pinned official runner (`modelcontextprotocol/conformance` at `96a6f9478b7f2e125cf0360a213383cf57533893`) calls named sample tools, resources, prompts and a completion target, such as `test_simple_text` and `test://static-text`. The public GLORIFIER catalog is read-only GitHub tooling and does not publish them, so those scenarios could not check real behavior.

`scripts/mcp-conformance-fixtures.mjs` now defines those samples for a test-only loopback profile (`MCP_LOCAL_CONFORMANCE_PROFILE=fixtures`, port 8788). The fixtures run through the real `githubMcpRoute`: header and envelope checks, routing, content mapping, `isError` mapping, SSE progress, resource and prompt reads, and completion. They make no network calls. The deployed Worker never loads this module; `scripts/mcp-conformance-fixtures.test.mjs` asserts that `src/worker.ts` calls the route with its three production arguments only, and that sample names stay unknown without fixtures.

Local evidence on Linux x86_64, Node 22, source branched from `main` at `afb4244b51733ff882518a1ad22508860ac9a2d5`, full 2026-07-28 requirements run:

| Profile | Passed | Failed |
|---|---:|---:|
| Production catalog (port 8787) | 103 | 65 |
| Reference fixtures (port 8788) | 118 | 50 |

The fixture profile passes 15 scenarios that need samples: seven `tools-call-*`, `resources-read-text`, `resources-read-binary`, `resources-templates-read`, four `prompts-get-*` and `completion-complete`. The production result matches the baseline for the same commit.

Not covered, and still failing in both profiles: the `input-required-result-*` scenarios that need sample tools issuing elicitation, sampling or roots requests with request state; the `server-stateless` diagnostic tools (`test_missing_capability`, `test_streaming_elicitation`, `test_logging_tool`); and the unscored tasks extension and pending scenarios. CI now runs the 15 fixture scenarios against the fixture profile only. Fixture results describe route behavior under test samples; they are not evidence about the public catalog. Full MCP conformance remains **NOT VERIFIED**.

## MCP multi-round and stateless fixture checkpoint — 2026-12-12

Issue #471. The reference-fixture profile now also covers the scenarios the 2026-12-11 checkpoint left open.

- **Multi-round tool requests (SEP-2322).** Eight test-only tools and one prompt return `resultType: "input_required"` with elicitation, sampling or roots requests, then complete when the client resends the call with `inputResponses`. Fixtures ask only for capabilities the client declared. Malformed `inputResponses` or `requestState` get JSON-RPC `-32602`.
- **Request state.** `requestState` is an HMAC-SHA256 token bound to the tool, the round and a five-minute expiry, signed with a random key per harness process and compared in constant time. Tampered, expired or cross-tool state is rejected with `-32602`. Replaying an earlier round's state only repeats that round.
- **Stateless diagnostics (SEP-2575).** `test_missing_capability` returns `-32021` with `requiredCapabilities` when sampling is not declared; `test_streaming_elicitation` and `test_logging_tool` behave as the runner expects.
- **Route support.** `githubMcpRoute` gained a fixture-only path for these outcomes. It runs only when a fixture set is passed; the deployed Worker still calls the route with its three production arguments, and production tools are unchanged.

Local evidence on Linux x86_64, Node 22, source branched from `main` at `ba186d93`, pinned runner `96a6f9478b7f2e125cf0360a213383cf57533893`, full 2026-07-28 requirements run against the fixture profile (port 8788): **142 passed, 36 failed**, against 118 / 50 on 2026-12-11. Every scored scenario passes, including all 14 `input-required-result-*` scenarios and `server-stateless` (25 checks passed, 5 subscription checks skipped). The 36 failures are all in unscored scenarios: the tasks extension and two pending scenarios (`json-schema-2020-12`, `http-custom-header-server-validation`). CI now runs `server-stateless` and the 14 `input-required-result-*` scenarios against the fixture profile.

Lifecycle state: **IMPLEMENTED** and **TESTED** offline only. Fixture results describe route behavior under test samples on a loopback harness; they are not evidence about the public catalog, a deployment or an external client. The public catalog still publishes no tool that asks for input, so these scenarios keep failing against production by design. Full MCP conformance remains **NOT VERIFIED**.

## A2A local diagnostic conformance and Agent Card signing — 2026-12-12

Issue #471. Pinned upstream TCK `5e6f37c2d38eb3d7684686243c34d365c83df49b` (current upstream head), run on Linux x86_64 with Node 22 and CPython 3.15 against `scripts/a2a-local-tck-server.mjs`, a loopback copy of the isolated staging ingress and handler with in-memory SQLite. Every result below is **diagnostic**: it is not the formal staging score and not an official TCK revision.

| Run | TCK | Harness profile | Failed / passed (pytest) | Automated score |
|---|---|---|---|---:|
| Reproduction | pinned, unmodified | plain | 10 / 52 | — |
| Known defects only | pinned, unmodified | scenarios | 5 / 57 | 64.4% |
| Proposed upstream fixes | pinned + `scripts/a2a-tck-patches/upstream-fixture-fixes.patch` | scenarios | 0 / 63 | 72.6% (MUST 73.8%) |

The plain-profile run reproduces the authorized staging run [47625758985](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/47625758985) of 2026-12-06 exactly (10 failed, 52 passed), so the harness is a faithful offline stand-in for the staging handler.

- **Scenario profile.** The TCK defines SUT behavior by messageId prefix (`scenarios/core_operations.feature`). The opt-in `scenarios` profile maps the artifact and direct-message prefixes onto GLORIFIER's explicit staging render and reply operations, so GLORIFIER's own code answers them. It exists only in the loopback harness; the staging and production Workers still never infer behavior from identifiers. The `tck-complete-task` prefix is deliberately not mapped: rewriting it would make distinct TCK messages identical and hide replay conflicts.
- **GLORIFIER defect fixed.** With the scenario profile, the file and file-URL artifact tests showed that staging file artifacts could not carry a filename or media type. Raw and file-url render requests now accept an optional validated `filename` and `mediaType`; downloads are still served as `application/octet-stream` attachments. Replay fingerprints of earlier requests are unchanged.
- **Upstream fixture defects (patch prepared, not submitted).** (1) Eight requirement samples reuse `tck_id("complete-task")` with different content; the patch gives each requirement its own ID while keeping the `tck-complete-task` prefix. GLORIFIER's rejection of a reused message ID with different content is correct replay protection and is not relaxed. (2) CORE-MULTI-002a has no error binding although the requirement is a rejection; the patch lets any protocol error satisfy it and requires an accepting agent to echo the client `contextId`. Submitting the patch upstream is a public contribution and needs the owner's decision.
- **CI.** `.github/workflows/a2a-tck-local.yml` runs both diagnostic TCK runs on relevant pull requests with no secrets and no non-loopback target. The pinned run must fail exactly the five known requirements; the patched run must fail none.

Agent Card signing (A2A section 8.4) is **IMPLEMENTED** and **TESTED** (`src/lib/a2a-agent-card-signature.ts`): RFC 8785 canonical JSON without `signatures` and without default-valued repeated fields, ES256 JWS with `alg`, `typ` and `kid` in the protected header, a public JWKS at `/.well-known/agent-card-jwks.json`, and verification that refuses expired, not-yet-valid, revoked, unknown and non-ES256 keys (CARD-SIGN-001 to 004). The production Worker signs the card only when the owner sets the `A2A_AGENT_CARD_SIGNING_JWK` secret; without it the card is served unsigned exactly as before, and a malformed key fails closed with HTTP 503. It is **not DEPLOYED** with a key and **not VERIFIED** by an independent client. The isolated staging Worker is not wired for signing.

Full A2A conformance remains **NOT VERIFIED**. A corrected formal score needs a reviewed upstream TCK revision and an authorized staging rerun.

## Repository-wide audit: what still cannot finish a real workflow — 2026-12-29

Read on signed main `b3bc78417214042c6840cfb61936ee6d9cf31696`, with the application run offline on a private PostgreSQL and every read route opened as the owner. Checked again and corrected on `cc15da47c3746899b88e1faf7dc78ea7ff264e34` on 2026-12-30. Statuses and evidence are in the [verification ledger](./issue-471-verification-ledger.json). Everything here is local evidence unless it says otherwise.

| Gap | Why it cannot finish | Who can close it |
|---|---|---|
| Missions in production | No model route at $0 is authorized for missions, each mission ID is approved in the server's settings, and an independent review needs a second administrator | Owner decision |
| Requests of other agents in production | The owner can now decide on them, but no model is open to what other agents type. Free Gemini serves only the project's own standing jobs, on purpose. An approval says so, runs nothing and leaves the request waiting | Owner decision on a model route at $0 |
| Digital Me finding its own work | Nothing waits on its reviewed list since [#1626](https://github.com/GLORIFIER7/GLORIFIER/pull/1626) applied the last repair by hand. A new entry needs review and merge, then the Founder's admission, grant and publication approval | A reviewed change, then an owner decision |
| Federated A2A v3 | `POST /api/federated-a2a/v3/tasks/:id/verify` always answers 503, because no evidence verifier is connected. Verified and settled can never be reached | Source change after a verifier is chosen |
| Production Worker | Runs `afb4244` from 2026-12-11, 248 commits behind this main | Owner approval of a deploy |
| Tests that no hosted job runs | `scripts/e2e/mission-lifecycle.mjs` and `digital-me/acceptance/lifecycle.acceptance.mjs` | Owner-controlled workflow change |
| Rebuilding the database from this repository | Three roles and the policy `digital_me_dispatcher_scope` are created by no migration, so a new database lacks them | Reviewed baseline migration, read from production |
| Local model route | Works with a stand-in only; no Ollama server is available | A machine of the owner |
| Red runs of the coding-intake workflow | A comment by some review bots starts a run that GitHub ends at start-up. No command of the owner is lost. GitHub's API gives no reason, so the cause is **NOT OBSERVABLE** from here | Owner view of the run page |

Closed with this record:

- **Requests of other agents:** `POST /api/a2a/tasks` and protocol sends answered that approval is needed, but nothing took the owner's answer, so such a task could never run. The owner now approves or refuses it on the Connections screen or with `POST /api/a2a/tasks/:id/decision`. The decision is stored first, once for each task, and an approved task runs once at most.
- **Evidence graph:** it was kept in memory, was empty after every restart and could be read without signing in. It is now read from the provenance ledger, and only the owner or the internal service can read it.
- **Requests cut off by a crash:** when a server process ended while it worked on a request, the request stayed `running` for ever. After an hour without progress it now ends: with an unknown outcome when a provider call was open, otherwise with its last known error. It is never run again, and a late answer cannot change it.
- **Reading a request:** `GET /api/a2a/tasks` and `GET /api/a2a/tasks/:id` answered from the memory of one process, so after a restart they knew no earlier request, and they could show a state that had since changed. Both now read the stored request.
- **Refused mission requests:** when the database failed, the answer was a bare 503 and production logged nothing. The reason now goes to the server log.

Three patch files at the repository root (`471-*.patch`, added by #1549) are not used by any script or document.

## #471 acceptance boundary — 2026-12-12

Digital Me is optional for interoperability. Its source, signer-transition patches,
tests and gated activation are tracked separately under [#1034](https://github.com/GLORIFIER7/GLORIFIER/issues/1034).
Do not require a Digital Me intake, grant, scheduler, signer or mission receipt
to run or accept an independently authorized A2A, MCP or Linux validation.
GEAS, exact signed source, independent approval and release authorization remain
mandatory. An interoperability receipt must come from the relevant authenticated
task or validation lane, not a Digital Me publication receipt.

Baseline inspected: signed `0bf8164484d5998bb0e3e3f93d0c6f0016fc6801`.
A2A staging, MCP validation and Linux validation have independent workflow
entry points. The Worker also hosts an optional Autopilot route with its own
database role checks; those checks are not on its MCP or A2A request path.

| Acceptance lane | Evidence retained | Still required |
|---|---|---|
| A2A JSON-RPC | [Isolated staging v12 bilateral exchange](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/47625787239/job/146006834228): 59 requests, 12 durable receipts, cross-principal isolation passed. [v12 official TCK](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/47625758985): 52 passed, 10 failed. [Exact-main local diagnostics](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/48965643041) are separate. | Independently review an exact signed release, authorize rollout to existing isolated staging, then reconcile the active deployment and run one pinned official suite. Report upstream fixture failures and diagnostic profiles separately. |
| MCP Streamable HTTP | [Exact-main scoped upstream loopback](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/48965642901/job/150604691585), including separate reference fixtures. [Protected staging frozen suite](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/50726891430) failed (91 passed, 72 failed); the [separate staging smoke](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/50744739874) passed without running either official suite. The [staging run of 2026-12-27](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/52128425448) passed the smoke and the legacy tools/list step on their own checks. Its frozen-suite step, the only one judged by the reviewed expected-failures list, passed too (92 passed, 72 failed raw). | Record an independent external-client handshake, discovery, list and read-only call. The current external workflow requires an explicit protected staging target and does not fall back to production. |
| Machine identity, receipts and Linux | A2A bilateral staging evidence and checked-in Agent Card signing, machine auth, Linux host and receipt contracts. | Verify exact deployed card/key provenance and receipt binding with an independent client. Demonstrate authorized Linux enrollment, revocation and lease behavior on a real host; CI is not host enrollment. |
| Cross-agent and cross-provider execution | Open protocol and SDK contracts; model-free fixture evidence is scoped to its tested environment. | Independent clients exercising the exact reviewed release, authorized operations and proof from the receiving side. No paid inference or unapproved live calls. |

Keep [#471](https://github.com/GLORIFIER7/GLORIFIER/issues/471) open until these
runtime gates pass. Do not repeat unchanged runs or substitute offline diagnostics
for independent live acceptance.

## A2A application route under the official suite — 2026-12-28

The earlier A2A scores came from the isolated staging handler, which corrects errors in its own layer. The application's own route (`src/lib/a2a-v1-express.ts` with the durable runtime and PostgreSQL) had never been run against the suite. Pinned TCK `5e6f37c2d38eb3d7684686243c34d365c83df49b`, unmodified, **local loopback only**:

| Target | Source | Passed | Failed |
|---|---|---|---|
| Application route | `1dc7ee15253ef5e22b21f19c9573d1bdf0be5f6a` | 35 | 16 |
| Application route | `a2b35479eb1c703adece896ac83879b4d3596120` | 46 | 6 |
| Application route, client that asks for an immediate task (diagnostic) | `a2b35479eb1c703adece896ac83879b4d3596120` | 52 | 10, the same ones as the staging handler |
| Staging handler | both | 52 | 10 |

- **Fixed.** An unsupported or missing version answers `-32009`, a wrong media type `-32005`, undeclared push operations `-32003`, and undeclared streaming, subscription and extended-card operations `-32004`. Errors from the application route carry the request id and typed details. The application route can sign the Agent Card like the edge Worker does, and both send caching headers that the suite accepts.
- **The six that remain.** All of them send a message and wait for the answer, which is the A2A default. The route refuses waiting sends on purpose, because a task needs the owner's approval first. A2A also allows answering such a send with a task in `TASK_STATE_AUTH_REQUIRED`. That would change the public contract, so it is an owner decision. The owner decided on it on 2026-12-30, see [below](#a2a-senders-that-wait-get-needs-approval--2026-12-30).
- **The staging handler's ten.** Five are suite fixture defects with open upstream fixes (a2a-tck pull requests 268, 203 and 277). Five expect a test agent that reacts to message id prefixes, which the owner decided not to add.
- **Outside clients on loopback.** The official JavaScript SDK 1.0.1 and Python SDK 1.4.1 submitted, replayed, read, listed and canceled tasks. A second principal could not see, cancel or continue them.
- **Machine sign-in.** Registration, token, use, isolation and revocation worked end to end on loopback with the switch turned on only there. In `server.ts` it stays off, as [#1081](https://github.com/GLORIFIER7/GLORIFIER/issues/1081) asks. Status: **IMPLEMENTED BUT NOT VERIFIED** outside loopback.

The author of the change ran these checks, so they are not an independent verification, and nothing was sent to staging or production. Full A2A conformance remains **NOT VERIFIED**.

## A2A senders that wait get "needs approval" — 2026-12-30

The application route no longer refuses a send that waits for the answer, which is the A2A default. It stores the request and answers with the task in `TASK_STATE_AUTH_REQUIRED` (A2A 1.0 sections 3.2.2 and 7.6). The owner approves or refuses it on the Connections screen, and nothing runs before that.

What changes for a client of `/api/a2a/v1`:

- **State.** A request that waits for the owner is `TASK_STATE_AUTH_REQUIRED` in every answer (`SendMessage`, `GetTask`, `ListTasks`), also for clients that set `returnImmediately`. It was `TASK_STATE_SUBMITTED`. The list filter follows: `TASK_STATE_AUTH_REQUIRED` finds these requests and `TASK_STATE_SUBMITTED` finds none.
- **Refusal.** A refused request is `TASK_STATE_CANCELED`. Sending the same message again returns that task, and no message can be added to it. A new message is a new request that waits for its own decision.
- **Still refused.** A repeated message whose task is in progress answers `-32004` to a sender that waits, because the server does not hold the connection until the result. `GetTask` or `returnImmediately` reads the state.

Pinned TCK `5e6f37c2d38eb3d7684686243c34d365c83df49b`, **local loopback only**, application route with PostgreSQL:

| Source | Suite | Passed | Failed |
|---|---|---|---|
| `cc15da47c3746899b88e1faf7dc78ea7ff264e34` | unmodified | 46 | 6 |
| `18a8eb889e1c1bb1caef50ed331b14033bbd9cc7` | unmodified | 52 | 10, the same ones as the staging handler |
| `18a8eb889e1c1bb1caef50ed331b14033bbd9cc7` | with the proposed upstream fixture fixes (diagnostic) | 58 | 5, which expect a test agent |

More tests fail than before because the suite now gets far enough to run ten more tests to their end. The official JavaScript SDK 1.0.1 and Python SDK 1.4.1 submit with their default settings and read the new state.

An approval runs a request only when a model is open to what other agents type, and in production none is. The approval then says so and leaves the request waiting. Nothing here was tested on staging or production, and the author of the change ran the checks. Full A2A conformance remains **NOT VERIFIED**.
