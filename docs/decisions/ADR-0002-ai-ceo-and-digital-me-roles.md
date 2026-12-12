# ADR-0002: AI CEO, Digital Me and agent separation of responsibilities

**Decision status:** PROPOSED (approved by the Founder on 2026-12-12; becomes ACCEPTED when merged)
**Date:** 2026-12-12
**Source:** [Founder Decision: Architectural Alignment](../architecture/founder-decision-2026-12-12-architectural-alignment.verbatim.txt), section 1

## Context and rationale

`GEMINI.md`, `AGENT_RUNTIME.md` and the North Star describe the AI CEO as the orchestration layer. The Founder Directive assigns governed orchestration to Digital Me and does not mention the AI CEO. Two orchestrators with overlapping duties would duplicate control paths and make authority unclear.

## Decision

| Role | Responsibility |
|---|---|
| Founder | Ultimate ownership, foundational authority and strategic direction |
| GEAS | Independent governance, authorization, compliance, security and sustainability enforcement |
| AI CEO | Strategic intelligence, enterprise planning, prioritization and performance evaluation |
| Digital Me | Autonomous operational orchestration, coordination, execution, maintenance and recovery; the governed execution arm of the AI CEO function |
| Dot, Claude, Codex, ChatGPT and other agents | Complementary intelligence and execution capabilities |

- The AI CEO is a functional role, not a dependency on any one model or provider. Any model may serve it under GEAS policy.
- Neither the AI CEO nor Digital Me may override GEAS or Founder-reserved authority.
- There is one orchestration path: the AI CEO plans and prioritizes, and Digital Me executes through its existing mission engine, intake workflow and receipts. No second orchestration system is to be built.

## Alternatives considered

- **Digital Me replaces the AI CEO.** Rejected by the Founder: strategic planning and execution stay separate so evaluation is not done by the executor.
- **Digital Me as an independent peer.** Rejected: two peers would each orchestrate, which the decision forbids.

## Architectural consequences

- Planning (`src/lib/agent-runtime.ts`, Specialist Council) is the AI CEO function; execution, maintenance and recovery belong to Digital Me's existing paths (Digital Me intake workflow, mission ledger, merge receipts).
- Documents that call the AI CEO the "highest computational orchestration" layer describe orchestration that now belongs to Digital Me. The wording changes for the protected instruction files `GEMINI.md` and `AGENT_RUNTIME.md` are proposed in the [Founder Directive page](../architecture/founder-directive-2026-12-12.md#6-proposed-edits-to-protected-instruction-files), not made here.
- No code changes are required by this ADR.

## Governance and sustainability implications

GEAS remains independent of both roles and evaluates every privileged operation. No new runtime, provider or paid capacity is introduced, so the $0 additional expenditure constraint is unaffected.

## Acceptance criteria

- This ADR is merged.
- The proposed `GEMINI.md` and `AGENT_RUNTIME.md` wording is applied through the owner-controlled path, so no instruction file still assigns orchestration to the AI CEO.
- No new orchestration component is added without a superseding ADR.

## Approval authority

The Founder.

## Supersession history

None.
