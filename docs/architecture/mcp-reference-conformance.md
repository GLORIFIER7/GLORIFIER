# MCP endpoint implementation and conformance status

**Status:** a fixed-scope, read-only GitHub MCP Worker endpoint implements a modern stateless `2026-07-28` request path plus legacy `2025` compatibility. Two owner-dispatched official server-TCK runs were performed on 2026-11-16 and both failed; the modern read-only smoke passed once and was rate-limited after the second full run. Full MCP conformance and independent external-client interoperability remain **NOT VERIFIED**.  
**Repository:** `GLORIFIER7/GLORIFIER`  
**Reviewed:** 2026-11-05  
**Production route:** `POST /mcp` on the `glorifier` Cloudflare Worker  
**Implementation:** `src/lib/github-mcp.ts`, mounted in `src/worker.ts`  
**Worker tests:** `src/worker.test.ts`; command: `npm run test:cloudflare-worker`  
**Target protocol revision:** `2026-07-28` (modern stateless subset; full conformance is not claimed); **legacy compatibility:** `2025-11-25`, `2025-06-18`, and `2025-03-26`.

## Implemented endpoint: fixed-scope GitHub MCP

The Worker contains a stateless, POST-only JSON-RPC endpoint for a narrowly scoped, read-only GitHub MCP server. The route is mounted before the static-asset fallback; it is not a static SPA response.

The endpoint exposes exactly four tools, all pinned to the public `GLORIFIER7/GLORIFIER` repository:

| Tool | Capability |
|---|---|
| `github_get_repository` | Read repository metadata |
| `github_list_open_pull_requests` | List pull requests with a bounded state and page-size input |
| `github_list_workflow_runs` | Read recent Actions workflow runs with a bounded page size |
| `github_read_file` | Read a bounded text file from a validated repository-relative path and Git ref |

The server does not expose GitHub write, merge, deployment, secret, or credential operations. Upstream requests use HTTPS `api.github.com` only, with the owner and repository fixed in code. The endpoint uses anonymous public API access by default. It also supports an optional `GITHUB_MCP_READ_TOKEN` Cloudflare Worker secret for authenticated read-only GitHub API requests; the token is never sent to MCP clients or included in responses.

### Transport and request controls

