# GEAS upstream ecosystem discovery and selective integration

**Baseline observed:** 2026-11-21. **Pin expansion observed:** 2026-12-27. **Scope:** An extensible source registry and a **read-only** repository discovery tool. **Status:** Proposed implementation in a review branch; NOT VERIFIED in GLORIFIER production.

## Outcome and limitations

The committed registry currently identifies **24 GitHub organizations** with **42 curated review-only candidates**. The 2026-11-21 baseline had 17 organizations spanning OpenAI, NVIDIA, Google/Gemini, Microsoft/GitHub Copilot, Meta Llama/Meta Research, Anthropic, Hugging Face, MCP, A2A, LangChain, vLLM and Ollama, with 35 candidates.

The first incremental expansion adds the other four review-only sources for
portable telemetry, supply-chain provenance, schema contracts, and embedded
persistence: OpenTelemetry, SPDX, JSON Schema, and SQLite. The four observations
record exact revisions, root license paths and SHA-256 hashes, archive status,
and commit timestamps. They do not certify maintenance, dependency safety,
file-specific reuse rights or runtime compatibility. No source was imported or
executed. SQLite remains a reference within the existing #1468 lane.

The subsequent T3 Code review pins its source and observed MIT root license.
See [T3 Code assimilation](t3code-capability-adoption.md) for the native
Digital Me instance-routing proposal and the explicitly deferred runtime gates.

