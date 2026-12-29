# Closing an Autopilot mission

A mission used to end only when every step completed. One that was blocked, or interrupted while it
ran, stayed in the queue for good: nothing could cancel it, settle it or report on it. This page
describes how the owner closes a mission and what the final report proves.

All routes need a verified owner. Reading a report also works for the internal service. Nothing here
starts, retries or approves execution.

| Route | What it does |
| --- | --- |
| `POST /api/autopilot/missions` | Queues a mission. The policy decision that admitted it is stored as `admission`. The same key with the same objective returns the stored mission (`200`, `duplicate: true`). The same key with other work is refused (`409`, `code: IDEMPOTENCY_KEY_REUSED`), and the screen then takes a new key. |
| `POST /api/autopilot/missions/:id/cancel` | Body `{ "reason": "..." }`. Stops the mission and takes the lease from its worker. |
| `POST /api/autopilot/missions/:id/reconcile` | Body `{ "decisions": [{ "stepId", "outcome", "evidenceRef", "note"? }] }`. Settles every step whose effect is unknown. `outcome` is `effect-confirmed` or `effect-absent`. |
| `GET /api/autopilot/missions/:id/report` | One report with a stage for each part of the chain, from the objective to the outcome. |
| `POST /api/autopilot/missions/:id/review` | Body `{ "decision": "accepted" or "rejected", "reportSha256": "...", "note"? }`. Records an independent decision on that exact report. |

The AI CEO screen has a **Missions** part that uses these routes: ask for a mission, open its report,
cancel it, settle interrupted steps and, for a second administrator, review it.

## Rules

- **Cancelling never claims that a running write did nothing.** The mission goes to
  `reconciliation-required` until the owner records what happened. A read-only step changed nothing,
  so a mission with only read-only work is cancelled at once.
- **Reconciling is the owner's statement.** It needs a reference for every step and never sets a step
  or a mission to `verified`. A mission is not retried or replayed; create a new one instead.
- **A closed mission gets one receipt** in the provenance chain, bound to the SHA-256 of its record.
  If the process stops before the receipt is written, the next start writes it. Missions closed
  before admission decisions were recorded keep their history as it was.
- **A review comes from outside the mission.** The requester, the approver, whoever closed it, the AI
  CEO and every registered agent are refused. With a single owner account, the review of that
  owner's own missions stays missing until a second administrator signs in and reviews them.
- **Digital Me missions are refused here.** They keep their own grants and signed receipts.
- **A system failure that repeats** joins its open observation mission. It opens a new one only after
  the earlier one is closed.

## Reading the report

`endToEndComplete` is true only when the mission is closed and every stage is `complete` or
`not-needed`. `outstanding` names the stages that are not. The report lists its own limits: a second
read of the source is not proof of a merge or a deployment, and a receipt shows that the record has
not changed, not that its claims are true.
