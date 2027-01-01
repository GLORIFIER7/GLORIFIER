# Digital Me: how a mission runs, stops and recovers

This describes the owner lane of the governed mission scheduler (`.github/workflows/digital-me-dispatcher-scheduler.yml`). It activates nothing. Every mission still needs the Founder's admission and grant, the publication approval, an independent review and the protected merge. Spending stays at $0.

## Who does what

| Step | By itself | Needs a person |
|---|---|---|
| Admission | Checks the comment, the issue and signed main | Founder comments `/glorifier fix` on #471 |
| Grant | Reads it and checks mission, main SHA, repair, expiry and revocation | Schema owner runs the grant template in the database |
| Finding the mission | Every scheduler run. The schedule asks for one an hour, GitHub delivers one every 3 to 11 hours; a push to main also starts one | |
| Proof | Failing test first, then the repair, twice, in clean checkouts without credentials | |
| Publication | App-signed branch, commit and draft, each behind a fresh grant check | Reviewer clears `digital-me-publication-approval` |
| Review and merge | | The independent reviewer or the Founder approves the exact head, then the Founder merges |
| Receipt | Next scheduler run re-verifies the merge and completes the mission | |

A mission and its grant belong to one main SHA. When main moves first, the mission is retired with a receipt and has to be admitted again.

So hold merges to main from the admission until the draft is open. The 41 scheduled runs from 2026-12-19 to 2026-12-29 came 2.8 to 10.8 hours apart, 6 at the median. A two-hour grant would have met a scheduled run about one time in three, which is why the template now gives 24 hours. The Founder can also start a run with **Run workflow** on the scheduler's page.

## When a run is cut off

**Switched off in production today.** Until the opt-in under "Activation boundary" is authorized, the scheduler reports `INTERRUPTION_RECOVERY_NOT_AUTHORIZED`, and a mission that is cut off stays in `reconciliation-required` for a person. Nothing is repeated, and a mission that is not cut off finishes as usual. What follows is what happens once it is authorized.

The dispatcher records its publication intent in the ledger before its first outside write. The next scheduler run settles a stopped mission from that record and from what GitHub shows. It reads GitHub and never repeats a write whose effect is there.

| Where the run stopped | What the next run does | Report counter |
|---|---|---|
| Before the intent | Puts the mission back in the queue | `interrupted.retryable` |
| After the intent, nothing or a part published | Waits 10 minutes from the intent, then queues it; publication continues from the existing branch or commit | `settling`, then `retryable` |
| After the draft was created and its CI started | Adopts that draft | `adopted` |
| GitHub is unreachable, or shows anything that is not exactly this mission's work | Leaves the mission quarantined, unchanged | `unresolved` |
| On the second attempt | Ends the mission as `RETRY_LIMIT_REACHED` | `exhausted` |

A database connection that drops never crashes a run. If it drops while a mission is being looked up, claimed or published, the run ends with a classified failure and exit code 1, and the next run starts from the ledger. If it drops during interruption recovery or stale-mission invalidation, that step reports itself as `INCOMPLETE` and the run goes on with a new connection.

At most ten missions are settled per run, starting at a different one each time; the rest are counted as `deferred`. Codex-scoped missions are not touched by this lane.

To cancel a mission, revoke its grant (the statement is at the end of the grant template) or close its draft without merging. A closed draft ends the mission as `DRAFT_CLOSED_UNMERGED`. If main moves while the draft waits, its branch may be updated from main; the receipt then names both the App's commit and the updated head that was reviewed and merged.

## Whose approval the receipt accepts

The receipt needs the six required checks and one of these on the exact head that was merged:

- the Founder's own approval, whoever merged it, or
- the independent reviewer's approval, when the Founder's own account merged it. The receipt then names both, as `reviewerId` and `mergedById`.

If the Founder's last review asks for changes, there is no receipt, whoever else approved. Codex-scoped receipts still need the Founder's own approval, which the database enforces. Both identities are fixed in `digital-me/src/merge-approval.mjs`.

A refused receipt changes nothing and is tried again on every run. The report counts it under `reconciliation.rejections`:

