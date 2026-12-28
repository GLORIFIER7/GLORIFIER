# Deciding an approval request

A task on a high-risk connection waits for the owner. The request was stored, but nothing could
decide it, so the task waited for good.

- `GET /api/connections/approvals` lists the open requests. Owner only.
- `POST /api/connections/approvals/:id/decision` with `{ "decision": "approved" }` or
  `{ "decision": "rejected" }` decides one. Owner only.

The Connections screen shows the same requests with **Approve and run** and **Reject**.

Approving runs the waiting task once and answers with its real outcome. Two taps start one run.
Rejecting ends the task and runs nothing. The connection must still be authorized when the owner
approves. If the server stops between the approval and the run, the owner can approve again after a
minute. A request without a task only records the decision.

The decision and its audit event are written in one statement, with the signed-in owner as
`decided_by`. The request body cannot name someone else.