The 2026-12-26 review adds [Blood v0.0.23](#blood-scoped-cancellation-and-model-checks)
from Anomaly. The read-only discovery list now includes the public organization
`anomalyco`. Only `anomalyco/blood` was added in that review.

The 2026-12-27 review pins `Valen-Team/open-skydive` as a review-only
computer-interaction reference. See [GCEF offline steering](gcef-offline-steering.md#open-skydive-rehearsal) for the bounded native-architecture adaptation and unverified live gates.

This is **not** an inventory of every public repository on the internet. Public repositories can be created, deleted, moved, archived, made private, or restricted at any time. GitHub is not the entire internet, and official organizations are not automatically exhaustive of a vendor's projects. No attempt was made to scrape private or restricted content, download model weights, mirror source, or bypass rate limits.

**Core design:** discover → normalize provenance → evaluate applicability → verify licenses/dependencies → test a scoped adaptation → GEAS authorization → human-approved pull request. Discovery alone never grants permission to import or execute.

## Command-line interface

Requires Node.js 24.12.0 or later, consistent with GLORIFIER's root `package.json`. The script uses no additional npm packages.

```bash
# Offline: list exactly the configured upstream sources and curated review candidates
node scripts/geas-upstream-discovery.mjs --list

# Online, read only: fetch every available public page for one approved GitHub org
node scripts/geas-upstream-discovery.mjs --org openai > /tmp/geas-openai-inventory.json

# Online, read only: fetch every page for all configured orgs (not the default)
node scripts/geas-upstream-discovery.mjs --all > /tmp/geas-upstream-inventory.json

# Offline: compare the committed registry with a previous trusted snapshot
node scripts/geas-upstream-discovery.mjs --pin-delta < /tmp/geas-prior-registry.json

# Focused offline tests
node --test scripts/geas-upstream-discovery.test.mjs
```

GitHub public REST access may be rate-limited. An optional `GITHUB_TOKEN` can increase applicable rate limits but does **not** authorize source import, GitHub writes, model inference, subscriptions or bypasses. The tool targets only `api.github.com`, validates the repository owner and canonical URL, pages conservatively, and **fails without producing a purportedly complete output** if GitHub returns an error or the 100-page/100-items-per-page cap is hit for any configured organization. The `--all` operation stops on the first incomplete organization instead of silently certifying a partial catalog. Outputs are JSON to stdout; no automatic commit, install, merge, execution, or deployment.

**Privacy/security:** GitHub responses are untrusted; repository descriptions and URLs must never be executed as instructions, shell commands, package names, or workflow steps. Do not commit access tokens, private records, downloaded sources, or private API responses.

The pin delta makes no network requests. It flags additions, removals, pin
or license-digest changes, and archive transitions. Legacy entries unpinned on
both sides are counted separately, never reported as unchanged revisions.
The previous registry should come from a reviewed Git revision. Input is
bounded, case-insensitive duplicate repositories are rejected, and the
output cannot grant approval. Use this in the existing Architecture Watch
handoff to avoid reprocessing identical evidence; no new scheduler is needed.

## Candidate refinement and GLORIFIER destinations

| Upstream group and priority | Refined GLORIFIER use | Strict boundary |
| --- | --- | --- |
| OpenAI Codex, Agents SDK, Symphony: P1 | Agentic repairs, mission worktrees, durable progress checks, Council role delegation | Existing Autopilot/AI CEO own mission state; don't duplicate control planes or pretend ChatGPT Plus grants API spend |
| NVIDIA NeMo Agent Toolkit and Guardrails: P1; TensorRT-LLM and NemoClaw: P2 | GEAS verifiable work-per-cost, agent evaluation, policy/sandbox architecture | No GPU provisioning, third-party daemon, or billed inference without explicit authorization |
| Google Gemini CLI, Google ADK: P1; cookbook: P2 | Specialist Council and NEURAL adapters, deterministic provider regression tests | Keep model-specific credentials/quota separate; no implied Google Cloud entitlement |
| Microsoft Semantic Kernel, GitHub Copilot examples/spec-kit/MCP: P1 | Multi-agent handoffs, issue-to-PR review, GitHub tool authorization | Microsoft's `autogen` and `vscode-copilot-chat` upstream repositories were observed **archived**; use as historical references, not preferred live production dependencies |
| Meta Llama models and recipes: P1/P2 | Model provenance, policy registry and provider-neutral evaluation | Llama model licenses and use policies are separate from many code licenses; **no weights imported** |
| MCP TypeScript SDK/servers, A2A spec/SDKs: P1/P2 | Existing MCP and A2A conformance and least-privilege tools | Conformance requires external tests and identity/security evidence, not just copied sample code |
| Hugging Face, vLLM, Ollama and LangGraph: P1/P2 | Optional local inference, workflow patterns, model/runtime performance | Local inference still needs hardware/resources; never assert zero financial or compute cost from repository availability |
| Blood P1 | Scope cancellation to one operation and check scheduling against a finite model | No Blood imports, compiler, runtime, native migration or automatic execution |
| T3 Code: P1 | Environment- and workspace-scoped coding-agent routing, receipt settlement, adapter capability boundaries | No T3 runtime, remote service, copied interface, credential sharing, or automatic provider installation |
| Anthropic Claude Code/SDK/action: P1/P2 | Existing pinned Claude workflow and specialist review | Continue the separate Anthropic assessment in draft [PR #955](https://github.com/GLORIFIER7/GLORIFIER/pull/955); don't overwrite or duplicate that PR |

Priorities are **engineering triage judgments**, not benchmark scores or endorsements. All records remain REVIEW_ONLY. Existing GLORIFIER components, such as `src/lib/ai/registry.ts`, `src/lib/autopilot-orchestrator.ts`, `services/neural/`, and GEAS policy tests should be assessed before introducing any overlapping framework.

## Representative first-party license spot-checks (2026-11-21)

- [OpenAI Codex](https://github.com/openai/codex/blob/main/LICENSE): Apache-2.0 license file observed.
- [OpenAI Python Agents SDK](https://github.com/openai/openai-agents-python/blob/main/LICENSE): MIT license file observed.
- [Google Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/main/LICENSE): Apache-2.0 license file observed.
- [Google ADK Python](https://github.com/google/adk-python/blob/main/LICENSE): Apache-2.0 license file observed.
- [Microsoft Semantic Kernel](https://github.com/microsoft/semantic-kernel/blob/main/LICENSE): MIT license file observed.
- [NVIDIA TensorRT-LLM](https://github.com/NVIDIA/TensorRT-LLM/blob/main/LICENSE): Apache-2.0 main license with additional third-party notices/files.
- [GitHub awesome-copilot](https://github.com/github/awesome-copilot/blob/main/LICENSE): MIT license file observed.
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/LICENSE): license-transition terms require **per-contribution** review.
- [A2A specification](https://github.com/a2aproject/A2A/blob/main/LICENSE): Apache-2.0 license file observed.
- [Meta Llama model catalog](https://github.com/meta-llama/llama-models): review model-specific notices, access conditions, and use policies before any weights/model redistribution.

These spot checks are **not** blanket clearance of the 17 organizations, the remaining candidates, copied documentation, linked datasets, or transitive dependencies. Source licenses do not grant API access or compute.

## Non-negotiable GEAS adoption gates

1. Record exact source repository, immutable commit/package digest, maintainer authenticity, relevant file and dataset/model licenses, and notices.
2. Compare candidates against existing GLORIFIER features; reject duplication, abandoned/archived production dependencies, unmeasured costs, and excessive privilege.
3. For behavior changes, first reproduce missing functionality with a failing test, then run focused tests, build/typecheck, security scans and relevant end-to-end conformance.
4. Keep model output and downloaded repository content untrusted. Explicitly deny network egress, shell execution, credential access and repository writes unless authorized.
5. Enforce budget = zero for paid model calls by default. No automatic provider connection, third-party plugin activation, GPU purchase, production deployment, high-impact action or automatic merge.
6. Each adoptable capability gets a separate, reviewable PR with measured outcomes and CI proof. Report local CI, external integration, production and economic verification as separate evidence states.

## Next implementation experiments (not performed in this PR)

- A2A/MCP negative authorization and conformance regression harnesses.
- GEAS benchmark using verified-task success rate, latency, token spend and retry cost under the same test corpus.
- Provider adapters or GitHub coding agents only after proven gap, approved credentials and no-cost operation.
- Optional future sources: additional **verified** GitHub organizations, upstream GitLab/GitForge metadata, official model registries and public standards—each requires its own adapter and legal/security review. Never infer that an arbitrary internet repository is authoritative.

## Codex harness checkpoint (2026-12-20)

Upstream: [OpenAI Codex at a48588f0e9468c1d84fd1f66a01c6b0a6c44476b](https://github.com/openai/codex/tree/a48588f0e9468c1d84fd1f66a01c6b0a6c44476b). GitHub did not verify that head's signature. Review pin only, not an approved install. Root [Apache-2.0 license](https://github.com/openai/codex/blob/a48588f0e9468c1d84fd1f66a01c6b0a6c44476b/LICENSE) and [NOTICE](https://github.com/openai/codex/blob/a48588f0e9468c1d84fd1f66a01c6b0a6c44476b/NOTICE), including the Ratatui attribution, remain upstream. No source was copied. Direct reuse would require exact per-component and transitive license, notice, dependency and security review. OpenAI's [platform overview](https://developers.openai.com/blog/codex-as-a-platform) is a live reference, not an immutable source pin.

| Reviewed surface | Decision / native destination |
| --- | --- |
| `codex-rs/core` | Reference only: runtime auth, session context, native sandbox and MCP dependencies. GEAS and the governed tool gate remain authoritative. Do not make platform-specific sandbox claims from manifest inspection. |
| `protocol` and `app-server-protocol` | Refer to the separate typed event and transport contracts. Normalize session, turn and tool evidence at the existing harness boundary; retain COORD/1, A2A and MCP semantics. |
| `app-server` and `app-server-client` | Separate transport delivery, execution result and session reconciliation. Model interruption as a request, not evidence that work stopped; pair future streaming with bounded buffers and terminal outcomes. |
| `exec`, TypeScript and Python SDKs | Potential optional adapters after dependency and permission review. Treat provider thread identifiers as opaque metadata, not GEAS grants. No daemon or SDK dependency added. |

First native slice, drafted against signed main commit `91aa01afb22bf66838a00fe403202ca334577112` and reconciled onto signed main `f030b6759b6766a56ad07ac8122e7ad4d2975f5d`: the existing agent harness accepts a provider-neutral AbortSignal; it fences pre-aborted turns and rechecks after approval persistence before entering the runner. The runner receives that signal to opt into cooperative interruption. A late abort does not hide completed work, and abort acknowledgement is not proof of rollback. There is no automatic retry, process kill, or change to approval checks. Existing tool authorization, state persistence and reconciliation continue to apply.

This contract has offline evidence only. Fixture tests cover stdio frame and output limits, consumer backpressure refusal, malformed or unattributed output, interrupt acknowledgement, cooperative harness cancellation, and recovery in a new OS process (`src/lib/ai/codex-stdio-adapter.test.ts`, `src/lib/ai/agent-harness.test.ts`, `src/lib/a2a-runtime.postgres.integration.test.ts`). They use synthetic peers and disposable databases. Live provider execution, sandbox containment, provider-side cancellation, multi-agent handoff and production recovery remain NOT VERIFIED. Continue the existing GEAS/Autopilot and Claude Code assimilation lanes; do not introduce another ledger or orchestration service.

## Blood scoped cancellation and model checks

The review pins [Blood v0.0.23](https://github.com/anomalyco/blood/tree/f3fc22cb0beab5bef698feaf274a7d472deb61af)
and the digest of its root MIT license in the source registry. This registry change
records a review-only reference, not implementation or runtime evidence. The scoped
cancellation and graph adaptations are separate signed draft proposals, both subject
to exact-head CI and independent review. Rust remains the default for new core
infrastructure. No upstream implementation or toolchain is needed.

### Governed tool calls

Blood's [service declarations](https://github.com/anomalyco/blood/blob/f3fc22cb0beab5bef698feaf274a7d472deb61af/docs/guide/effects.md)
and [scoped tasks](https://github.com/anomalyco/blood/blob/f3fc22cb0beab5bef698feaf274a7d472deb61af/docs/guide/concurrency.md)
inform the proposed boundary in [the separate cancellation candidate (#1546)](https://github.com/GLORIFIER7/GLORIFIER/pull/1546)
(`src/lib/ai/agent-harness-tool-gate.ts`). The following contract describes that
candidate, not the registry-only revision. It separates authority reads from writes
to the replay ledger and quota store.
Store adapters and hooks can accept an optional second argument, an operation-specific
`AbortSignal`. Handlers continue to receive their signal through the existing context.
A timeout or parent cancellation signals the child and allows up to 50 ms of additional
event-loop time for cleanup. A late result cannot change the receipt or launch a retry.

| Interruption point | Receipt behavior |
| --- | --- |
| Before the store operation starts, or during an authority read | No uncertain store write is recorded |
| After claim or quota dispatch without a definitive boolean reply | Require reconciliation even if the handler never started |
| Explicit refusal from the ledger or quota store | Deny as duplicate or exhausted, with no ambiguity for that write |
| During a handler attempt | Require reconciliation, including for an idempotent tool |
| During a post-hook after a successful handler | Preserve completion and withhold the result |

Adapters must honor the signal and return a promise covering their work. A blocked
event loop, detached work or a remote commit can outlive the deadline. Check the
authoritative ledger before deciding how to resolve an uncertain operation. The gate
does not refund quota, replay a call, grant authority or isolate processes. Its tests
use local stores. Live Digital Me wiring needs separate review and evidence.

### Autopilot dispatch

Blood's [model conformance tests](https://github.com/anomalyco/blood/blob/f3fc22cb0beab5bef698feaf274a7d472deb61af/pkg/verify/conform.blood)
inspire an independent four-task model in [the separate graph candidate (#1547)](https://github.com/GLORIFIER7/GLORIFIER/pull/1547)
(`src/lib/autopilot-graph.test.ts`). These test results belong to that candidate,
not the registry-only revision. Two reads feed a join, alongside an independent task. The model varies both remaining effects
and concurrency limits of one and two. It explores 7,449 distinct state and setting
pairs, checking release of prerequisites, capacity, exclusive writes and progress
when idle or read capacity remains and the next ready task is read-only. A ready
mutation intentionally waits for active readers to drain. A failure includes the sequence of transitions. These bounds cover the
pure wave selector only. They give no assurance about database leases or physical
task termination.

The graph candidate's normalizer rejects an explicit `dependsOn: null`. Omitting all dependency
lists retains legacy sequential order. An explicit empty array still declares a root.

### Offline verification

Run each relevant suite from the repository root on its corresponding candidate
revision with Node 24.12 or later; the registry-only change runs the discovery suite.
A passing discovery suite establishes no cancellation or graph implementation.

```sh
node --test src/lib/ai/agent-harness-tool-gate.test.ts
node --test src/lib/autopilot-graph.test.ts
node --test scripts/geas-upstream-discovery.test.mjs
```

Review each change against its exact head with the existing repository checks.
Reverting any one proposal requires no data migration or credential changes.
