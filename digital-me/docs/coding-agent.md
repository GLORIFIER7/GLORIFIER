# GLORIFIER GitHub coding agent — phase 1

Retain the existing owner-controlled Digital Me GitHub App (5876036) as the sole repository-write identity. This additive phase implements read-only, owner-bound command intake through GitHub Actions; it is not a new registered GitHub App, model integration, or autonomous coder.

On an open issue or PR, the owner can use an exact comment `/glorifier plan`, `/glorifier explain`, or `/glorifier fix`; `/glorifier review` applies only to a PR. The workflow revalidates the command and target using read-only GitHub API calls, checks that signed main still matches the event snapshot, rejects edited/deleted comments and closed targets, and pins same-repository PR heads targeting main. It emits deterministic evidence in the job summary without copying the comment body, invoking inference, fetching PR code, or writing to GitHub. Fork PRs are deliberately unsupported in this phase. Evidence is a point-in-time observation, not a durable lease or permission to execute. Revalidate again immediately before any future execution. Reruns by a different triggering actor are denied. Identical comment IDs map to identical proposal IDs; durable deduplication is required before any execution consumer is enabled. Reruns may emit the same proposal again.

Install only via an App-signed, reviewed PR; verify the issue_comment workflow is allowed by repository Actions policy. No App key is needed for this phase. Validate an owner command and a denied non-owner command after merging. Preserve signed commits, required CI, independent review, and the zero-budget constraint.

The commands `fix`, `plan` and `explain` on an issue of the owner can also start
[the coding agent](../../docs/architecture/coding-agent.md), when the owner has switched it on.

## Subsequent acceptance gates (not implemented here)

1. Attach proposals to the existing GEAS mission ledger using an atomic unique comment-ID constraint, authorization recheck, source-SHA pinning, cancellation and lease/retry limits.
2. Route repository inspection, architecture planning, diff generation and review through the existing provider-neutral agent harness; free-tier or explicitly funded execution only. Never assume a consumer chat subscription grants API credits. Fail closed when provider access is unavailable.
3. Validate generated patches in disposable isolated runners with no signing keys, production credentials or unrestricted network. Add failing regression tests before fixes; run focused and full required checks. Treat issue content, source files, test output and model responses as untrusted input.
4. Publish only approved, bounded changes via Digital Me's existing scoped App token, expected-head checks and GitHub-signed commits. Read back signature and signer. Independent eligible review, protected checks, and human high-risk decisions remain mandatory. Never self-approve.
5. Add authenticated webhook intake only if needed; verify raw-body signatures, installation and repository scope, replay protection and durable idempotency. Use GitHub events for CI triage without creating unbounded repair loops.
6. Prove end-to-end against an isolated harmless issue; no deployment, paid calls, secret mutation or repository-wide verification claims from phase 1.

## Collaborator registry (phase 1 of the multi-AI capability map)

