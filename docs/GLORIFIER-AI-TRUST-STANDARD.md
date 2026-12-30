# GLORIFIER AI Trust Standard (GATS)

**Version:** GATS-0.2
**Status:** Framework draft / evidence-backed local assessment; full conformance is not established
**Owner:** GLORIFIER  
**Certification claim:** This document does not constitute ISO certification or third-party certification.

## Purpose

GATS is GLORIFIER's model-level trust and orchestration control framework. It complements organization-level AI governance standards such as ISO/IEC 42001 rather than replacing them. ISO/IEC 42001 is an international standard for establishing, implementing, maintaining, and continually improving an AI management system.

## Controls

| ID | Control | Required outcome |
|---|---|---|
| GATS-001 | Model Identity | Provider and model identity are recorded. |
| GATS-002 | Trust State | Models have explicit trust state and quarantine enforcement. |
| GATS-003 | Capability Boundaries | Routing is capability-aware and privilege expansion is explicit. |
| GATS-004 | Evidence Integrity | Verified claims require traceable evidence. |
| GATS-005 | Multi-Model Verification | Material disagreement is surfaced for reconciliation. |
| GATS-006 | Rogue-Model Defense | Security events can degrade or quarantine models. |
| GATS-007 | Human Authority | Consequential actions remain human-authorized. |
| GATS-008 | Auditability | Trust, security, evidence, approval, and action records are auditable. |
| GATS-009 | Economic Truth | Estimates, market value, contracts, invoices, payments, and verified revenue remain distinct. |
| GATS-010 | Connection-to-Action Governance | Connections, agents, capabilities, evidence and actions remain explicitly authorized. |

## Trust lifecycle

**Observe → Probation → Trusted → Degraded → Quarantined → Human-reviewed**

The existing `AIOrchestrator` checks persisted exact model trust before calling a provider and again before delivering a response. Missing, degraded, quarantined or malformed trust cannot admit a response; new observed valid model identities enter probation. Strict requested/served model equality does not infer model versions from aliases. Security-event SQL updates state and inserts the event in one statement; authenticated reinstatement is not implemented by the containment setter. This is not proof that direct registry, standalone adapters, delegated paths or already in-flight calls are contained. Those require separately verified integration and recovery.

## Economic truth

GLORIFIER never invents opportunities, contracts, earnings, or payments.

- Estimated value is **NOT VERIFIED**.
- Market value is not revenue.
- Missing evidence is not zero.
- Verified revenue requires qualifying source evidence.
- Autonomous trading, fund movement, and contracting remain disabled.

## Conformance API

- `GET /api/ai/trust/standard`
- `GET /api/ai/trust/standard/controls`
- `GET /api/ai/trust/standard/conformance`

All three routes are owner/internal-service protected, rate limited and return no-store responses. The conformance route executes small deterministic, fixed-input local checks against existing implementation functions. It does not accept caller evidence or invoke inference, external providers, databases or privileged tools. Every check includes its method, outcome, scope and observation time. Implementation and enforcement locations are source locators, not authenticated receipts. The report leaves `evidenceReferences` empty unless qualifying evidence is actually admitted. `localObservationTimestamp` records the current synchronous probe time; `verificationTimestamp` remains null and `evidenceFreshness` is `not-established` without qualifying verification evidence. Runtime/deployment, commit identity and independent verifier fields are null when unavailable. A local pass never promotes an entire control to verified status or authorizes an action.

The local assessment distinguishes a scoped `PARTIALLY_IMPLEMENTED` observation, a `FAILED` invariant and an `IMPLEMENTED_UNVERIFIED` mapping. The target evidence vocabulary also includes `NOT_IMPLEMENTED`, `VERIFIED_OFFLINE`, `VERIFIED_LIVE`, `INDEPENDENTLY_VERIFIED`, `BLOCKED`, `EXPIRED` and `NOT_APPLICABLE_WITH_JUSTIFICATION`; promotion to those evidence statuses requires qualifying control-wide evidence, not the current fixed probes. Full-control counts are derived from actual classifications; current scoped passes are not full-control passes. Declaration consistency in the GATS governance and compliance policies is reported separately from conformance.

