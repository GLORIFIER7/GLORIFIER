# GEAS sustainable execution — candidate v0.1

Base: `a346cc81de0d28f2a009750c19e333b7114d775d` (GitHub reported valid signature).
Status: integrated into the local repository checkout; not signed, published, deployed, or runtime-accepted.

Principle: maximum useful intelligence, minimum necessary computation, zero unnecessary execution.

## Integration contract

Use `src/lib/governance/sustainable-execution.mjs` within the existing GEAS decision path, not as a separate service, listener, scheduler or authority. The caller must authenticate the principal, validate the exact scope and lease, identify duplicate work, validate evidence freshness/scope, and confirm mandatory safety requirements. Do not expose this helper as a public endpoint accepting caller-supplied authorization flags. Its outputs are advisory and do not confer permission to execute.

The existing router supplies eligible models after capability, privacy, reliability, entitlement, quota and spending-policy checks. `rank` is a capability-appropriate resource preference, not a guarantee of measured energy efficiency. Unknown or paid entitlement must not enter the eligible list. Recheck entitlement and authority at execution time. An idle wake can skip unnecessary inference, but must not suppress required monitoring, deadline checks, or safety operations. A deferred safety check must be surfaced to the existing governance path, not silently dropped.

Reuse only verified, fresh, context-compatible evidence. Existing atomic task ownership and idempotency mechanisms remain authoritative. Bounded retries must be based on classified retryable failures and an approved attempt budget. A model choice must never override security or independence requirements.

## Measurement contract

Supply one deduplicated terminal task aggregate per task, including all attempts (successful and failed) in the same observation window and scope. Independently verified success must originate from the existing trusted evidence pipeline. Measure energy in Wh, actual attributed USD cost, and compute time in seconds; unknown measurements are null. Do not treat free-tier cost as zero energy. Include attributable background and idle resource use in a documented measurement boundary when comparing system efficiency. Report measurement coverage, and do not equate token savings with measured energy savings. Avoid additional per-probe database rows; use existing bounded aggregate telemetry where possible.

Metrics: energy and cost per verified task, verified tasks per compute hour, first-attempt success rate. Count avoided redundant executions from existing validated decision evidence in a future integration; do not infer hypothetical savings from skipped decisions alone.

## Acceptance sequence

1. Reconcile against current signed main and verify no overlapping changes.
2. Integrate through existing GEAS/Autopilot/Digital Me path; use existing telemetry and event triggers. Do not add recurring polling, infrastructure, or paid services.
3. Test the actual call sites, mandatory safety behavior, authorization, atomic claims, routing, receipt integrity and resource limits. Run repository CI on its pinned Node version.
4. Obtain exact-scope Digital Me signing authorization, eligible independent review, required checks and protected merge. Production activation requires its own authorization where applicable.
5. Compare matched observation windows and equivalent task quality using independently verified outcomes. Report missing energy evidence explicitly; claim no emissions or energy reduction until measured.

## Original artifact validation (before integration)

`node --test src/lib/governance/sustainable-execution.test.mjs`

RED: module absent (exit 1). GREEN: 16 passed, zero failures, zero skipped on Node v22.16.0. Syntax check passed. The repository specifies Node >=24.12.0; full repository CI and production behavior were not tested. No external services, provider calls, or repository writes were made by the candidate.

## Repository integration candidate (Node 24)

- GEAS scan results include bounded counts of reused observations, attempted source fetches, and successful conditional revalidations. A reused observation remains in the scan evidence and retains its original timestamp, but does not issue a redundant source-row upsert. Failed fetches and valid HTTP 304 revalidations still go through the existing evidence and persistence paths. These counts are operations, not metered energy.
- `GEAS_ARCHITECTURE_SCAN_TRIGGER=event` disables only the optional in-process GEAS architecture scan timer. It does not grant access or change the existing owner/internal-service-only architecture scan entry point, its durable lease, or other recovery and safety schedules. The interval remains the default. Do not set event mode in production until the existing authorized event delivery path has been verified; external source changes do not announce themselves through this configuration.
- Autopilot coalesces exact duplicate immutable GitHub file observations only within wholly read-only plans. It rewires dependencies to the retained step, and never coalesces mutable refs, different read objectives or dependency scopes, or write-bearing plans. The kept step still follows its normal claim, tool readback, completion and evidence paths. Do not rank exact provider models by guessed size: the helper's rank is advisory and stays unused unless trustworthy capability/efficiency evidence exists.
- Digital Me defers historical recipe input reads and derivation until the exact protected PR is confirmed merged. On a merged PR all original proof verification still runs; lease recovery and workflow schedules remain in force. The independent receipt verifier can emit bounded verifier elapsed time and a deduplicable count from a newly recorded exact CAS result. Replays and ambiguous readback are not new outcomes. Whole-task compute, metered energy, and billed cost remain unknown; the optional telemetry receiver is not connected to a live aggregator by this candidate.

- The existing scheduler log now exposes one bounded resource aggregate for its legacy protected-merge reconciliation batch. It includes pending and rejected work, and divides elapsed time only by newly recorded outcomes that passed protected-source and runtime checks. Compare summed batch time to summed outcomes across a window; do not average per-run ratios. Node CPU is process-only and excludes child processes and providers. This is not a substitute for the separate Codex independent receipt, whole-task compute, cost, or energy. No database tables or per-attempt telemetry writes were added.

Runtime acceptance still requires signed publication, independent review, protected activation and a matched production measurement window. No live energy measurements or emissions reductions are claimed here.
