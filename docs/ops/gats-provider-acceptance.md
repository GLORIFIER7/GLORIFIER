# GATS provider acceptance boundary

The existing **Live AI Inference Verification** workflow is a separately
protected, owner-only, main-only, first-attempt, opt-in one-provider probe.
It requires the independently protected `live-ai-probe` environment, actual
account-specific zero-spend entitlement, an unexpired owner attestation and
an exact model/endpoint selection. This document authorizes no dispatch or
credential transfer. The scheduled/PR contract job runs without secrets.

At the protected runner the script compares the configured and attested
provider/model/endpoint, checks the local attestation against the current
clock before catalog access, before generation and before releasing evidence,
and stops on cancellation or a changed local opt-in, configuration or
attestation snapshot. It sends at most one catalog read and one bounded
generation request, with no fallback or automatic provider replay. A
post-dispatch refusal retains bounded usage/HTTP metadata when available and
reports `inferenceExecuted: true`; this means an attempt may have reached the
provider, not a reconciled charge or a successful response.

Only exact reported model IDs match, with the existing Gemini-only
`models/` resource prefix exception. When a provider supplies a mismatched
ID, the receipt preserves `servedModelVerification: "differs"` and
`servedModelWithheld: true`, not the raw provider-controlled string; even an
identifier field may contain an echoed credential. Missing identity remains
`unreported`, not a match. Raw provider text and abort reasons do not appear.

The receipt labels injected transport as `synthetic-transport-fixture`; a
normal transport receipt is `standalone-provider-probe`. Both report
`gatsRuntimeVerified: false`, `independentVerification: false` and
`accountBillingIndependentlyReconciled: false`. The legacy per-probe
`VERIFIED` status describes its narrow transport and completion checks only.
No inference output, self-reported account state or CI success constitutes
full-control GATS evidence.

## Release-blocking gaps

- All 16 provider routes require separately approved current account evidence,
  independent zero-spend/entitlement verification, and immutable sanitized
  receipts from bounded real invocations. This includes local models with
  actual isolated, authorized hardware and no chargeable egress.
- A protected workflow environment is a static snapshot, **not** a live
  revocation channel. Current real GEAS principal/grant state and durable
  model trust must be read by the actual governed orchestrator at admission
  and completion. Its negative cancellation/trust/withholding fixture tests
  do not prove external revocation or live provider behavior.
- The current protected workflow does not supply a real isolated trust store
  or a live authorized revocation interface. Do not introduce production DB
  credentials, fake trust, provider charge exposure, or additional workflow
  permissions to manufacture coverage.
- For operational acceptance, a separately authorized isolated non-production
  environment must prove expiry/revocation, degraded/quarantined model denial,
  cancellation during in-flight work, withheld output, no replay/fallback,
  independently reconciled usage, and durable trust/event receipts for the
  exact deployed revision. Preserve negative and incomplete results.
- Independent review must identify the actual immutable tested head and
  confirm receipt scope. A passing transport fixture is never that review.

Offline acceptance only: `node --test scripts/live-ai-inference-verification.test.mjs`
runs injected transport fixtures, including identity mismatch, local authority
expiry/revocation, cancellation, withheld output and redaction. The existing
orchestrator tests exercise degraded/quarantined state and policy rechecks.
These tests require no credentials, billed inference or network access.

## Proposed isolated exact-revision acceptance sequence (not authorized to run)

The protected main-only standalone probe cannot establish the governed runtime
under review. Do not weaken that workflow or dispatch it as a substitute.
A release candidate must be built from an immutable signed revision and tested
in a separately approved isolated lab; no suitable deployed lab or provider
account entitlement is established by this plan.

1. Record the signed source SHA, reproducible runtime artifact digest, actual
   deployment identity, isolated test principal, and a disposable PostgreSQL
   instance with no production credentials or data. Independently confirm
   account-specific no-paid-overage limits and explicit approval for one
   provider/model/endpoint before permitting any real inference. If any
   prerequisite is unavailable, stop with a named blocker.
2. In the lab, register only a synthetic tenant, mission and exact scoped
   authorization. Record admitted state and event IDs by independent SQL
   readback, then use the actual governed orchestrator (not the standalone
   script) for a bounded harmless task. Separate an injected transport
   fixture from an authorized real invocation and reconcile the provider's
   independently obtained request and usage evidence against account billing.
3. At deterministic barriers before dispatch and before result release,
   revoke the scoped grant, expire its authority, degrade or quarantine the
   model, and cancel a disposable in-flight request. For each scenario prove
   no additional provider dispatch or fallback, refusal of stale/unauthorized
   results, withholding of partial output where required, and durable state
   and audit receipts. Do not replay uncertain execution. Run negative
   cases with injected transport first; real-provider controls require
   separate explicit consent and the same enforceable zero-cost boundary.
4. Restart the disposable runtime and verify the independent reader sees
   the committed containment and original receipt without duplication.
   Reconcile provider request IDs, exact reported model/termination, usage,
   and any charge independently. Never copy credentials, raw output or
   private prompts into test artifacts.
5. Tear down the fixture and record remaining schema/credential cleanup,
   rollback, measured cost and all failed/skipped/unobserved gates. For
   each of the 16 routes retain an explicit status; one real provider receipt
   cannot verify all routes. Have an eligible independent reviewer assess
   the exact immutable revision, artifacts and receipt scopes.

The conformance API does not yet admit trusted independent receipts. Passing
this external acceptance sequence would create evidence for review, not
automatically change the API's full-control counters. No deployment, provider
call, protected dispatch, credential transfer, admission or cost is approved
by this checklist.