Evidence semantics version 1 explicitly separates five classes in each control: `declaration`, `localInvariant`, `fixtureIntegration`, `liveRuntime` and `independentVerification`. Only the local invariant is executed by this report. The other execution/verification classes are `NOT_OBSERVED` with null receipts; green hosted CI or an absent/skipped job cannot change them. `releaseAssurance` lists four explicit release-blocking acceptance gates (live providers, real PostgreSQL durability, cross-language contract parity and independent verification) with required evidence and no invented receipts. The assessment remains blocked for full operational assurance even if every local check passes. The bounded TypeScript/NEURAL Python contract test runs the actual policy implementations on translated read-only, unknown and consequential-action fixtures. NEURAL hard denial and TypeScript approval-describing decisions are deliberately distinguished. This establishes only scoped GATS-003/007 policy behavior; no equivalent native Rust trust-state or conformance implementation is being claimed. The same contract rejects malformed JSON authority flags instead of coercing them; the actual NEURAL HTTP schema, synchronous/async preflights, and native Linux agent claim boundary refuse malformed values. The shared Linux contract exercises typed action admission at both ends, without an enrolled host or live provider. These are scoped source/fixture results, not full native parity. This does not replace or weaken action-specific GEAS policy.

The governance loop stops advisory external calls when a local invariant fails. With local checks passing, a human-review proposal or unverified evidence record can be retained, but `executionEnabled` remains false and actual authorization stays with existing GEAS action-specific controls. Routine payout proposals never remove human approval. No certification, authorization or verified revenue is inferred.

## Exact baseline and acceptance matrix

Reviewed signed baseline: `ed82dcafc9acfaae29245d95ddf0d941e7eb7965` (GLR-GATS-FULL-IMPLEMENTATION-001). Prior conformance used a hardcoded set of ten identifiers; adjacent policy evaluators checked declarations only and implied conformance. The documented HTTP routes were absent on that baseline. This increment supplies the routes, explicit partial evidence and bounded repairs. All ten control rows have scoped local checks, not full implementation or runtime assurance.

| Control | Runtime seam and scoped improvement | Missing acceptance evidence |
|---|---|---|
| 001 | `ai/completion.ts`, `ai/model-trust.ts`, `ai/orchestrator.ts`: exact served identifier, missing/substituted proof refused | All 16 provider identities, model version history, alias equivalence, independent account/usage receipts |
| 002 | Existing trust registry; pre/post orchestration gate, explicit runnable states, atomic event-state SQL, containment-only status setter | Scoped PostgreSQL concurrency/restart acceptance tests; full authenticated recovery/expiry and deployed persistence; direct registry/fallback gates; active in-flight cancellation |
| 003 | `capability-authorization.ts`, tool gate: unknown/malformed capabilities deny; returned observations cannot mutate policy | Comprehensive scoped grants, tenant/network/budget and revocation coverage |
| 004 | `autopilot-evidence-verifier.ts`, GEAS claim-review validator: source shape, path, canonical base64 and UTF-8 refusal; missing claim not admitted | Independently authenticated fresh source and semantic truth, evidence expiry/retraction and durable review |
| 005 | Existing `answer-evidence.mjs` and model-council execution: disagreement surfaced; no consensus-as-proof | Underlying model and provider ownership/alias independence; semantic adjudication and independent receipts |
| 006 | Existing governed offline GCEF tool gate: malformed hooks denied, output withheld after redaction failure/revocation, no replay; model security events | Scoped PostgreSQL incident/containment acceptance tests; runtime-wide quarantine, recovery, live containment and resource limits |
| 007 | Scope-bound connection/task approval, same-owner task-only recovery; non-authorizing policy preview and immutable approval rules | Authenticated separation of duties, exact final-head review, emergency stop and revocation end-to-end |
| 008 | Provenance readback preserves falsy payloads and empty references; tamper-detection fixture, existing bounded audit verifier | Real persistent independently anchored chains, restart, export/restore and retention across all execution paths |
| 009 | Gumroad corrections anchor debit/recovery to the immutable credited amount/date; conflicting restoration refused; pending payout retains human approval | Real provider billing and settled payment reconciliation, transaction concurrency, independent profitability/cost per successful task |
| 010 | Agent-task admission, approval and pre-dispatch connection status/expiry check; exact capability scope | Credential generation and tenant/action binding end-to-end, durable audit and cancellation after dispatch; no claim of atomic revocation |

All rows: `PARTIALLY_IMPLEMENTED` when their scoped local probe passes; no full-control independent, live or offline verification. Failures remain explicit. The report has no arbitrary evidence ingestion endpoint; future authenticated evidence admission must reuse canonical GEAS/provenance and durable records, not introduce another source of authority. Existing runtime guards remain authoritative.

### Standards reference alignment (not certification)

The following are reference mappings, not clause-by-clause ISO determinations or audit findings. Public ISO summaries only; licensed texts and qualified independent assessment are required for formal compliance.