`digital-me/src/agent-capabilities.mjs` lists the AI collaborators Digital Me can route a `/glorifier` intent to: Claude, Codex, GPT, Gemini and Nemotron (source-integrated adapters or workflows), GitHub Copilot (not integrated; never selected), Devin (advisory Devin Review links only, per #1070), and Neon (mission ledger store, not an AI). Every entry has `writeAuthority: 'none'` and starts as `NOT VERIFIED`; Digital Me App 5876036 remains the only write identity.

`selectCollaborators(intent, observations)` returns a routing proposal only. A collaborator is eligible only when it supports the intent, is source-integrated, and the caller supplies an own-property observation whose own fields are `credentialConfigured: true`, `paidInferenceRequired: false` and `evidence: 'VERIFIED'`. Missing or partial observations fail closed with a specific denial reason. Execution, paid inference, approval and merge are always `false`.

An owner `/glorifier review` can now include an optional Devin Review link in the target summary. Both repositories must explicitly be public in the authenticated GitHub pull request response. The internal `devinReviewLink(request, readback)` helper requires the current GitHub readback as its second argument. Missing visibility or mismatched repository, number or head returns null. The fixed URL `https://devinreview.com/GLORIFIER7/GLORIFIER/pull/<number>` follows the PR. Recheck `headSha` before using any finding and independently reproduce it. The link carries no credentials, makes no request to Devin and cannot approve a PR.

Next gates: feed observations from provider discovery and live inference verification, attach routing proposals to the mission ledger, and route through the specialist council. Each needs its own reviewed PR and evidence.

## Scoped provider-instance routing (offline proposal)

`selectScopedCollaborators(intent, expectedScope, observations)` extends the existing
registry without changing `selectCollaborators` or enabling a provider. Use opaque
requester, mission, execution-environment and workspace IDs plus the exact 40-character
source revision as the expected scope. Every observation must repeat this scope,
identify one collaborator and provider instance, name the exact intent, and carry
native capability evidence, credential-readiness and zero-additional-cost flags,
a verification state and a 64-character receipt digest. The receipt identifier is not
itself proof: a future caller must authenticate and freshness-check each observation
against its independently verified receipt and mission authorization. Never pass
provider credentials, prompts, native session tokens or arbitrary command strings.

The function rejects mixed scopes, duplicate instance IDs or receipt digests, malformed or over-limit
batches, and accessor/proxy input. Unknown, unsupported, unverified, non-zero-budget
or non-integrated instances cannot be selected. Output is a deterministic, immutable
routing proposal with no execution, repository-write, credential-access, payment,
deployment, approval or merge authority. Its scope must be checked again before any
future action. No dispatcher invokes it yet; existing callers remain unchanged.
See [T3 Code capability adoption](../../docs/architecture/t3code-capability-adoption.md)
for provenance and the next integration gates.

## Reading scheduler evidence

Use the [unattended operation runbook](../../docs/operations/DIGITAL-ME-UNATTENDED-OPERATION.md)
for owner admission, grants and approvals. A routine tick has no App key and does
not claim a repair. Its dispatcher can report `IDLE` while `eligibleMissions`
is positive. Read the new `handoff` object alongside `outcome`.

| Handoff status | Meaning |
| --- | --- |
| `PUBLICATION_APPROVAL_REQUIRED` | A routine tick requests the separate approval job. Check this run in Actions before starting another. |
| `NO_ELIGIBLE_MISSION` | No grant-filtered candidate was found. Inspect `grantPlan` for the missing prerequisite. |
| `PUBLISH_JOB` | This is the separate publication job. Check its result and independent readback. |
| `TICK_FAILED` | The tick failed. No new approval request is emitted. |

Only the first status emits `publication_required=true`. The handoff cannot
prove a claim, approval or publication. The publish job must check current
signed main, grant, revocation, remaining lease and independent approval.

### Local proof and recovery limits

The four reviewed recipe paths share `repair-test-process.mjs`. It runs the
Node TAP tests without a shell, passes only `CI=true`, and keeps each recipe's
timeout and per-stream byte limits. POSIX runners use a dedicated process
group. A failed start, timeout, output overflow, a leaked group after test exit, or a
signal invalidates the proof. Windows only stops the direct child. Separate sessions,
abrupt supervisor death, filesystem access and network egress still need
independent host containment. Only use reviewed inputs on disposable checkouts.

Interrupted recovery requires the exact-source opt-in documented in the
runbook. Inconsistent current-attempt receipts leave a mission unresolved.
Recovery compares the fresh scope and lease before writing. It counts a saved
transition only when the returned version, state, receipt and evidence agree.
If the acknowledgement is uncertain, inspect the durable row before proceeding.

Run `npm run test:digital-me` from a clean checkout of the proposed revision.
Some tests compare paths with committed Git objects. The local PostgreSQL
acceptance suite also needs matching server and `psql` executables in
`ACCEPTANCE_PG_BIN`. GitHub, signatures, approval and CI in that suite are
simulated. It cannot certify unattended live execution.
