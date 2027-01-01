# GEAS upstream ecosystem discovery and selective integration

**Baseline observed:** 2026-11-21. **Pin expansion observed:** 2026-12-31. **Scope:** An extensible source registry and a **read-only** repository discovery tool. **Status:** Proposed implementation in a review branch; NOT VERIFIED in GLORIFIER production.

## Outcome and limitations

The committed registry currently identifies **27 GitHub organizations** and **two repository-only owners** with **49 curated review-only candidates**. The 2026-11-21 baseline had 17 organizations spanning OpenAI, NVIDIA, Google/Gemini, Microsoft/GitHub Copilot, Meta Llama/Meta Research, Anthropic, Hugging Face, MCP, A2A, LangChain, vLLM and Ollama, with 35 candidates.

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

## Refresh and study review

The historical #1665 catalog covers 14,490 distinct repositories in 28
reported scopes. The 11,164 metadata candidates include 10,804 current
OSI-approved SPDX identifiers, 111 deprecated identifiers and 249 others.
The other 3,326 records have unresolved licenses. No record was admitted.
Keep the historical evidence intact. The registry now treats both
`sqlite/sqlite` and `KiidxAtlas/dial` as individual repository pins.
The SQLite owner is a user account. Never enumerate it as an organization
or expand the scope to its other repositories.

Use a private evidence directory and keep the last trusted digest separately
for each owner. Each authorized invocation of `refresh` reads one page.
Start a new scan with a dash. Supply the returned `headSha256` on the next
invocation. Stop when `scopeExhausted` is true. After a failure, retain the
last good digest and resume only when the service permits another request.

```bash
node scripts/geas-upstream-checkpoint.mjs refresh "$PRIVATE_EVIDENCE_DIR" - IBM
node scripts/geas-upstream-checkpoint.mjs refresh "$PRIVATE_EVIDENCE_DIR" "$HEAD_SHA256" IBM
node scripts/geas-upstream-checkpoint.mjs diff "$PRIVATE_EVIDENCE_DIR" "$PRIOR_SHA256" "$HEAD_SHA256"
node digital-me/src/knowledge-upstream-review.mjs "$PRIVATE_EVIDENCE_DIR" "$HEAD_SHA256" "$PRIOR_SHA256" < licenses.json
```

Omit the last argument of the review command on first review. Use the
pinned SPDX list bytes. Comparisons require two exhausted scans under the
same registry digest and numeric owner ID. A missing repository is marked
`not_observed`. It cannot trigger deletion. Renames and conflicting IDs
require reconciliation. Rebuild the snapshot after a registry change.

For a pinned pattern, the trusted host supplies the authenticated,
read-authorized memory namespace, retained digest, original observation
time, and exact source, license and SPDX bytes to `planUpstreamStudy` in
`src/lib/memory/upstream-study.ts`. It rebuilds the note from the pin
and uses the existing memory v2 PostgreSQL import planner. The note is
internal and unverified. Retain the plan and bundle digests for review.
Any later use of the existing import transaction needs separate rights
and attribution review, GEAS approval for that exact plan and scope, and
a host authorized to write. A capability adaptation needs its own native
implementation, regression tests and independent verification. No command
here enables a schedule, admits a record or executes upstream code.

## Command-line interface

Requires Node.js 24.12.0 or later, consistent with GLORIFIER's root `package.json`. The script uses no additional npm packages.

```bash
# Offline: list exactly the configured upstream sources and curated review candidates
node scripts/geas-upstream-discovery.mjs --list

# Online, read only: fetch every available public page for one approved GitHub org
node scripts/geas-upstream-discovery.mjs --org openai > /tmp/geas-openai-inventory.json

# Online, read only: every page for all configured orgs, refused after 100 requests.
# The registry now needs more than that, so use --org-page for full coverage.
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

## Public GitHub metadata and Digital Me review

The December 31 extension adds IBM and AWS to organization discovery and registers four exact GitHub organization scopes with Digital Me. It extends the existing JavaScript HTTP adapter and offline knowledge intake. This extends existing host-side JavaScript discovery and Digital Me evidence processing, not new core infrastructure. No new scheduler, storage authority or package is needed.

Use one page at a time for resumable work. Each successful call prints a complete JSON object. Save that output before advancing to its next page or cursor. On a failed call keep the previous page and retry the same request after the upstream service permits it. Starting at a later page cannot establish complete coverage. Listings can move during a scan. The local checkpoint adapter below reuses Digital Me’s private content-addressed evidence archive; the caller must retain the trusted latest digest outside that archive. Conflicting IDs, name changes, cursor jumps, inconsistent page sizes and owner-ID changes refuse the transition instead of replacing the prior checkpoint.

```sh
# Fetch one public page. Use the returned next_page for the next call.
node scripts/geas-upstream-discovery.mjs --org-page microsoft 1

# Fetch and prepare a page for review using one request.
node scripts/geas-upstream-discovery.mjs --org-review-page IBM 1

# Inspect one public directory page anonymously. Resume with next_since.
node scripts/geas-upstream-discovery.mjs --public-page 0

# Offline input is a raw JSON array from GitHub's organization repositories API.
node scripts/geas-upstream-discovery.mjs --review-page google "$OBSERVED_AT" < raw-page.json

# Offline study input contains the two base64-encoded files at the registered pin.
node scripts/geas-upstream-discovery.mjs --study aws/aws-sdk-go-v2 "$OBSERVED_AT" < study.json