- Route: `POST /mcp`; non-POST methods return `405` with `Allow: POST`.
- Request content type: `application/json`; other media types return `415`.
- Request body is bounded at 65,536 bytes and must decode as valid UTF-8.
- Upstream GitHub responses are bounded at 1,000,000 bytes; requests use an eight-second timeout and manual redirect handling.
- A supplied `Origin` must match the request origin. Requests without an `Origin` header are accepted.
- Tool calls pass through the Cloudflare `MCP_RATE_LIMITER` binding. The checked-in Wrangler configuration specifies 10 calls per 60 seconds. A rate-limiter service error fails closed with `503`.
- Legacy JSON-RPC methods include `initialize`, `ping`, `tools/list`, and `tools/call`, and since 2026-12-28 also the resource, prompt and completion methods listed [below](#same-catalog-for-the-2025-revisions--2026-12-28). Modern methods include `server/discover`, `tools/list`, `tools/call`, and the same bounded resource, prompt and completion methods. Modern unknown methods return HTTP `404` with JSON-RPC `-32601`; version/header failures return HTTP `400` with protocol-specific errors. Notifications, and JSON-RPC responses that a client posts, return `202` without a body.
- JSON-RPC batches are accepted only for `2025-03-26` (also the default when `MCP-Protocol-Version` is absent), because that revision requires servers to receive them. A batch holds at most 10 messages, each tool call consumes its own quota, `initialize` is refused inside a batch, and replies come back as one JSON array. Every other revision still rejects arrays with `400`.
- The endpoint returns JSON by default. A tool call with a progress token and an accepted `text/event-stream` response may open a request-scoped SSE stream. It does not implement a server-sent-events GET stream or session state; GET is intentionally rejected.

### Protocol-version qualification

The main-branch endpoint includes the modern, stateless `2026-07-28` request path introduced by merged PR [#629](https://github.com/GLORIFIER7/GLORIFIER/pull/629). This PR (#661) hardens it against requirements missed by the initial local tests:
- `server/discover` returns supported protocol versions, the implemented tools capability, server identity metadata, public cache scope, and a one-hour TTL.
- Every modern request requires `io.modelcontextprotocol/protocolVersion` and an object-valued `io.modelcontextprotocol/clientCapabilities` in `_meta`, plus a matching `MCP-Protocol-Version` HTTP header.
- Modern requests require the `Mcp-Method` header to match the JSON-RPC method; `tools/call`, `resources/read`, and `prompts/get` also require matching `Mcp-Name` values. Base64 sentinel names are decoded before comparison.
- Modern method results include `resultType: complete` and `io.modelcontextprotocol/serverInfo` metadata.
- Unsupported versions return HTTP `400` with `-32022` and the supported versions for that protocol era; protocol/header mismatches return HTTP `400` with `-32020`; missing required client capabilities return HTTP `400` with `-32602`.
- Legacy `initialize`, `ping`, `tools/list`, and `tools/call` remain available for the 2025 protocol versions. The modern stateless path does not require the legacy initialize handshake.

The modern endpoint remains intentionally limited to the fixed four read-only GitHub tools for the public `GLORIFIER7/GLORIFIER` repository and the bounded public resource, prompt and completion catalog described below. Modern tool calls propagate the originating request's disconnect signal to their upstream GitHub fetch, both for ordinary JSON results and request-scoped progress SSE; cancellation before dispatch prevents a new upstream request. This does not refund quota already reserved, abort another request, change legacy 2025 execution semantics, or implement session state or subscriptions/listen. Actual Cloudflare disconnect propagation remains subject to live verification. Local source tests and CI do not replace independent external MCP client/server tests or the official conformance suite. Do not mark the broader MCP capability VERIFIED from local fixtures or CI alone.

## Relationship to the broader A2A/MCP capability

The repository capability `protocol.a2a-mcp-adapters` covers general standards-backed A2A and MCP adapters, not only this repository-specific GitHub bridge. It therefore remains **NOT VERIFIED**.

The fixed-scope GitHub MCP route and new A2A discovery surface do not establish:

- a general-purpose MCP adapter for arbitrary configured providers or repositories;
- general-purpose MCP resources or prompts beyond the bounded public catalog;
- a live, authenticated A2A 1.0.1 message/task backend; `/api/a2a/v1` remains an authenticated proxy to the owner-configured backend;
- external-client interoperability with Claude, ChatGPT, or another MCP client;
- authenticated private-repository access.

## Evidence currently available

### Local test coverage in the repository

`src/worker.test.ts` exercises the Worker-mounted `/mcp` route, including:

- initialization with `2025-03-26`, initialization notification, and tool discovery;
- the exact four-tool read-only surface and read-only/destructive annotations;
- mocked repository metadata reads and tool-call behavior;
- unsupported methods and GET rejection;
- content-type, malformed JSON, invalid content-length, invalid UTF-8, and oversized request handling;
- bounded upstream response handling and invalid upstream payloads;
- rejection of an untrusted `Origin`;
- rate-limit denial and rate-limiter failure behavior.

The tests use controlled upstream responses. They do **not** prove that an external MCP client can reach the public production route or that a live GitHub operation succeeds from every client/network.

### GitHub and Cloudflare deployment evidence

- PR [#595](https://github.com/GLORIFIER7/GLORIFIER/pull/595), which introduced the route, was merged on 2026-11-01. Its PR-head commit was [`b09a38510936e628aba1a8de44fcb6c67985bf12`](https://github.com/GLORIFIER7/GLORIFIER/commit/b09a38510936e628aba1a8de44fcb6c67985bf12); merge commit: [`7181aa094610b05457deb5c9608beef5403754f7`](https://github.com/GLORIFIER7/GLORIFIER/commit/7181aa094610b05457deb5c9608beef5403754f7).
- Immutable PR-head GitHub Actions evidence: [Cloudflare Worker validation/build, run 1726](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41309745932), [Build and Test, run 947](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41309745855), [repository CI, run 4213](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41309745872), [CodeQL, run 3457](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41309745885), [npm security, run 4187](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41309746002), and [Linux interoperability validation, run 865](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/41309745853). These are PR-head checks, not universal provider or platform certification.
- Combined external statuses on that PR head: Snyk, DeepScan, and CircleCI passed. DeepSource Docker, Secrets, Shell, and SQL passed; **DeepSource JavaScript failed** and is not represented as a passing result.
- Cloudflare production deployment record: [deployment `3491c215-6105-464d-a94b-9019f14b648d`](https://api.cloudflare.com/client/v4/accounts/8d18ea5dc25319e78fc2124cafff56b0/workers/scripts/glorifier/deployments/3491c215-6105-464d-a94b-9019f14b648d), created at `2026-11-01T13:21:14.927806Z`. It assigns 100% of traffic to version [`4b77f5d8-d82b-4204-abba-f3923d728204`](https://api.cloudflare.com/client/v4/accounts/8d18ea5dc25319e78fc2124cafff56b0/workers/scripts/glorifier/versions/4b77f5d8-d82b-4204-abba-f3923d728204) (version number 871).
- The deployed Worker settings expose a `MCP_RATE_LIMITER` binding. Binding metadata was inspected; secret values were not read.
- The Workers.dev subdomain is enabled. Cloudflare returned no custom Worker domains for this service.

A deployment record proves that Cloudflare has a deployment assigned 100% of traffic. It does not prove that a public HTTP request, a particular MCP client, or an upstream GitHub operation succeeds.

## Broader protocol conformance target: MCP 2026-07-28

The selected normative target is revision `2026-07-28`. In that revision, `server/discover` reports modern supported protocol versions, its supported capabilities, and server identity; every modern request carries protocol version and client capabilities; and Streamable HTTP requires request-routing headers. The fixed-scope GitHub MCP route implements only a subset of this surface.

The target reference is pinned. Merged PR #629 added modern discovery and the initial version contract; PR #661 adds mandatory client-capability and routing-header validation plus correct HTTP error statuses. Resource/prompt operations, SSE, subscriptions, and full transport/client conformance remain NOT VERIFIED until independent external client/server tests pass.

**Immutable normative source:** [MCP 2026-07-28 server/discover](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/b488c16623e5202a3961e551886044577ae0f096/docs/specification/2026-07-28/server/discover.mdx). Upstream commit: `b488c16623e5202a3961e551886044577ae0f096`; document Git blob SHA-1: `f6fc1acf974819d99338d2be25ad953fcb9e57a6`.

**Pinned reference-server snapshot:** [`modelcontextprotocol/servers` at commit `cabf72d388c0b9a82d4ac77aee1843c215a23e8b`](https://github.com/modelcontextprotocol/servers/tree/cabf72d388c0b9a82d4ac77aee1843c215a23e8b/) (2026-10-28). The examples are reference material only; they are not runtime dependencies.

## Remaining verification gates

| Gate | Current status | Evidence needed |
|---|---|---|
| Fixed GitHub MCP route and read-only tool contract | **VERIFIED LOCALLY** | Existing Worker route tests and exact source |
| GitHub-side read-only scope | **VERIFIED BY CODE REVIEW** | Fixed repository/API origin and no write tool definitions |
| Cloudflare production deployment metadata | **VERIFIED** | Deployment/version record and 100% traffic assignment |
| Public `/mcp` live HTTP response | **NOT OBSERVABLE** | External GET/POST probe from a network able to resolve and reach the Workers.dev host |
| Claude/ChatGPT/other external MCP client connection | **NOT VERIFIED** | Real client handshake, discovery, tool-list, and tool-call evidence per client |
| Full conformance for MCP `2026-07-28` | **NOT VERIFIED** | Official conformance-suite report plus independent external-client discovery, list, and call; complete all required transport behavior for claimed features |
| Full conformance for the handler's later advertised version strings | **NOT VERIFIED** | Revision-specific tests; an initialization response alone is insufficient |
| A2A 1.0.1 interoperability | **NOT VERIFIED** | Standard Agent Card, message/task binding, authorization, and controlled two-agent test |
| Authenticated access to private repositories | **NOT IMPLEMENTED** | Separate reviewed authorization design; do not infer private-repository access from this public read-only server |
| Neural, AI-provider, and A2A runtime readiness | **OUT OF SCOPE / NOT VERIFIED HERE** | Separate configured origins, credentials, and live integration probes |

## Optional GitHub API egress credential

The Worker can use `GITHUB_MCP_READ_TOKEN` as an optional server-side secret when anonymous GitHub API requests from the Worker egress are rejected. This setting is **not configured by this source change** and remains disabled when the secret is absent. The credential is sent only to the fixed HTTPS `api.github.com` origin for the four existing public-repository read tools; it is not forwarded to callers, returned in tool output, or used for write operations.

When configured, use a fine-grained GitHub token restricted to the single `GLORIFIER7/GLORIFIER` repository and grant only:
- Metadata: read-only
- Contents: read-only
- Pull requests: read-only
- Actions: read-only

Do not use a classic broad-scope token or a token with write permissions. Store it only as the Cloudflare Worker secret named `GITHUB_MCP_READ_TOKEN`; never commit the value or place it in frontend configuration. Rotate it through the owner's normal credential process. A configured token must still be validated by a live production read-only tool call; adding the secret binding is not itself proof that the 403 is resolved.
## Security and change policy

Treat repository content and GitHub API responses as untrusted data. Keep the repository allowlist, HTTPS origin restriction, request/response limits, timeout, origin validation, rate limiting, and read-only tool surface in place. Do not add filesystem access, arbitrary URL fetches, Git mutations, private-repository access, credential handling, or write tools to this endpoint without a separately reviewed security design and explicit owner approval.

Do not mark the overall GLORIFIER system fully verified based on this endpoint's unit tests or deployment metadata. Record each boundary separately and retain **NOT OBSERVABLE** where a live probe could not be completed.


## Implementation update — 2026-11-05

Merged PR [#629](https://github.com/GLORIFIER7/GLORIFIER/pull/629) added the initial modern path. PR [#661](https://github.com/GLORIFIER7/GLORIFIER/pull/661) adds source-level conformance corrections for:
- MCP 2026-07-28 stateless discovery at `POST /mcp` using `server/discover`.
- Required per-request protocol-version and client-capability metadata, matching HTTP `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` header/body validation.
- Modern `tools/list` and `tools/call` result envelopes with `resultType: complete` and server identity metadata.
- HTTP `400` with `-32022` for unsupported versions, HTTP `400` with `-32020` for header mismatches, HTTP `400` with `-32602` for missing required client capabilities, and HTTP `404` with `-32601` for unknown modern methods.
- Backward compatibility for the existing 2025 initialize/tool-call flow.
- The standard A2A Agent Card at `GET /.well-known/agent-card.json`, served natively by the Worker with GET/HEAD-only semantics.
- The A2A HTTP binding, Worker proxy, and Express backend parser/route guard accept the A2A 1.0.1 preferred `application/a2a+json` content type and retain `application/json` compatibility. The Worker forwards the validated content type unchanged; the backend parser is configured for both media types and its HTTP integration test exercises `application/a2a+json`.

The GitHub MCP tools remain limited to four read-only operations on one public repository, with origin validation, request-size and response-size bounds, timeout, and per-IP tool-call rate limit. PR #661's evidence remains branch CI until merged; no production rollout is implied. The Agent Card does not declare a JWT token format because that exact token format has not been independently established.

The A2A JSON-RPC `/api/a2a/v1` endpoint still uses the existing Bearer-authenticated proxy to the configured backend. No external A2A client/server integration, authenticated production A2A task exchange, modern MCP external-client handshake, or full MCP target-revision conformance result is claimed. The overall `protocol.a2a-mcp-adapters` capability therefore remains **NOT VERIFIED**.


## Production release checkpoint — 2026-11-11

The guarded production workflow [#42969134766](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/42969134766) deployed GLORIFIER main commit `038fe738e9fdc5fbbb0472343198c19d75cd7643` as Cloudflare Worker v1002 at 100% traffic. The deployment's GET-only smoke verified Worker health, the business-model endpoint, unauthenticated app-state denial, runtime verification, reports summary, Worker-to-NEURAL liveness, and public read models. NEURAL readiness remained intentionally unavailable with external egress disabled.

**This deployment does not establish MCP protocol conformance.** The workflow explicitly did not probe `POST /mcp`, because protocol transport requires POST and the production smoke is GET-only. No external MCP client handshake, discovery, `tools/list`, or `tools/call` was performed. The capability `protocol.a2a-mcp-adapters` remains **NOT VERIFIED** until the official MCP 2026-07-28 frozen-revision conformance suite and an independent external-client test pass against an authorized endpoint. A2A 1.0.1 external TCK and controlled two-agent tests remain separately required.

## Staging-only external workflow — #471

The current workflow is manual and main-only. It needs the `mcp-conformance-staging`
GitHub environment with independently approved reviewers, no bypass, and its exact
`GLORIFIER_MCP_STAGING_HOST` variable. Do not set this variable globally. Once an
authorized isolated deployment and its served revision have been verified, the
staging target must be provided explicitly as
`https://glorifier-mcp-staging.glorifier.workers.dev/mcp`. This is a source-level pin,
not evidence that the host has been deployed or authorized. A missing configuration,
an unapproved host, or any production alias is not a fallback. The official runner
is launched with a same-origin, no-redirect fetch policy. Production-specific
capability, MRTR and header probes are intentionally not part of this lane.

### Isolated MCP staging Worker

`wrangler.mcp-staging.jsonc` defines the pinned `glorifier-mcp-staging` Worker. Its
entry, `src/staging/mcp-staging-worker.mjs`, serves only the same stateless,
read-only `/mcp` route as production (`src/lib/github-mcp.ts`) and returns 404 for
every other path. It has no assets, database, Hyperdrive, service bindings, cron
triggers, inference, observability or production secrets. Its one binding is its
own `MCP_RATE_LIMITER` namespace (`2026121601`), separate from production and
previews; tool calls fail closed with JSON-RPC `-32003` without it. It reads the
public repository anonymously; `GITHUB_MCP_READ_TOKEN` is optional and not
provisioned by this config. Don't rely on anonymous GitHub API reads from this
Worker's egress: on 2026-12-27 GitHub answered the smoke's read with 403 in two
runs, and the first read after the owner set the secret passed (see
[Optional GitHub API egress credential](#optional-github-api-egress-credential)
and [the passing run](#first-staging-run-in-which-all-three-steps-passed--2026-12-27)).
The conformance smoke passes only when a live `github_get_repository` call
against the deployed staging Worker succeeds.

`src/staging/mcp-staging-worker.test.mjs` (run in CI) checks route parity with
production, the 404 surface, the fail-closed rate limiter and that the config
name matches the source pin. `.github/workflows/mcp-staging-preflight.yml` builds
a dry-run bundle with SHA256 provenance and never deploys. PR artifacts are
labeled `PR_MERGE_DRY_RUN` and identify the synthetic merge revision; do not
use them as release evidence. For an exact main candidate, dispatch on canonical
`main` and compare the artifact's `MAIN_DRY_RUN` classification and
`source-commit.txt` with the independently reviewed, signed SHA. Neither
classification proves a deployed version, billing headroom, or conformance.

Deployment is an owner action and is not performed by any workflow. On the
Cloudflare Workers Free plan a `workers.dev` Worker has no charge within the
free request allowance. Before proceeding, verify the actual account plan and
remaining no-cost capacity for deployment, health checks and the bounded
conformance run. If either cannot be verified, stop without deploying. After a
signed commit lands on main, the owner deploys that exact commit with
`wrangler deploy --config wrangler.mcp-staging.jsonc`, records the deployed
version and source SHA, and only then sets `GLORIFIER_MCP_STAGING_HOST` on the
`mcp-conformance-staging` environment and dispatches the external workflow.

The following production ingress sections record prior configuration and evidence.
They are not instructions to run the staging workflow against production.

## Opt-in external MCP verification automation — 2026-11-11

The repository includes `.github/workflows/external-mcp-conformance.yml`, a **manual-only** GitHub Actions workflow. Its `workflow_dispatch` input defaults to `false`; the external checks run only when an authorized operator explicitly dispatches the workflow with `run_external_mcp_checks=true`.

The workflow defaults to GLORIFIER's existing public Pages ingress, so repository Actions variables are optional. To make the configuration explicit, set these non-secret repository Actions variables:

- `GLORIFIER_MCP_CONFORMANCE_URL`: `https://glorifier.pages.dev/mcp`.
- `GLORIFIER_MCP_CONFORMANCE_ALLOWED_HOSTS`: `glorifier.pages.dev`.

Do **not** use `https://glorifier.glorifier.workers.dev/mcp` for the public conformance target. That direct Worker hostname is protected by a Cloudflare Access policy restricted to GLORIFIER account members. The Pages hostname has a separate public-access policy and forwards `/mcp` through the private `GLORIFIER_WORKER` service binding. The public Pages Function route manifest includes `/mcp`, and the proxy preserves the incoming MCP request when it forwards to the Worker. The direct Worker Access policy remains enabled; this repair does not weaken it.

The target validator rejects non-HTTPS URLs, URL credentials, non-default ports, paths other than exactly `/mcp`, query strings, fragments, IP literals, reserved/local hostnames, and hosts absent from the explicit allowlist. It does not add or change Worker routes, secrets, bindings, egress policy, or deployment settings.

### Revision-pinned conformance checks

1. The workflow checks out the official `modelcontextprotocol/conformance` runner at immutable commit `96a6f9478b7f2e125cf0360a213383cf57533893`. That pinned snapshot contains the frozen requirement set for MCP revision `2026-07-28`.
2. It first runs a separate scoped `2026-07-28` stateless smoke: `server/discover`, two `tools/list` calls to check deterministic order, and one `tools/call` for the fixed read-only `github_get_repository` tool. This smoke is four bounded POST requests, with a 15-second per-request timeout, redirects disabled, and no caller-supplied arbitrary tool name. It runs before the high-volume suite so earlier TCK calls cannot consume its per-IP tool-call budget.
3. It separately runs the official legacy `tools-list` server scenario at `2025-11-25`, exercising the supported initialize/list compatibility path.
4. It then runs the official **server-side required scenarios** for the frozen `2026-07-28` revision using `server --requirements 2026-07-28`. This is the scored server requirement set for that specification revision, not merely a single tools-list smoke. The runner executes server scenarios sequentially, records scenario/check outcomes, and returns a failing exit code when any scored requirement fails. It is configured to run independently when target validation and runner build succeed, even if the earlier smoke fails.
5. Conformance reports and smoke evidence are retained as workflow artifacts for 14 days.

The complete official server requirement set intentionally tests protocol surfaces beyond the current four-tool GitHub bridge, including resources, prompts, content variants, and streaming-related requirements. Those failures are findings, not reasons to widen the endpoint's scope or weaken the test. The TCK server leg does not test independent MCP clients. **Full MCP 2026-07-28 conformance and independent external-client interoperability remain NOT VERIFIED** until the scored server requirements pass and separate independent-client tests have their own evidence. The workflow still does not run A2A tests, provider inference, paid operations, or write operations.

The PR and push CI paths run only the local validator/smoke regression tests; they do not contact an external endpoint. No production POST, inference, paid provider request, secret use, deployment, or configuration mutation is triggered by normal CI.


## Public MCP ingress correction — 2026-11-13

The public conformance entry point is **`https://glorifier.pages.dev/mcp`**, with exact allowed hostname **`glorifier.pages.dev`**. This corrects the previous target assumption that the protected `workers.dev` hostname was externally reachable.

Cloudflare account configuration observed on 2026-11-13:
- Pages project `glorifier` has the production `GLORIFIER_WORKER` service binding to Worker `glorifier`.
- The Pages public frontend Access application has a `bypass` policy for everyone.
- The direct Worker Access application has an `allow` policy restricted to Cloudflare account members.
- The latest production Pages deployment observed at `2026-11-13T16:25:18Z` completed successfully for main commit `33291355bfbd6ed32cca176ab4d7773c84de4d56`.
- The Pages route manifest includes `/mcp`; the Pages Function forwards this exact path to the Worker service binding without rewriting the request.

The external conformance workflow now falls back to the canonical Pages URL and hostname when repository variables are absent. The target validator explicitly rejects the account-protected direct Worker hostname even when it is accidentally added to the allowlist. The regression suite now checks this rejection and verifies that a public Pages `POST /mcp` request preserves its MCP method, body, origin, and protocol headers through the service-binding proxy.

**Verification boundary at the 2026-11-13 checkpoint:** Cloudflare control-plane configuration and the latest Pages deployment were inspected. At that time, a live external `POST /mcp` request and the official MCP TCK had not yet been run from this environment. Therefore public transport success and MCP conformance remain **NOT VERIFIED** until the workflow is dispatched and its reports are inspected. The configured public target fixes the known Access-host mismatch; it does not upgrade the protocol capability status by itself.


## Live MCP TCK execution checkpoint — 2026-11-16

The optional external workflow was dispatched twice against the owner-configured public Pages ingress, `https://glorifier.pages.dev/mcp`, on main commit `eebc2fa17b32fa1cbe05b4bf888b5c7f68eda984`.

| Run | Official 2026-07-28 TCK | Legacy 2025-11-25 tools-list | Modern stateless smoke |
|---|---|---|---|
| [#43860648984](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/43860648984) | Failed; 64 passed, 97 failed | Passed | Passed |
| [#43862723023](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/43862723023) | Failed; 64 passed, 96 failed | Passed | Failed with HTTP 429 |

In both runs, HTTPS target validation, the immutable official runner checkout, and runner installation/build succeeded. The runner separately reported 13 extension/pending scenarios (12 failing) as **not scored** and explicitly stated that those scenarios do not affect conformance. The scored server requirements still failed across multiple areas, including server-stateless behavior, completion, multimedia/embedded tool content, progress, resources, prompts, DNS-rebinding protection, caching, and input-request capabilities. These are real conformance failures; the limited four-tool bridge must not be represented as a fully general-purpose MCP server.

The HTTP 429 occurred only in the second run's modern smoke, which was scheduled after the high-volume official suite. The evidence and regression test added in GLORIFIER PR [#902](https://github.com/GLORIFIER7/GLORIFIER/pull/902) reorder the workflow so the bounded smoke runs first, while the official TCK remains enabled independently and its failure is not softened. This workflow adjustment does not fix the underlying unsupported server capabilities.

**Current evidence boundary:** the public endpoint was reached by the official runner and passed the legacy tools-list scenario, but the official 2026-07-28 server requirements did not pass. No separate independent MCP client handshake or external A2A test was performed. The broad `protocol.a2a-mcp-adapters` capability remains **NOT VERIFIED**.

## Loopback SDK interoperability check on 2026-11-21

At 01:29 UTC, the official TypeScript client `@modelcontextprotocol/sdk@1.32.2` connected over Streamable HTTP to the PR #941 route on Linux loopback. It negotiated `2025-11-25`, received the GLORIFIER server identity, listed four tools, and called `github_get_repository` with omitted arguments. A local GitHub response fixture supplied the repository metadata. A second call with an undeclared argument returned a tool error. The route regression in [scripts/mcp-read-tool-offline.test.mjs](../../scripts/mcp-read-tool-offline.test.mjs) covers argument rejection before quota or upstream I/O.

This observation covers local client/server compatibility for the negotiated revision. Deployed client interoperability and full MCP conformance remain open under [issue #471](https://github.com/GLORIFIER7/GLORIFIER/issues/471).

## Protected staging MCP evidence — 2026-12-21

This checkpoint supersedes the historical target guidance above for new runs. The external workflow now requires the explicit protected staging endpoint; it does not fall back to production. Workflow commit SHAs below identify the runner, not the deployed Worker source.

| Evidence | Workflow commit | Result |
|---|---|---|
| [Frozen suite #50726891430](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/50726891430/job/156531674694), [artifact #17407190623](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/50726891430/artifacts/17407190623) | `2d1cbd1c2f15e0d08e26033f762c5fe03a9748ed` | Legacy tools/list passed 3/3; modern frozen suite failed, 91 passed, 72 failed. The independent smoke step returned GitHub API HTTP 403 on `github_get_repository`. |
| [Diagnostic smoke #50744739874](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/50744739874/job/156587861352), [artifact #17413198300](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/50744739874/artifacts/17413198300) | `5fa4f4814708591471b9bdfe37df1e47b7210481` | Authenticated staging `github_get_repository` succeeded with the temporary credential. Both official suites skipped. |

The official runner (pinned at `96a6f9478b7f2e125cf0360a213383cf57533893`) separately reported 13 scenarios (12 failing) as not scored. Those are scenario counts, not individual check counts; do not subtract them from the reported failures or reclassify them as passes.

In the [prior staging artifact #17405232930](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/50723053950/artifacts/17405232930), the named sample-tool lookup failed because `json_schema_2020_12_tool` was not advertised by the four-tool GitHub catalog. That check does not by itself show an invalid schema on any advertised tool. Other sample-dependent failures, for example simple-text tools and reference prompts, likewise did not exercise the corresponding product capability. Keep them in the recorded results. Use the existing loopback profiles for product-catalog and reference-fixture diagnosis and do not add sample tools to the deployed catalog to change the tally. Remaining scored requirements need separate disposition; the smoke only closes the observed repository-read blocker under the temporary staging configuration.

### Artifact `#17407190623` (`run #50726891430`) inspection

**Deployment provenance:** the workflow SHA above identifies the runner. No independently verified staging Worker source SHA is available for this archived run; this artifact cannot be attributed to a specific deployed source revision.

- **`server-server-stateless` (21 passed, 4 failed, 5 skipped):** all four failures carry `details.untestable: true`. Three records contain `-32602 Unknown public tool name`; the HTTP case records status 400 but does not establish the intended capability-error path. These limitations do not establish a pass, skip, or confirmed server defect. Preserve the raw tallies:
  - `sep-2575-server-rejects-undeclared-capability` (requires `test_missing_capability`)
  - `sep-2575-missing-capability-http-400` (requires `test_missing_capability`)
  - `sep-2575-http-server-no-independent-requests-on-stream` (requires `test_streaming_elicitation`)
  - `sep-2575-server-no-log-without-loglevel` (requires `test_logging_tool`)
- **`server-http-header-validation` (not scored for `2026-07-28`):** all 13 recorded responses returned HTTP `301 Moved Permanently` from Cloudflare (including the 3 checks recorded as `SUCCESS`). In the pinned runner (`modelcontextprotocol/conformance@96a6f9478b7f2e125cf0360a213383cf57533893`), `src/scenarios/server/http-standard-headers.ts` uses Node's raw `http.request` ignoring `url.protocol` and bypassing `globalThis.fetch` (and therefore bypassing `scripts/mcp-staging-fetch-guard.mjs`). Treat those 13 results as an upstream runner transport defect, not as either a GLORIFIER pass or a server header-validation defect.
- **`server-http-custom-header-server-validation` (not scored for `2026-07-28`):** all 5 failures carry `details.untestable: true` because no advertised tool declares `x-mcp-header` annotations.
- **`server-dns-rebinding-protection`:** both failures state that the runner requires a `localhost`, `127.0.0.1`, or `[::1]` target URL.

**Status:** official MCP 2026-07-28 server conformance failed; full legacy and independent client acceptance are not established. Preserve the historical verification ledger and its observation time.

### Staging expected-failures list — 2026-12-27

The owner decided on 2026-12-23 (#471) to record the checks that the deployed four-tool catalog can't exercise as expected failures, rather than add sample tools to staging. [`scripts/mcp-conformance-staging-expected-failures.yml`](../../scripts/mcp-conformance-staging-expected-failures.yml) holds them, one `<scenario>:<check-id>` entry each, and the 2026-07-28 requirements step of `external-mcp-conformance.yml` passes it to the pinned runner with `--expected-failures`.

- **33 entries.** 31 are the scored failures of run 50726891430. The other two are warnings from unknown sample tools: with a list, the pinned runner counts a warning as a failure.
- **Ids checked against recorded results.** The four `server-stateless` ids come from the artifact inspection above. All 31 failing ids also match the results that the same runner recorded against the same catalog on 2026-12-11 (source `afb4244`), kept in [`scripts/fixtures/mcp-product-catalog-checks-2026-12-11.json`](../../scripts/fixtures/mcp-product-catalog-checks-2026-12-11.json).
- **One warning was a product gap and is not listed.** `resources/read` for a missing resource didn't name the URI in `error.data.uri`, which the 2026-07-28 revision shows. The route now does.
- **Checked on every pull request.** The loopback job in `interoperability-linux.yml` runs the whole frozen pack against the production catalog and judges it by this list, without the two localhost-only entries, which pass on loopback.

This is a disposition, not a pass. The runner still prints the raw tally and the artifact keeps every check. A failure or warning outside the list fails the run, and so does a listed check that starts passing. The staging Worker must run a commit with the `error.data.uri` change. The first run that reached the Worker with this list is [recorded below](#first-staging-run-that-the-list-passed--2026-12-27).

### Runs that Cloudflare Access refused — 2026-12-27

[Run 52109754701](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/52109754701) and [run 52111325919](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/52111325919), both on `9b439ec`, say nothing about MCP conformance. Every answer that their logs show is Cloudflare Access's own HTTP 401 page, from the first smoke request on, so neither run reached the staging Worker. Their tally of 45 passed and 106 failed, and the 33 "expected" failures in it, are judgments of that page. Do not compare them with run 50726891430.

- **The deploy is not the cause.** The staging Worker was changed at 12:36:39 UTC, before both runs. The two source files in its source map are identical to `9b439ec`.
- **The sign-in is.** The service token in the two environment secrets still let the runs of 2026-12-21 through. PR #1477 planned a short-lived one, so expiry is the likely reason. The Access settings and the secrets were not readable for this check, so the reason is **NOT VERIFIED**.
- **The next run names it.** `scripts/mcp-staging-fetch-guard.mjs` now asks for the Worker's own answer to a bare GET (405 with `Allow: POST`) before the smoke and before each official suite. Any other answer stops that step before a check runs, and the error names the status and what to check.

Before the next run, the owner renews or replaces the service token in Cloudflare, or repairs the application's Service Auth policy, and updates the two secrets if the token changed. The repository read in the smoke also passed on 2026-12-21 with a temporary credential. If that has ended or did not survive the redeploy, the smoke fails with a named GitHub API status, and that one is not about Access.

### First staging run that the list passed — 2026-12-27

[Run 52119588231](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/52119588231), workflow commit `ea33c1b`, job from 14:05:57 to 14:06:18 UTC, artifact `17980785148`. Cloudflare Access accepted the service token, and all three steps got the Worker's own answer first. **The run as a whole failed**, on one step out of three.

| Step | Result |
|---|---|
| Modern stateless smoke | **FAILED.** `github_get_repository` returned `GitHub API HTTP 403`. |
| Official legacy tools-list scenario, `2025-11-25` | Passed, 3 of 3 |
| Official 2026-07-28 frozen server requirements, judged by the list | Passed. Raw tally 92 passed and 72 failed. All 33 listed entries came back as listed, no scored check outside the list failed, and no listed check started passing. `sep-2164-resource-not-found` is now 4 of 4. |

- **What it shows.** Every scored check passes on the deployed staging Worker except the 33 listed ones. 31 of them are among the 72 raw failures and two are warnings. The other 41 raw failures are in 12 scenarios that the runner doesn't score for this revision, as on 2026-12-21. That is the disposition above, not full conformance.
- **What refused the smoke.** GitHub refused the staging Worker's own read of the public repository. The same step got the same 403 in run 50726891430 and passed in run 50744739874 with a temporary credential. [GitHub allows 60 unauthenticated requests an hour for one originating address](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) and answers 403 or 429 above that. A missing `GITHUB_MCP_READ_TOKEN` is therefore the likely reason. The Worker's secrets were not readable for this check, so the reason is **NOT VERIFIED**.
- **What it needs.** The owner sets that secret on `glorifier-mcp-staging` as described under [Optional GitHub API egress credential](#optional-github-api-egress-credential). The smoke now names it when GitHub answers 401, 403 or 429. The first run in which all three steps pass is [recorded below](#first-staging-run-in-which-all-three-steps-passed--2026-12-27).

### First staging run in which all three steps passed — 2026-12-27

| Evidence | Workflow commit | Result |
|---|---|---|
| [Staging run #52128425448](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/52128425448/job/161189333547), artifact `17983208304` | `db895fc4bf560c0c503df9f8ed3b56cf356afcbd` | Smoke passed, with a live `github_get_repository` read. Legacy tools/list passed 3/3. Frozen 2026-07-28 suite: 92 passed, 72 failed raw, and it passed when judged by the list, which applies to this step only. |

- **The job** ran from 15:17:56 to 15:18:22 UTC, after an independent approval of the environment. The 33 listed entries, 31 scored failures and 2 warnings, are the same ones as in run 52119588231. No scored check outside the list failed, and no listed check started passing.
- **What changed.** Run [52122932188](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/52122932188) on `ea33c1b` still got the 403 at 14:56 UTC. The owner then deployed `GITHUB_MCP_READ_TOKEN`, Cloudflare shows a new version of the Worker at 15:13:06 UTC, and the next read passed. The secret itself was not read or shown.
- **Deployed source.** The version before that one matched `9b439ec`, and the route's source files are unchanged from there to `db895fc`. The version of 15:13:06 UTC was not compared again.
- **What it doesn't show.** This is still not full conformance: the raw tally keeps 72 failures, and no independent external client has connected. When the token ends, the smoke fails again and names the secret.

## Same catalog for the 2025 revisions — 2026-12-28

Clients that negotiate `2025-03-26`, `2025-06-18` or `2025-11-25` now get the public, read-only resources, prompts and completions that `2026-07-28` clients already had: `resources/list`, `resources/templates/list`, `resources/read`, `prompts/list`, `prompts/get` and `completion/complete`. `initialize` declares those capabilities. An unknown resource answers `-32002` on the 2025 revisions and `-32602` on `2026-07-28`, as each revision asks. Completion requests count against the same per-client quota.

Official runner at `96a6f9478b7f2e125cf0360a213383cf57533893`, **local loopback only**, source `a2b35479eb1c703adece896ac83879b4d3596120` compared with `1dc7ee15253ef5e22b21f19c9573d1bdf0be5f6a`:

| Frozen requirements | Catalog | Before | After |
|---|---|---|---|
| `2025-11-25` | Product | 35 passed, 26 failed | 37 passed, 24 failed |
| `2025-11-25` | With the suite's samples | 42 passed, 19 failed | 52 passed, 9 failed |
| `2026-07-28` | Product | 104 passed, 65 failed | unchanged; passes when judged by the expected list |
| `2026-07-28` | With the suite's samples | 143 passed, 36 failed | unchanged; every scored scenario passes |

- **What still fails on `2025-11-25` with the samples.** Log levels, resource subscriptions, sampling and elicitation: eight scored checks that need a session. This route keeps none and declares none of them. The ninth, `json-schema-2020-12`, is not scored.
- **The 33 expected staging failures.** Each entry was checked again. The 31 sample entries pass on the same route code when the suite's samples are present, and the two DNS entries pass on loopback, the only place where the runner supports them. None of them is a defect of the route.
- **What it doesn't show.** Nothing was sent to staging or production, and the author of the change ran the suites. Full MCP conformance stays **NOT VERIFIED**.
