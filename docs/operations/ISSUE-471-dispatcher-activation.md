# Issue #471: consolidated governed dispatcher integration candidate

## Current review: Neon Codex prerequisites only (2026-12-06)

**This is an activation approval request, not an execution record.** The read-only preflight in [#1034](https://github.com/GLORIFIER7/GLORIFIER/issues/1034#issuecomment-7452595112) verified the existing mission/grant baseline and a dispatcher without owner membership. It found no Codex standing-scope column, claim fence, admission readback policy, receipt objects, or independently controlled verifier login. This section supersedes historical activation instructions below for this database change.

Review is limited to these two already-chosen migrations and their exact rollback files. This record is inert: it changes no workflow or connection. A reviewer should approve or reject the live application explicitly, rather than treating approval of either historical source PR as permission to change production.

```json
{
  "schemaVersion": 1,
  "status": "proposed-not-authorized",
  "repository": "GLORIFIER7/GLORIFIER",
  "reviewedBaselineSha": "55f66aea5d5f6efd4091f97569917f5a3719d5f7",
  "operation": "install-codex-db-prerequisites-only",
  "target": {
    "provider": "neon",
    "project": "glorifier-ai",
    "branch": "main",
    "database": "glorifier"
  },
  "maximumAdditionalCostUsd": "0.00",
  "applyInOrder": [
    {
      "sourcePullRequest": 1283,
      "originalAppSignedHead": "8cb09ace7343bbed44d42a7c341df59b39aa8b2a",
      "migration": "database/migrations/20261204_001_digital_me_codex_standing_scope.sql",
      "blob": "3c810ecbf8494e14d2b9730043ad65bbd5d53ffd",
      "rollback": "docs/operations/20261204_001_digital_me_codex_standing_scope.rollback.sql",
      "rollbackBlob": "7b330ac8ebd71b0043d850ecc9f8b0f0fb6e6bc2"
    },
    {
      "sourcePullRequest": 1293,
      "signedMerge": "b9fd94a638e8cee9833916e97b08bc96b69ddfa3",
      "migration": "database/migrations/20261205_001_digital_me_codex_admission_readback.sql",
      "blob": "aceec51dbed4568d818a9fcaf11e6540e581230c",
      "rollback": "docs/operations/20261205_001_digital_me_codex_admission_readback.rollback.sql",
      "rollbackBlob": "eff9a10c6b0559e42f26c7d2fd8cba7029dd7e12"
    }
  ],
  "excluded": [
    "receipt schema and its rollback",
    "new or changed database credentials or role memberships",
    "standing policy rows or execution grants",
    "scheduler and recipe activation",
    "production deploy or autonomous acceptance claim"
  ]
}
```

### Protected execution gates

1. Record independent approval of the exact activation record and pass the protected checks. Verify GitHub-signed main retains these four exact blobs and the approval applies to this target, order, and limited scope. The final #1283 PR approval was on a later human branch refresh, not the original App-authored head; the exact source bytes have App provenance, but live approval must be fresh.
2. Before any DDL, verify the provider target by immutable IDs against the protected preflight record, confirm the $0 plan and usable capacity, and recheck the actual legacy catalog baseline. Require the existing, authorized schema-owner administration identity, never the dispatcher, and rule out partially applied or conflicting objects. Keep Codex execution disabled and verify no active task is affected. Any unknown or mismatch stops the change.
3. If eligible, apply only the verified #1283 migration and then #1293, using their own transactions and a client configured to stop on errors. After step 1, verify the standing-scope column, Codex validator, and claim fence. After step 2, verify the scoped admission readback policy and confirm no receipt object or standing grant was introduced. Stop on drift or failure; report the exact applied prefix, never count a partial result as complete. A rollback is separately gated on actual state and safe evidence retention; never run it automatically.
4. Record signed GitHub source and approval, target, timestamp, catalog-only post-checks, and actual spend in #1034. The receipt migration and an independently controlled receipt-only identity require their own protected review. Do not report unattended execution from prerequisite activation.

### Historical integration material

The original candidate and its old upload/scheduler instructions below are kept for provenance only; they are not instructions to create another workflow, re-upload code, or enable runtime.

Prepared against signed main `7acbdab893cdd092518fdc117577c8f41c30c594` after PR #1117. Do not overwrite the merged receipt recipe, mission dispatcher, or its provenance regression. The receipt-limit defect intentionally remains available for the actual autonomous repair demonstration.

## Integration

Upload all files in this archive at their exact repository-relative paths into one new branch (`fix/471-native-dispatcher`), then open one protected PR. The four publication adapter files supersede the previous separate upload package; do not create a second duplicate PR. Preserve existing protection, App identity, environment restrictions, CI, and independent review. No migration or secrets are included. The SQL file is an owner-only template, not an automatically executed migration.

The native scheduled workflow is disabled by default. It uses a new schedule at minute 22 of every hour without modifying the existing audit workflow. It invokes existing `dispatchTick`, scoped `WorkerAutopilotMissionStore`, existing GEAS authorization reader, the reviewed recipe registry, publication fence, owner App token mechanism, and existing GitHub evidence verifier. It filters to current-source active receipt grants, bounds inventory to 100 eligible missions, quarantines expired leases with version CAS, and attempts at most one eligible claim per tick. Overflow or uncertain external publication stops execution rather than blindly retrying. A draft is never a merge or full verification.

## Evidence and activation gates

1. Complete full CI and independent protected review on this new PR. Test the new entry and its actual dependencies, including the positive publisher integration tests, on the exact candidate. Verify the merged main commit signature and main ruleset, including zero bypass actors, approvals, strict checks, signed commits. Do not enable if any check fails.
2. Confirm the repository's hosted-runner usage and Neon allowance actually remain within the $0 policy. Set repository variables `DIGITAL_ME_DISPATCHER_FREE_TIER_CONFIRMED=true` and `DIGITAL_ME_DISPATCHER_ENABLED=true` only after verifying the budget and approving live runtime. Leave both unset or false otherwise. Keep the existing `digital-me-publish` environment restrictions; if an approval is required, the job will not be unattended until an authorized governance solution is reviewed. Do not disable protections to force execution.
3. Run existing dispatcher credential preflight on the newly merged main. It must verify the same dedicated login, TLS, row-level security and grant-reader privileges. Existing secrets `DIGITAL_ME_DISPATCHER_DATABASE_URL` and `DIGITAL_ME_APP_PRIVATE_KEY` are used, never copied into source. The runtime uses its ordinary read token for PRs, checks, Actions and visible ruleset fields. GitHub may omit bypass actors from read-only callers. A separate `ruleset-attestation` job in an owner-governed `digital-me-ruleset-attest` environment reads the full ruleset with `DIGITAL_ME_RULESET_ATTEST_TOKEN` (a separately provisioned, narrowly repository-scoped credential able to see bypass actors). GitHub may require administrative write capability to expose that field: never give this credential to the dispatcher or publishing App, and do not widen existing App permissions. The attestation job makes only a fixed GET, passes nonsecret ruleset data bound to source SHA and run ID, and denies missing/nonempty bypass actors. The runtime checks the snapshot age (20 minutes maximum), live visible rules and `updated_at` on every ruleset read, denying drift or missing change marker. This is a bounded same-run snapshot, not a guarantee of atomic live bypass verification; confirm the API's change marker detects bypass-only changes before enabling unattended execution. If it cannot, keep disabled until a separately governed live attestation service is reviewed. Create the environment and credential only after explicit owner approval; no credential is provisioned by this package. The owner grant template uses PostgreSQL 16+ `pg_input_is_valid` to safely decode the stored JSON string.
4. Create a fresh owner-authenticated current-main mission using the existing `/glorifier fix` issue-comment admission on #471. Verify the admission receipt is `ADMITTED_BLOCKED`, and record the mission ID and exact current main SHA. Stale missions must not be reused. The scoped dispatcher cannot insert missions or issue grants.
5. After explicit owner grant authorization, use the adjacent owner-only SQL template with that exact mission ID and base SHA (psql variables) against the existing authorized Neon schema-owner connection; never use the dispatcher login for this. It creates a single, two-hour, revocable, zero-dollar receipt-repair grant with no merge, deployment or general authority. The template does not verify GitHub main itself; independently verify signed current main before executing. Zero rows inserted means no newly issued grant. Never use a broad wildcard or renew a revoked grant automatically.
6. Observe the next native scheduled run or owner-triggered `workflow_dispatch` from main. Look for a durable `SIGNED_DRAFT_VERIFIED` result, exact App-signed commit, matching two-file manifest, actual CI startup, and persistent mission receipt. Independently verify and review the resulting PR and perform protected merge only after all requirements pass. Keep #471 open until all acceptance gates are proven. No native demonstration is claimed by this package.

## PR #1118 review corrections

The follow-up hardens the workflow contract against duplicate schedules and misplaced secrets, removes unsafe objective casts from the scheduler inventory, and explicitly decodes owner grant objectives. Local tests are not proof of live ruleset credential access or PostgreSQL execution.

## Test status and limitations

Local Node 22 focused checks: 19/19 passed (publication fence, negative publisher tests, scoped App transport with mocked HTTP, scheduler orchestration with mocked adapters, and workflow source contracts). The new module was first tested before implementation and failed because it was absent. Syntax checks for the entry and transport passed. The exact existing receipt-recipe source was verified by Git blob `317e08be7ff8979c1c27f823418487f4e00fc0dc`. The full repository was not cloneable in the local environment; actual Node 24 CI, PostgreSQL integration, positive publisher tests using actual source preimages, real ruleset reads, live App publication, real scheduled run, Windows execution, and owner grant issuance are **unverified**. Worktrees provide separate clean candidate checkouts, not hostile-code sandboxing. The scheduled runtime is restricted to the reviewed deterministic receipt recipe and does not execute arbitrary agent-supplied code. Current-source mission admission and grants still require an owner-authorized initial action. No live spending, merges, credentials, or production data changes were made. This is a candidate for review, not a verified release.
