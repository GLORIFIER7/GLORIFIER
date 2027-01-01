# GEAS Google Cloud agentic AI guidance crosswalk

Status: **analysis / recommendation only**. Reviewed public guidance on 2027-01-01. Neither vendor recommendations nor scanner matches establish deployment, operational conformity, independent assurance, or a safe zero-cost entitlement. This crosswalk is provider-neutral and adds no cloud dependency.

## Sources and admission boundary

- [Google Cloud agentic AI reliability](https://docs.cloud.google.com/architecture/framework/perspectives/agentic-ai/reliability), reviewed by the source on 2026-12-21. Registry: `google-agentic-ai-reliability`.
- [Google Cloud agentic AI cost optimization](https://docs.cloud.google.com/architecture/framework/perspectives/agentic-ai/cost-optimization), reviewed by the source on 2026-12-21. Registry: `google-agentic-ai-cost-optimization`.

Both source pages were retrievable through the public documentation search index on 2027-01-01. Direct requests from the Dot Computer with the existing scanner user agent returned HTTP 403 (environment egress message, not verified origin denial). The canonical URLs are registered for ordinary scheduled observation; we did not alter egress, impersonate another client, mirror unavailable content, or treat index text as a scanner receipt. Actual scheduled reacquisition remains **NOT VERIFIED**. The existing Google framework and BigQuery source URLs remain unchanged; their access failure is not cured by changing the allowlist.

Other source repairs: the ACS project redirected its old public address to `https://owasp-genai-acs.org/docs/acs/` (301); a direct request to the new canonical address returned 200. The OpenTelemetry specification index `https://opentelemetry.io/docs/specs/semconv/` returned 200. Registry and scanner use those exact routes, not arbitrary same-host paths. The old addresses are not admitted as new fetch URLs. Direct ISO 42001 access returned 403 with an interstitial; no credentials, challenge bypass, alternate unauthorized access, or full-text assertion. Keep the ISO observation non-evidentiary (HTTP failure is `not-observed`) until permitted retrieval succeeds.

## Reliability mapping

| Design implication | Existing GEAS control & GLORIFIER component | Independent acceptance required (not established by this crosswalk) |
| --- | --- | --- |
| Assign separate responsibilities and contain local faults. | REL-01, FED-01; AI CEO, Specialist Council, COORD/1 | Induce one isolated worker failure; unaffected authorized missions finish, and recovery records the failed worker's identity. |
| Keep durable state and establish whether a write committed before any retry. | STATE-01, REL-01; mission ledger, dispatcher interruption recovery, GCEF checkpoint | Kill a disposable worker around commit; verify restored state and exactly one committed action by external durable readback. |
| Route only to eligible alternatives with explicit resource ceilings. | AUTH-01, POL-01, REL-01; provider gate and dispatcher | Revoke a grant and simulate quota exhaustion; prove no paid or unapproved fallback, then verify bounded cancellation. |
| Make completion semantic and observable. | OBS-01, EVID-01; provenance and scheduler evidence | Correlate exact source, mission, provider/model, tool and outcome identifiers; reject an HTTP success without a durable verified result. |
| Hold consequential work behind a deterministic human decision. | AUTH-01, POL-01; dispatcher publication fence and GEAS authorization | Attempt a stale approval and unauthorized publication; prove both refused. Exercise recovery of a separately approved harmless action with an idempotency key. |

Source anchors in GLORIFIER: `digital-me/src/mission-dispatcher.mjs`, `digital-me/src/dispatcher-interruption-recovery.mjs`, `digital-me/src/dispatcher-publication-fence.mjs`. The scheduled run [53078504852](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/53078504852) on signed `05a85bd05a2779e02f19badf4ed5f4c81e4dd32f` completed with no eligible mission, no execution/publication authorization and one rejected reconciliation. This is not an unattended live acceptance.

## Cost mapping

| Design implication | Existing GEAS control & GLORIFIER component | Independent acceptance required (not established by this crosswalk) |
| --- | --- | --- |
| Use bounded, appropriate capability and context selection. | FIN-01, POL-01; existing provider budget and router | Verify account-specific eligibility, actual served identity, quota and hard zero-additional-spend evidence before any dispatch. Unknown entitlement means ineligible. |
| Account for the whole workflow, including compute, tools, storage, retry, and verification consumption. | FIN-01, ECO-01; economic receipts and invoice reconciliation | Reconcile authoritative billing records, actual settled costs and verified outcomes. Missing costs are unknown, not zero. Preserve costs from failures without counting them as successful outcomes. |
| Stop runaway invocation and external tool loops. | REL-01, FIN-01; dispatcher and tool gate | Simulate time, step, token and tool budget exhaustion; prove bounded failure and no automatic upgrade or paid fallback. |
| Minimize redundant work and retire stale working state safely. | STATE-01, FIN-01; memory admission and scheduler | Demonstrate tenant-scoped deduplication, restart-safe checkpoint, bounded retention and verified restoration; no destructive production test. |
| Account for human review effort without removing mandatory review. | ECO-01, GOV-01; Founder and independent reviewer gate | Record review/escalation counts and cost as applicable; never lower required oversight to improve a metric. |

Source anchor: `src/lib/ai/repository-provider-budget.ts`. The existing FOCUS 1.4 reconciler remains pinned to its runtime contract; FOCUS 1.5 publication is not an implementation or conformance claim. No actual account-specific billing or cost-per-verified-task result was established here.

## Verification

Run the repository's source catalog and architecture scientist regressions. Synthetic HTML and URL checks establish deterministic source mapping/extraction and rejection of unregistered host/path/query changes. Evidence classification remains analysis. The new source IDs are limited to the guidance claims defined in the registry; runtime verification requires separate independent, exact-revision evidence and applicable Founder approval.
