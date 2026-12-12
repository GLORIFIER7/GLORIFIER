# Digital Me: first complete governed mission

Status record and Founder runbook, prepared 2026-12-12 against signed main `e0a0308f00bc66dede385af74e2e680e46a36224`. Every Founder step below works from a phone: the GitHub web UI and the Neon SQL Editor. Nothing here enables anything by itself.

## 1. Why Digital Me has not completed a mission (root causes, with evidence)

| # | Root cause | Evidence (2026-12-12) |
|---|---|---|
| R1 | The mission scheduler is switched off. | `digital-me-dispatcher-scheduler.yml` state `disabled_manually`; last run 2026-12-09 12:56Z failed with the then-opaque `DISPATCHER_RUNTIME_DENIED` while Neon was full. Neon was cleaned to ~655/1024 MB on 2026-12-12 and the failure reason is now printed (PRs #1398, #1401). |
| R2 | Mission intake is switched off. | Every `/glorifier` owner command run since 2026-12-06 shows `intake=success`, `admit=skipped`, which matches `DIGITAL_ME_ADMISSION_ENABLED` not being `true` (repository variables are not readable from this session, so this is inferred). No mission can enter the ledger. |
| R3 | When it last ran, the dispatcher had no authorizable work, and said so misleadingly. | 2026-12-09 00:50Z tick: `eligibleMissions:0`, both owner-lane recipes `already-applied`. The owner grant template and standing policy can only name `dispatcher-receipt-limit`, which is already merged, so the owner lane is exhausted. The grant plan then reported `NO_REPAIR_REQUIRED` even when a reviewed repair was pending (fixed by this change: `AGENT_PROPOSAL_REQUIRED`). |
| R4 | The one pending reviewed repair is reserved for a Codex lane that Codex cannot trigger. | `scheduler-evidence-exact-name` is `repair-required` on main (local run: baseline pass, regression reproduced, repair passes, independent re-verification passes, digest `d56fa5ae71e7e3f0a75135adc6a3647f01f88d9e3baf724433e40d7697e7dead`). Authorization requires a Codex standing scope, which requires a PR authored by `chatgpt-codex-connector[bot]` plus a comment from that bot whose body is exactly `/glorifier propose <head>`. Codex has authored 0 PRs here, and its comments are templated review summaries. |
| R5 | The Codex standing scope could not be issued in time even with a Codex comment. | The grant reader only covers missions created after the policy starts, but the scope must name a mission that exists only after admission. `DIGITAL-ME-FIRST-MISSION-codex-scope.sql` opens the window at that mission's admission instead (tested on PostgreSQL 16). |
| R6 | The last lifecycle step for the Codex lane had no runner. | `codex-neon-receipt-verifier.mjs` had no entry point or workflow. This change adds `digital-me/src/codex-receipt-verifier-entry.mjs`; the workflow is a protected file and is supplied separately for Founder upload. |

The publication identity is already in place and needs no new App: the dispatcher publishes through App 5876036 with the key in `DIGITAL_ME_APP_PRIVATE_KEY`, reads back GitHub's signature verification, and opens drafts only (80 App-authored PRs exist, the latest owner-dispatched ones merged 2026-12-08).

## 2. Two ways to run the first mission

- **Owner lane (recommended).** Needs the separate draft PR "Founder decision: let a Founder-issued mission grant use the pending reviewed recipe". That PR removes the Codex-only reservation for a mission-specific Founder grant only; standing policies stay restricted. Every other control is unchanged: your own command, a per-mission two-hour $0 grant you issue, the digest-pinned recipe, red/green tests, an App-signed draft, your approving review, protected CI, and the scheduler's own merge reconciliation.
- **Codex lane (as originally designed).** Works without that decision, but needs a Codex-authored PR and an exact-text comment from the Codex bot (R4), the 20261204/20261205 migrations live, and the receipt verifier workflow and login for the final step. Not verified that Codex can produce the comment.

## 3. Owner lane steps (after the decision PR is merged)

Keep main still from step 3 until step 5 shows the signed draft. Any merge to main in that window strands the mission, because it is pinned to one exact main SHA.

1. **Prerequisite: isolate the App key (Founder decision, 2026-12-12).** Do not issue a grant until these are in place and independently verified:
   - Each workflow job that reads `DIGITAL_ME_APP_PRIVATE_KEY` names `environment: digital-me-publish`. Four jobs did not on 2026-12-12: `digital-me` in `digital-me.yml`, `publish` in `digital-me-publish-reviewer-v3.yml`, `review-preflight` in `digital-me-review-preflight.yml`, and `publish` in `digital-me-publish-frontend-repair.yml`.
   - The key exists only as an environment secret of `digital-me-publish` (deployment branches: `main` only), with the repository secret deleted and the old App key revoked.
   - `digital-me-publish` requires a reviewer. Every scheduler and daily-audit run then waits for that approval.
   - An independent verifier (for example Dot) confirms these settings read-only and records the result on #1034.
   The mission admitted at `ff72a26` on 2026-12-12 was left without a grant and lapsed when main moved; re-admit with a new `/glorifier fix` after the prerequisite.
2. **Switches** (Settings → Secrets and variables → Actions → Variables): set `DIGITAL_ME_ADMISSION_ENABLED` = `true`. Confirm `DIGITAL_ME_DISPATCHER_ENABLED` and `DIGITAL_ME_DISPATCHER_FREE_TIER_CONFIRMED` are still `true`. Then Actions → "GLORIFIER Digital Me — governed mission scheduler" → Enable workflow.
3. **Command.** Comment exactly `/glorifier fix` on issue #471. Expect the coding-intake run to show `admit` succeeded with `ADMITTED_BLOCKED`. Note the main SHA it ran at.
4. **Grant.** An authorized Neon schema owner, in the Neon SQL Editor (database `glorifier`, schema-owner role), runs `DIGITAL-ME-FIRST-MISSION-owner-grant.sql` with that SHA pasted in. Exactly one returned row means one grant was issued.
5. **Run.** Actions → scheduler → Run workflow on `main`. Expect a log line with `"status":"SIGNED_DRAFT_VERIFIED"` and a new draft PR by `glorifier-digital-me[bot]` on branch `digital-me/repair-…` changing only `scripts/governed-repair-intake.mjs` and its test.
6. **Review and merge.** Wait for required CI. The completion check requires your approval as GLORIFIER7 on that exact head, but your approval does not replace independent review: a second reviewer also approves that exact head. Then merge without changing the branch.
7. **Verified outcome.** The next scheduled tick (minute 22) re-reads the merge, re-runs the recipe's tests on the new main, and records the mission's completion receipt (`reconciliation.reconciled: 1`).

Stop rules: any `DENIED`, `RECONCILIATION_REQUIRED`, `STALE_SIGNED_MAIN` or a failed check ends the attempt; nothing retries automatically. Revoke this mission's grant with the statement at the end of the grant file, which names the mission and SHA.

## 4. Codex lane steps

1. Neon SQL Editor, read-only check: `SELECT column_name FROM information_schema.columns WHERE table_name = 'digital_me_standing_repair_policy' AND column_name = 'codex_scope';` One row means migration 20261204 is live. If not, the 20261204/20261205 activation in `ISSUE-471-dispatcher-activation.md` is a separate Founder decision.
2. Variables: `DIGITAL_ME_ADMISSION_ENABLED` = `true`, `DIGITAL_ME_AGENT_INTAKE_ENABLED` = `true`, `DIGITAL_ME_AGENT_ALLOWED_BOT_IDS` = `199175422`. Enable the scheduler workflow.
3. Ask Codex, from a fresh branch of current main, to run this from the repository root, commit the two changed files as exactly one commit, and open a PR to main:
   ```
   node --input-type=module -e "import {readFileSync,writeFileSync} from 'node:fs';import {recipePaths,deriveRepair} from './digital-me/src/dispatcher-scheduler-evidence-recipe.mjs';const m=deriveRepair(recipePaths.map(p=>readFileSync(p)));for(const c of m.changes)writeFileSync(c.path,Buffer.from(c.contents,'base64'));console.log(m.digest)"
   ```
   It must print `d56fa5ae71e7e3f0a75135adc6a3647f01f88d9e3baf724433e40d7697e7dead`.
4. The Codex bot must then comment on that PR with exactly `/glorifier propose <full head SHA>` and nothing else. Expect `admit-agent` to succeed.
5. Run `DIGITAL-ME-FIRST-MISSION-codex-scope.sql` with the PR number. One returned row is success.
6. Run the scheduler. Then review and merge the App draft as in owner-lane step 6.
7. Final receipt: upload the supplied `digital-me-codex-receipt-verifier.yml`, create the `digital-me-receipt-verifier` environment, the `digital_me_receipt_verifier_login` Neon login and the `DIGITAL_ME_RECEIPT_VERIFIER_DATABASE_URL` secret, then run it with the mission ID.

## 5. What this proves, and what it does not

One completed run demonstrates: an owner-authorized mission, GEAS grant authorization, execution in an isolated worktree, failing-then-passing tests, App-signed publication with signature read-back, protected CI, independent review, integration, re-verification on the merged main, and a durable receipt. It does not demonstrate unattended discovery of new problems, recovery from representative failures, or sustained operation; those stay open under #471/#1034. A local rehearsal of steps 3–5 against a PostgreSQL 16 ledger built from these migrations reached `SIGNED_DRAFT_VERIFIED` with the real store, grant reader, authorization adapter, dispatcher and recipe; GitHub reads and the App publisher were simulated, so that rehearsal is **not** production evidence.
