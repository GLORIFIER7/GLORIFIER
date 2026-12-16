# Paperclip workforce-orchestration assessment and GLORIFIER adoption boundary

**Status:** Selective native adoption. Pure contracts and tests implemented; not wired into the live runtime; not deployed. **NOT VERIFIED** in any deployed environment.
**Tracking issue:** [#1033](https://github.com/GLORIFIER7/GLORIFIER/issues/1033). Related to [#471](https://github.com/GLORIFIER7/GLORIFIER/issues/471); this work does not close or certify #471.
**Assessment date:** 2026-12-16 (UTC).
**GLORIFIER baseline:** `main` at `1dc9335798a731ab4b2c3cd3289a9d419966045c`.
**Upstream baseline:** `paperclipai/paperclip` `master` at `87f03e6f657f91c5c865fbbee8366e9046a443fa` (committed 2026-12-16T01:11:14-06:00).

## Decision

Adopt Paperclip's useful workforce patterns as native GLORIFIER contracts over the authorities GLORIFIER already has. Do **not** install Paperclip, add its packages, run its server or CLI, migrate to pnpm, add its database, or enroll external agents.

GEAS remains the authority for identity, policy and approvals. The Autopilot mission ledger remains the source of work state. The agent control plane remains the source of agent lifecycle, capabilities and data scopes. Paperclip is a reference design, not a second control plane. This follows the precedent in [`ruflo-capability-adoption.md`](./ruflo-capability-adoption.md) and [`eddi-agent-workforce-adoption.md`](./eddi-agent-workforce-adoption.md).

## Source, license and provenance

- Repository: `https://github.com/paperclipai/paperclip`, default branch `master`, pinned to `87f03e6f657f91c5c865fbbee8366e9046a443fa`.
- License: MIT, "Copyright (c) 2025 Paperclip AI". `LICENSE` blob `a63594a5150d0ae00c3ddc36b61fa8f708c3ca8c`, the same blob recorded in #1033 on 2026-11-24.
- Files read at the pinned commit: `README.md` (blob `c08be4a02ebc46fbd759f2c11d593db3decc24dc`), `LICENSE`, root `package.json` (blob `faa0bd1698684dbf4922aaa4e23248636d892738`). They were read as data with `git show`; nothing was installed, built or executed.
- **No upstream code was copied or adapted.** Every line in this change was written for GLORIFIER from the patterns described in the README. No dependency was added, so no dependency audit is required for this change. If a later change copies or adapts upstream code, pin the exact file blobs, keep the MIT notice, and complete the dependency and supply-chain review first.

## Overlap and gap matrix

The README describes four pillars (task manager, org chart, agent training, agentic OS) and features such as goal alignment, heartbeats, budgets, governance, org chart, skills and routines. Each pattern was mapped to the existing GLORIFIER module before any code was written.

| Paperclip pattern | Existing GLORIFIER component | Gap found at the baseline | Change in this PR |
|---|---|---|---|
| Goal alignment and goal ancestry | Autopilot missions (`src/lib/autopilot-mission-control.ts`) | Missions carry no goal, parent goal, role, escalation owner or accountable human. | `resolveGoalAncestry` and `planWorkforceDelegation` in `src/lib/workforce-orchestration.ts`: tenant-bound ancestry (depth ≤ 8, no cycles, strict ISO dates), accountable principal from the goal that must not be a registered agent, human escalation owner. |
| Org chart, roles, reporting lines | Specialist Council (`src/lib/ai/specialist-council.ts`), agent control plane | No delegation record; nothing stops a high-"rank" agent from handing out capabilities it lacks. | Delegation can only narrow: the delegator agent and the assignee must both hold every delegated capability in the control plane. `rank` is accepted for display and never consulted. An assignment has `grantsPermissions: false`. |
| Atomic checkout, durable task ownership | Mission ledger: leases, versions, idempotency, recovery (`claimNext`, `renewLease`, `recoverExpired`) | Ledger already prevents double claims (covered by existing tests). Claims do not re-check agent lifecycle; an irreversible step could be approved by the worker that claims it. | `admitWorkforceClaim` re-reads lifecycle, tenant scope and capabilities at claim time and admits a dependent assignment only when every prerequisite has verified evidence. `checkWorkforceEffect` checks lease owner, lease expiry, exact version and effect key; it is a fence only when evaluated inside the ledger's own compare-and-set that records the key. `claimAutopilotMissionStep` now rejects approval of an irreversible step by the lease holder, by the AI CEO requester identity or by any registered control-plane agent (`self-approval-denied`), and rejects future-dated approvals. Binding approvals to an authenticated human principal is a separate change. |
| Pause, reassign, stop | Agent control plane (`src/lib/governance/agent-control-plane.ts`) | Only `quarantineAgent` existed. A revoked agent could be re-registered as active, and quarantine could overwrite a revocation. | `pauseAgent` (active only), `resumeAgent` (paused only), `revokeAgent`. Pause and resume cannot lift a quarantine or activate a newly registered agent. Revocation is terminal: re-registration, pause, resume and quarantine of a revoked identity are refused. The quarantine route returns 409 for a revoked agent. |
| Heartbeats and scheduled wake-ups | Worker cron (`src/worker.ts` scheduled handler), daemon, mission `nextRunAt` | No due-work contract with bounded backoff, escalation and an idle state. | `planWorkforceWake`: only due work, exponential backoff capped at one hour (no policy may raise the cap), escalation after 5 consecutive failures, batch bound of 16, and `nextWakeAt: null` when nothing is pending, so no session is woken to stay warm. |
| Dashboard and live status | Autopilot status, observability | No workforce read model that keeps missing telemetry explicit. | `projectWorkforce`: one tenant per call (a mission snapshot from another tenant is shown as unknown), status from the ledger, heartbeat `fresh`/`stale`/`unknown` (future timestamps are not trusted), spend `unknown` unless reported, `verified` only when the mission is completed **and** `verificationState` is `verified`. |
| Budgets and cost control | `src/lib/ai/repository-provider-budget.ts`, provider policy | None found. Reservation happens before inference, in one transaction, and fails closed on exhausted, zero, invalid or unsafe limits (existing tests). Paid budget stays $0. | No change. |
| Approval gates, connections | GEAS, capability authorization, authenticated A2A/MCP | Server-side scope, risk and human approval already enforced by `authorizeAgentAction` and capability policy. | No change beyond the lifecycle and self-approval fixes above. |
| Skill Studio, evals, version history and restore | SkillHub (`src/lib/skillhub-registry.ts`) | Promotion had a boolean `contractTests` flag, not evaluation evidence bound to a version, no rollback target and no check on new permissions. | `evaluateSkillVersionRelease`: evaluation must match the candidate fingerprint, cover ≥ 3 distinct saved inputs (SHA-256 each; the floor cannot be lowered) with every case passing, carry an evidence reference; malformed evidence (non-object cases, non-string references, impossible dates) fails closed; the previous approved fingerprint is the rollback target and must differ from the candidate; new permissions need a non-empty permission review reference that differs from the evaluation evidence reference. The contract checks that the reference exists; it does not verify who performed the review, so the reviewer remains a GEAS/human-approval responsibility. Never authorizes install or execution. |
| Multi-organization | Tenant-scoped data scopes, requester-scoped missions | Workforce contracts needed explicit tenant binding. | Tenant binding uses the existing data-scope mechanism (`tenant:<id>`). |
| Bring-your-own agent adapters, external agent enrollment | A2A/MCP with conformance gates (#471) | Out of scope. | Not adopted. Any external adapter needs separate review and stays disabled by default. |

## What the new contracts do not do

- They are pure functions. They do not persist assignments, call providers, schedule jobs or render UI. Wiring them into the orchestrator, daemon and React application is a separate, reviewed step.
- They do not change GEAS policy, capability policy, provider budgets or the mission ledger schema. No database migration is included.
- An assignment, a projection row or a skill release decision never authorizes an action. Execution still goes through `authorizeAgentAction`, capability policy, GEAS and human approval.

## Tests (written before the implementation)

| Requirement from #1033 | Test |
|---|---|
| Tenant isolation | `workforce-orchestration.test.ts`: cross-tenant goal, parent and assignee rejected; projection drops other tenants |
| Delegation cannot elevate permissions | "organizational rank and delegation never elevate permissions" |
| Revoked/paused agents cannot claim | "paused and revoked agents can neither receive nor claim work…", "claim admission re-checks…", `agent-control-plane.test.ts` pause/resume/revoke tests |
| Concurrent claim and stale lease cannot duplicate effects | "stale leases, stale versions and replayed effects cannot apply a duplicate effect"; existing ledger tests for stale versions and lease recovery |
| Unknown costs and exhausted free quota deny inference | Existing `repository-provider-budget.test.ts` (exhausted minute/daily ceilings, invalid or unsafe limits); projection reports unknown spend as unknown |
| Unauthorized approval and replay denied | `autopilot-mission-control.test.ts`: "denies self-approval and future-dated approval…" (lease holder, AI CEO and registered agents); existing "blocks irreversible steps unless an explicit human approval is recorded" |
| Unknown telemetry remains unknown | "workforce projection reports unknown telemetry and spend as unknown…" |
| No completion without verified evidence | Same projection test (`completed-unverified` vs `verified`); existing "Autopilot only completes steps with evidence…" |
| Due work only, bounded backoff, cancellation, no warm-keeping | "scheduling wakes only for due work…" (invalid policies rejected) |
| Dependencies honoured | "claims wait until every prerequisite assignment has verified evidence" |
| Skill versions evaluated, rollback retained, no permission expansion | `skillhub-registry.test.ts`: "a skill version is releasable only when its own evaluation passed…" |

`package.json` and `.github/workflows` are protected paths for coding agents. Registering the new suite therefore needs the owner-controlled path. The proposed change is:

```diff
# package.json "scripts"
+    "test:workforce-orchestration": "node --import tsx/esm --test src/lib/workforce-orchestration.test.ts",

# .github/workflows/ci.yml, build job, next to the other Autopilot suites
+      - name: Test workforce orchestration contracts
+        run: npm run test:workforce-orchestration
```

Until then the new suite runs with `node --import tsx/esm --test src/lib/workforce-orchestration.test.ts`. The control-plane and SkillHub additions run inside their existing registered suites (`test:agent-control-plane`, `test:skillhub-registry`), and the self-approval test inside `test:autopilot-mission-control`.

## Remaining acceptance steps (owner and reviewer)

1. Register the new suite (diff above) through the owner-controlled path.
2. Required CI, CodeQL, Dependency Review and an independent required review on the exact PR head. Signed commits only; no branch-rule changes; no self-approval.
3. Wire the contracts into the orchestrator, daemon and UI in separately reviewed changes, each with its own tests.
4. Verify on an actual deployed release and authorized runtime before any "live" or "fully verified" claim. Keep any external adapter off until authenticated, scoped, replay-safe conformance is demonstrated.

## Non-goals (unchanged from #1033)

No Paperclip dependency, server or CLI; no pnpm migration; no parallel database; no duplicate scheduler; no external agent enrollment; no provider spend; no financial transaction; no credential disclosure; no automatic privileged merge or deployment.
