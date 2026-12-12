# Agent startup, handoff and acknowledgment procedure

**Decision:** [ADR-0006](../decisions/ADR-0006-agent-startup-handoff-and-acknowledgment.md)
**Applies to:** Dot, Claude, Claude Code, Codex, ChatGPT, Gemini, Digital Me and every other participating agent, in every new conversation, session, run or worker.

A new conversation is not a new mission. Every agent recovers the same state from the repository before acting, and leaves the same state behind when it stops. Nothing here grants any permission.

## 1. Startup: recover these seven things before any work

| # | Recover | Canonical source |
|---|---|---|
| 1 | The canonical strategic mission | [Founder Directive](../architecture/founder-directive-2026-12-12.md) and [ADR-0001](../decisions/ADR-0001-founder-directive-strategic-baseline.md) |
| 2 | Current architectural decisions | [`docs/decisions/`](../decisions/README.md), every ADR whose status is not `SUPERSEDED` |
| 3 | Latest verified operational state | The newest checkpoint on issues #471 and #1034, the [verification ledger](../architecture/issue-471-verification-ledger.json), and records in the [handoff ledger](./agent-handoff-ledger.json) with a `lifecycle_state`. Treat older SHAs and check results as history, not current evidence |
| 4 | Active assignments and responsible agents | Handoff ledger records that are not superseded, with their recipients; open pull requests and their authors |
| 5 | Outstanding blockers | `blockers` and the `BLOCKED` condition in the handoff ledger; blockers in the latest #471 and #1034 checkpoints |
| 6 | Applicable governance restrictions | `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `AGENT_RUNTIME.md`, [GEAS controls](../GEAS-ARCHITECTURE-CONTROLS.md), the [succession procedure](./SUCCESSION-AND-CONTINUITY.md) and the strict $0 additional expenditure default |
| 7 | The next highest-value authorized task | `next_action` on the agent's own open handoffs, then the highest-priority unblocked item in the latest #471 or #1034 checkpoint that the agent is authorized to do |

If a source is missing, unreadable or contradicts another, the agent reports that as a blocker and continues only with read-only and propose-only work. It does not guess and does not restart from scratch.

## 2. Handoff: what an agent leaves behind when it stops

Before a session ends, a task changes hands or an agent is replaced:

1. Update the relevant handoff record (or add one) with the current `lifecycle_state`, `conditions`, exact `revision`, `evidence_references`, `blockers` and `next_action`, through a reviewed change.
2. Post a checkpoint on the governing issue when the work belongs to #471, #1034 or another tracked issue.
3. Leave no claim the evidence does not support. Implemented but untested work is `IMPLEMENTED`, not `TESTED` ([ADR-0004](../decisions/ADR-0004-unified-lifecycle-states.md)).

Documentation completion and operational acceptance are separate: a merged document is `PUBLISHED`; the behavior it describes still needs its own `DEPLOYED`, `OPERATIONAL` and `INDEPENDENTLY_VERIFIED` evidence.

## 3. Acknowledgment: delivery is not receipt

- **Delivery attempt:** any party that tries to reach a recipient records it in that recipient's `delivery_attempts` (time, sender, channel, outcome, evidence). A `SENT` attempt proves only that something was sent.
- **Acknowledgment:** only the recipient changes its own `acknowledgement` to `ACKNOWLEDGED` or `DECLINED`, with `acknowledged_at`, an `acknowledgement_reference` it published itself, and `acknowledged_by_identity` naming its own attributable identity (for example Dot's GitHub App bot). An agent with no attributable identity cannot acknowledge yet; its entry stays `PENDING`.
- No agent ever marks another agent's acknowledgment, cites a delivery attempt as an acknowledgment, or describes an agent as participating without that agent's own published evidence.
- Merging the ledger to `main` counts as one `REPOSITORY_LEDGER` delivery attempt for every recipient, recorded afterwards by the agent that observed the merge.

`node --test scripts/agent-handoff-ledger.test.mjs` enforces the schema side of these rules.