- 001, 002, 004, 005, 007, 009: [ISO/IEC 42001](https://www.iso.org/standard/42001), [ISO/IEC 23894](https://www.iso.org/standard/77304.html), and [NIST AI RMF](https://airc.nist.gov/airmf-resources/airmf/5-sec-core/) GOVERN/MAP/MEASURE/MANAGE inform risk inventory, assessment, human accountability and improvement.
- 002, 003, 006, 007, 008, 010: [ISO/IEC 27001](https://www.iso.org/standard/27001), [NIST CSF 2.0](https://nvlpubs.nist.gov/nistpubs/CSWP/NIST.CSWP.29.pdf), [OWASP LLM](https://genai.owasp.org/llm-top-10/) and [agentic application guidance](https://genai.owasp.org/agentic-applications-2026/), and [MITRE ATLAS](https://atlas.mitre.org/) inform identity, least privilege, untrusted inputs, detection and response.
- 004, 007, 008: [OpenSSF Best Practices](https://www.bestpractices.dev/en/criteria), [SLSA v1.2 provenance](https://slsa.dev/spec/v1.2/verifying-artifacts) and [OpenTelemetry logs](https://opentelemetry.io/docs/specs/otel/logs/data-model/) / [sensitive data handling](https://opentelemetry.io/docs/security/handling-sensitive-data/) inform source integrity, independent review, auditability and redaction. Trace logs, hashes and signed artifacts alone do not establish live compliance.
- 009: economic controls distinguish payment and settlement from forecasts. The standards references inform governance; they are not financial auditing or assurance.

### Provider and infrastructure acceptance

The [existing 16-provider matrix](architecture/deepseek-qwen-integration.md#provider-acceptance) records official contract URLs and account-specific gates for OpenAI, Gemini, Anthropic, Meta Llama, Qwen, xAI, Mistral, DeepSeek, Groq, Together, Fireworks, OpenRouter, Hugging Face, LLMsRelay, NVIDIA and Ollama. All remain **NOT LIVE VERIFIED for this increment**. See [the provider acceptance boundary](ops/gats-provider-acceptance.md) for bounded identity, authorization-expiry, cancellation and withheld-output fixtures; the protected live-probe workflow is unchanged. No credentials or free marketing claims establish a zero-cost inference entitlement. The current delivery does not modify production, billable infrastructure, Neon/Supabase, Cloudflare, financial records, A2A/MCP staging or deployment. The review follow-up adds real isolated PostgreSQL trust tests to the existing agent-state integration gate: concurrent incident counters and quarantine, SQL constraint rollback for event/state and containment, observation races, refusal of unauthenticated recovery, and fresh-process readback with independent SQL queries. These are disposable database tests, not production or live provider verification. Run against the existing loopback test service; never supply a production URL. Rust trust-state and conformance counterparts are not established, and the partial TypeScript/Python policy contract is not general cross-language parity. Existing live acceptance issues #471, #1034 and #1468 remain open.

### Reproduction and rollback

Use the repository's pinned Node dependencies (`npm ci --ignore-scripts --no-audit --no-fund`) and run `npm run test:governance-loop` (which includes the new assurance regressions), `npm run test:provider-routing`, `npm run test:autopilot-evidence-verifier`, `npm run test:capability-authorization`, `npm run test:geas-reconciliation`, `npm run lint`, `npm run build`. The focused negative tests are also in the existing connection approval, governed harness/GCEF, commerce, provenance, A2A and MCP suites. Run the real database suite with `npm run test:agent-state-store-integration` against its dedicated loopback fixture service. Separate implementation-owned test results, synthesis audits and authenticated independent review. The initial conformance regression failed four tests against the old implementation. The final verification report is the owner-protected JSON endpoint, plus exact-head CI and signed PR evidence; no scheduled dispatch is added.

Rollback means a reviewed, signed revert through the existing protected PR process, never direct main push or live data rewrite. Retain audit history; do not revert to false passing assurance, remove a security gate, resurrect quarantined identities or reverse economic receipts without independently reviewed corrective evidence. No schema migration or production activation is requested. Deployment and any real account-side validation require the existing separate approvals and verified cost limits.

## IP governance

Potential technical inventions are recorded in the invention registry with:

- human contributors
- code/commit references
- evidence references
- confidentiality status
- prior-art review status
- filing status

This registry is an invention-disclosure record, not a patent filing.

Before public disclosure of potentially patentable implementation details, GLORIFIER should obtain qualified patent counsel review. U.S. inventorship rules currently require natural persons to be named as inventors; AI systems are treated as tools rather than inventors.

## Positioning

**GLORIFIER AI Trust Standard™ (GATS)** is the proposed GLORIFIER framework name.

**GLORIFIER Certified AI Trust™** may be used only to describe GLORIFIER's own conformance/self-attestation program unless and until an appropriate independent certification structure exists.

GLORIFIER should not state or imply that GATS is an ISO standard or that GLORIFIER certification is ISO certification.