# Preserve a minimized receipt in a canonical private directory (mode 0700).
# Use the exact returned headSha256 for the next append; never infer it from a listing.
node scripts/geas-upstream-checkpoint.mjs append "$PRIVATE_EVIDENCE_DIR" - < page.json
node scripts/geas-upstream-checkpoint.mjs resume "$PRIVATE_EVIDENCE_DIR" "$HEAD_SHA256"

node --test scripts/geas-upstream-discovery.test.mjs digital-me/test/*knowledge*.test.mjs
```

Use the actual observation time in UTC with milliseconds, such as `2026-12-31T11:21:00.000Z`. For `--study`, supply a JSON object with two string fields. The `source` field holds canonical base64 for the complete file at `study.path`. The `license` field holds canonical base64 for the root file at `upstream_observation.license_path`. Use the same registered commit for both. Each file must fit 256 KiB and match its SHA-256 digest. The output contains only an original research note, hash and provenance. The AWS commit did not have a GitHub-verified signature when checked.

| Source | Use in the adapter |
| --- | --- |
| [Microsoft Semantic Kernel](https://github.com/microsoft/semantic-kernel/blob/f63e0ed87184485933684c2178660f161731f73e/python/semantic_kernel/text/text_chunker.py#L187-L286) | Limit display descriptions to 2,048 UTF-8 bytes, preferring a nearby line or word break. |
| [IBM Unitxt](https://github.com/IBM/unitxt/blob/7f884cfa5251419a7423273795c2ce56eac4cbb9/src/unitxt/operators.py#L2129-L2150) | Deduplicate by repository ID and compare canonical names and normalized metadata for conflicts. |
| [Google ADK Go](https://github.com/google/adk-go/blob/a1febbfa2147edb91f0ac581960d9911c74f602e/agent/workflowagents/sequentialagent/agent.go#L108-L124) | Return the next page only after the current page passes validation and requested review preparation. |
| [AWS SDK for Go v2](https://github.com/aws/aws-sdk-go-v2/blob/dabcc4e24717a8c090e1eec592b8bd892c35c0c3/service/s3/api_op_ListObjectsV2.go#L591-L634) | Reject repeated or malformed cursors. Construct requests from a fixed origin without following upstream links. |

### Pinned SPDX metadata screen

The optional offline screen takes the deduplicated metadata JSONL and exact SPDX
3.29.0 list bytes. It discards caller-provided classification and authorization
fields, rejects duplicate numeric IDs and canonical names, bounds inputs, and
only matches exact identifiers against the reference SHA-256. The list is not
vendored. No generic SPDX expression or per-file license evaluation is implied.

```sh
# Set paths to the verified, local catalog and pinned licenses.json.
node --input-type=module - "$CATALOG_JSONL" "$SPDX_LICENSE_LIST_JSON" <<'JS'
import { readFileSync } from 'node:fs';
import { screenGitHubMetadataLicenses } from './scripts/geas-upstream-license-screen.mjs';
const [catalog, list] = process.argv.slice(2);
console.log(JSON.stringify(screenGitHubMetadataLicenses(readFileSync(catalog), readFileSync(list)), null, 2));
JS
```

See [the scoped December 31 evidence report](universal-open-source-assimilation-evidence.json)
for independently reconciled historical artifact counts, two anonymous IBM API
pages and exact new-process checkpoint readback, and a synthetic storage
benchmark. These are bounded observations: four candidate notes from the live
pages, zero authorized knowledge admissions, no source execution, production
deployment, paid inference or unattended mission. Full upstream change tracking,
cross-agent memory, reviewed licensing, runtime integrations and scheduler
eligibility remain separate acceptance gates.

### Boundaries

- `--public-page` makes one anonymous request to [GitHub's public directory](https://docs.github.com/en/rest/repos/repos#list-public-repositories). It ignores any configured token. Output is a discovery lead only. It cannot add an owner to the registry, authorize individual account enumeration or import a repository. Both page commands always return `complete: false`.
- `--org-page` returns normalized display fields. For a single online request with candidate preparation use `--org-review-page`. The offline `--review-page` command expects the original public GitHub array, up to 100 records and 2 MiB. It rejects private, mixed-owner or conflicting records as a whole. A page never proves that a repository is still public. Each response records a SHA-256 of its bounded response body; the observed numeric owner ID and page size are bound into local checkpoint receipts. This is integrity metadata, not a signature. The explicit whole-inventory CLI refuses after 100 requests; prefer single page operation and respect rate-limit responses. No automatic retries.
- The four registered knowledge scopes are `microsoft`, `IBM`, `google` and `aws`. Rows without a reported license identifier stay in the catalog only. A reported identifier can refer to software, documentation or other content. It confers no rights or trust. Review the precise files, license version, dependency terms, data restrictions and notices separately.
- For metadata, the fingerprint covers a deterministic UTF-8 JSON projection of the numeric ID, repository name, reported license identifier, archive flag and fork flag in that order. The research note excludes descriptions, branches, code and instructions. Each batch contains at most 32 entries. Source-file studies hash the supplied file itself. Unknown, deprecated, or non-OSI identifiers never establish clearance. Digital Me marks both kinds of candidates unverified. There is no database write, import, automatic fetch of source files, paid service, execution or publication.
- Existing GEAS authorization, independent review and signed publication requirements still apply. The checkpoint writes only a minimized local receipt, with a bounded 100-page chain, and has no authoritative memory or execution grant. It does not atomically update a caller-owned pointer. An empty page or terminal cursor proves only the termination of that scan, not exhaustive coverage. To roll back, revert this adapter, checkpoint, registry and test change as a unit. No database migration is involved.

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