| Reason | Meaning |
|---|---|
| `MERGE_APPROVAL_NOT_PROVEN` | No approval as described above |
| `MERGE_CHECKS_NOT_PROVEN` | A required check is missing, failed, or finished outside the time between the last commit and the merge |
| `MERGED_SOURCE_CHANGED` | Main no longer holds the repaired files as they were merged, so change them only after the receipt is written |
| `RECEIPT_EVIDENCE_DENIED` | Any other proof is missing or unreadable |

## The reviewed repair list

The scheduler can only publish repairs in `digital-me/src/dispatcher-recipe-catalog.mjs`. It went idle on 2026-12-14 because all three were applied. A new repair is now one diff plus one entry:

1. Put a plain unified diff in `digital-me/repairs/<id>.patch`. It may edit existing `digital-me/src` modules and `digital-me/test` files, and must add the tests that fail without it.
2. Add the entry to `reviewedRepairs` in the catalog, with the names of those tests.
3. Run `node --test digital-me/test/dispatcher-patch-recipe.test.mjs`. It proves the entry on the current source: the named tests fail, then pass.

The diff applies wherever its exact lines occur once, so unrelated merges do not retire it. A changed, repeated or half-applied place is refused. An entry cannot name a command, a model or a service, so no repair here needs paid inference; a proposal that needs a model has no recipe and is refused.

The scheduler does not find new defects by itself. Something, or someone, has to write the diff and get it reviewed.

## Waiting now: `scheduler-database-reason`

- **Why:** when the database drops, hangs or answers too slowly, or its name cannot be looked up for a moment, the public log says only `unexpected`. With the repair it says `CONNECTION_LOST`, `CONNECT_TIMEOUT`, `QUERY_TIMEOUT` or `EAI_AGAIN`, and still never prints message text.
- **Touches:** `digital-me/src/dispatcher-failure-reason.mjs` and `digital-me/test/dispatcher-failure-reason.test.mjs`, through one branch, one signed commit and one draft pull request. No deployment, secret, migration, spending or merge.
- **Leave it to the scheduler:** applying the diff by hand ends the mission before it starts. That happened to `scheduler-refusal-reason`, which was merged by hand in #1626.
- **Grant template:** [DIGITAL-ME-REVIEWED-REPAIR-owner-grant.sql](DIGITAL-ME-REVIEWED-REPAIR-owner-grant.sql), one mission, 24 hours, revocable. Do not run it without the Founder's explicit approval of this mission.

## Evidence

`node --import tsx/esm --test digital-me/acceptance/lifecycle.acceptance.mjs` runs the unmodified scheduler entry in its own process against a private PostgreSQL 16 ledger built from the repository's migrations and grants. It kills the run around every ledger write and every outside write, and also covers a ledger crash, two publishers at once, an unreachable GitHub, a foreign branch, revocation, a moved main and a closed draft. `digital-me/acceptance/receipt.acceptance.mjs` does the same for who may approve and merge. Both need the PostgreSQL 16 server binaries (`ACCEPTANCE_PG_BIN` can name their directory) and skip themselves without them.

That is **local** evidence. The ledger is real. GitHub, its signatures, its checks, the App key and the reviewers are stand-ins, and the dispatcher's database roles are rebuilt from the migrations rather than copied from production. A live run needs its own evidence.

**Production**, one mission on 2026-12-31: the Founder admitted it, its one-mission grant was issued, scheduled run [52990589607](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/52990589607) found it, and after the reviewer's publication approval the same run opened [#1667](https://github.com/GLORIFIER7/GLORIFIER/pull/1667) as an App-signed draft. It was merged as `7fb45b6` with the reviewer's approval and the six required checks. Its receipt was refused on every run since, because only the Founder's own approval counted then.

## Not built: for the Founder to decide

- **Running the acceptance suite in CI.** It needs a PostgreSQL service in a workflow, which is an owner-controlled file.
- **A standing policy,** under which the scheduler would admit listed repairs without a comment and a grant for each. It needs a migration, a workflow change and a Founder decision on scope, expiry and a daily limit. The broader activation hold on #471 stays in place.

## Activation boundary

The new interruption-recovery path is disabled by default. Merging the source does not permit it to read or settle historical mission rows. The isolated acceptance harness supplies an exact-source opt-in; existing production workflows deliberately do not. Future activation requires a separately reviewed and Founder-authorized protected workflow, exact signed revision, scoped recovery authorization, durable acceptance evidence and verified zero-cost capacity. Existing lease quarantine and prior scheduler behavior are unchanged.
