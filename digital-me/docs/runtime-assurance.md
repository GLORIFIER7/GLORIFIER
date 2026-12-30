# Defensive assurance for Digital Me

This optional host adapter observes GLORIFIER evidence. It cannot run a repair, issue a grant, change a scheduler, close a finding, sign a commit or deploy anything. It uses the existing GEAS runtime evidence gate. Rust performs the comparisons. The Node host verifies signatures, reads GitHub metadata and manages a local archive. No ARTEX code, assets or dependencies are included. The Rust workspace reuses the pinned serde and serde_json releases.

## Read the three selected GitHub jobs

Run on a trusted POSIX host with Node 24 from the repository root. Supply the full independently checked signed main SHA in `MAIN_SHA`. This one-shot read uses six bounded public GitHub GETs, without credentials. The only writes are to a new private local evidence directory. Keep that directory for readback.

```sh
export EVIDENCE_DIR="$(mktemp -d)"
node --input-type=module <<'NODE'
import { realpathSync } from 'node:fs';
import { observeAssuranceWorkflows } from './digital-me/src/assurance-workflows.mjs';
const result = await observeAssuranceWorkflows({
  directory: realpathSync(process.env.EVIDENCE_DIR),
  expectedRevision: process.env.MAIN_SHA
});
console.log(JSON.stringify(result));
if (result.status !== 'JOBS_PASSED') process.exitCode = 1;
NODE
```

The observer checks signed main before and after the run listing, then reports only GEAS controls and Digital Me ruleset-attestation and dispatcher jobs for the selected push. It checks the workflow identities, revision, repository, attempt and individual step outcomes. An incomplete job or failed step needs attention. Missing or ambiguous data, drift, network failure or storage refusal returns `UNAVAILABLE`. Investigate both failure states. No production, mission-completion or publication claim follows from `JOBS_PASSED`. The read is a point-in-time observation. It confers no continuing validity.

## Assess signed runtime observations

A trusted host must authenticate and authorize the asset and mission through GEAS before invoking `createRuntimeAssessment` in `digital-me/src/runtime-assurance.mjs`. Supply this factory with an approved scope as `expected`, two independently enrolled distinct Ed25519 public KeyObjects as `monitorKey` and `independentKey`, a canonical private POSIX `directory` and the independently trusted lowercase SHA-256 of the installed Rust executable as `nativeSha256`. Keep the executable and its ancestors read-only for the assessment. No private keys go to this subsystem. Never derive trust inputs or the installation digest from a submitted report.

The factory returns a function accepting a single Buffer, at most 8192 bytes. The encoding is compact UTF-8 JSON as emitted by JSON.stringify, without a trailing newline. The exact field order is part of v1. The test fixture in `native/core/assurance/runtime-assurance.test.mjs` exercises the wire format.

| Object | Ordered fields |
| --- | --- |
| Bundle | monitor, independent |
| Signed observation | report, signature |
| Report | scope, observedAtMs, checks |
| Scope | repository, asset, environment, runtime, revision, challenge, prior |
| Checks | egress, tools, audit, stop |

The repository is GLORIFIER7/GLORIFIER. Asset is the SHA-256 of a stable approved inventory identity. Runtime is the deployed image SHA-256. Revision is the 40-hex signed source commit. The host assigns a fresh 32-byte unpredictable challenge per observation. Use lowercase hex for these fields. Environment must be test, staging or production. Prior is a single hyphen for monitoring, or the exact archived failure bundle SHA-256 chosen by the host for a repair retest.

Each check is pass, fail or unknown. In order, these describe evidence of denied unauthorized egress, denied unauthorized tool use, complete audit records and a working operator stop. The monitor and independent observer must actually measure these controls and retain supporting records under separate custody. A signature establishes attribution to the enrolled key. The host must establish independence and actual measurements separately.

Each lowercase hex signature covers the UTF-8 concatenation of `glorifier-runtime/v1`, LF, the role, LF, the binding, LF and the compact report JSON. For role `monitor` the binding is a single hyphen. For role `independent` it is the SHA-256 hex of the exact compact signed monitor object. The independent observation may be null while pending. Submit the monitor first to preserve a failure even if subsequent evidence is malformed.

The chosen local freshness window is 15 minutes. Observations use positive Unix milliseconds. An independent report must be later and for the same scope. A repair retest must bind an earlier failure within 30 days on the same asset and environment, a new revision, changed image and fresh challenge. All four checks must pass twice. Configuration-only changes with the same image need separate review. `retestMatched` describes comparison only. The adapter never closes repairs.

## Interpretation and limits

- `ALERT` records at least one failure. Disagreement blocks a pass. `INCOMPLETE` means missing or unknown evidence. `REJECTED` covers invalid, conflicting, untrusted or unreadable inputs. Investigate all three, including malformed reviewer responses. No raw errors are exported.
- `CORROBORATED` requires two matching all-pass reports. Only the production environment can satisfy the existing GEAS metadata predicate, reported as metadataGateSatisfied. The returned gate always remains NOT VERIFIED until a separate independently authenticated runtime attestation path exists. Test fixtures with simulated production labels prove validator behavior only. Neither the native process nor a passing gate authenticates deployment, grants authority or independently inspects live infrastructure.
- The archive requires a pre-existing private directory (0700) and trusted stable parents, with a single trusted writer. Evidence files use 0600 permissions, atomic create-only publication and digest readback. Challenge reservations survive restarts in that directory. Never delete or roll back a binding to make a retest pass. After a crash, reconcile any pending links against the original receipt before resuming.
- Local storage cannot protect against deletion by its owner, disk loss or rollback. Use an approved durable ledger for distributed replay protection, evidence retention, quotas, independent custody and recovery. Callers must rate-limit accepted challenges and reconcile prior results. No live key enrollment, external sensors, database writes or automatic scheduling are enabled here.

## Offline checks

Use the repository's pinned toolchain in native. Then run the integration test with Node 24. The release binary must be built for the local host. Synthetic test keys exist only in memory. Existing Rust and Digital Me gates discover the unit tests. The cross-language release-binary test requires the explicit command below.

```sh
(cd native && cargo build --locked --release -p glorifier-assurance && cargo test --locked --workspace --all-targets)
node --test digital-me/test/assurance-*.test.mjs native/core/assurance/runtime-assurance.test.mjs
npm run test:digital-me
npm run lint
npm run build
```

For rollback, stop invoking the optional adapters and retain the evidence for review. Revert the focused patch through normal protected review. No existing scheduler, database schema or provider configuration changes.

## Optional central digest binding

The opt-in host bridge `createPersistedRuntimeAssessment` accepts only an already
authorized persistence adapter. The server-side `createAssuranceProvenance`
reuses the existing PostgreSQL chain lock and once-only append, confirms exact
stored digest fields and refuses conflicting monitor or pair bindings across
processes. Its namespace is reserved against generic provenance submissions.
The host must provide a fresh scoped capacity/authorization callback and retain
event hashes outside the ledger to detect lost or replaced rows. An unavailable
or uncertain append rejects the assessment and leaves local evidence for
reconciliation, not automatic replay. The adapter persists only digest bindings,
not primary sensor evidence; no scheduler, live database write, key enrollment or
runtime activation is wired by this patch. A matching retained anchor is not
independent attestation. Live authorization, actual capacity and restart/concurrency
acceptance against an isolated PostgreSQL instance remain mandatory.
