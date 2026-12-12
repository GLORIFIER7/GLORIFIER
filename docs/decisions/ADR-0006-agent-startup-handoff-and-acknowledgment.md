# ADR-0006: Agent startup, handoff and evidence-backed acknowledgment

**Decision status:** PROPOSED (approved by the Founder on 2026-12-12; becomes ACCEPTED when merged)
**Date:** 2026-12-12
**Source:** [Founder Directive: Complete Architectural Alignment](../architecture/founder-directive-2026-12-12-complete-alignment.verbatim.txt), sections 4 and 5

## Context and rationale

Agents work in separate conversations and sessions with no shared memory. Without a fixed startup and handoff routine, each new conversation can restart or fragment the mission. The first handoff ledger also had no way to tell "we tried to tell Dot" from "Dot confirmed it", so an attempted delivery could be mistaken for participation.

## Decision

- Every agent follows [`AGENT-STARTUP-AND-HANDOFF.md`](../operations/AGENT-STARTUP-AND-HANDOFF.md): recover the mission, current decisions, latest verified state, active assignments, blockers, governance restrictions and the next authorized task before acting, and record the same state when stopping.
- Each recipient in the handoff ledger carries separate `delivery_attempts` and an `acknowledgement`. Only the recipient's own published, attributable change can acknowledge, and it names its own identity in `acknowledged_by_identity`.
- Documentation completion (`PUBLISHED`) is reported separately from operational acceptance (`DEPLOYED`, `OPERATIONAL`, `INDEPENDENTLY_VERIFIED`).

## Alternatives considered

- **Shared conversation memory or a chat channel as the record.** Rejected by the Founder: conversations are temporary and not attributable.
- **A new coordination service.** Rejected: the repository, its issues and the ledger already provide durable, reviewed, attributable records at no cost.
- **Treat a successful delivery as acknowledgment.** Rejected: it would fabricate participation.

## Architectural consequences

- The handoff record schema gains `delivery_attempts` and `acknowledged_by_identity`; tests reject an acknowledgment without the recipient's identity or one that cites a delivery attempt.
- The instruction files point every agent to the startup procedure; those protected edits go through the owner-controlled path.
- An agent without its own identity (Dot today, see [ADR-0003](./ADR-0003-dot-identity-and-access.md)) stays `PENDING` until it has one.

## Governance and sustainability implications

Acknowledgments become auditable and cannot be forged by another agent through the ledger rules and review. No new service or cost is added.

## Acceptance criteria

- This ADR, the procedure and the schema change are merged.
- The protected instruction-file changes that point every agent to the procedure are published through the owner-controlled path.
- At least one agent other than Claude acknowledges a handoff with its own identity and published reference.

## Approval authority

The Founder.

## Supersession history

None.
