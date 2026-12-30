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
