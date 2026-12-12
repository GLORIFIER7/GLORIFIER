# Architectural Decision Records

This folder is GLORIFIER's single location for architectural decision records (ADRs). It replaces the short format that [wiki Governance](../wiki/Governance.md#decision-records) described; that page now points here.

## Rules

- One decision per file, named `ADR-NNNN-short-title.md`, numbered in order. Numbers are never reused.
- Every ADR has the sections in the template below, in that order.
- An ADR changes only through a signed, independently reviewed pull request. The approval authority named in the ADR must be the one that approves it.
- To change a decision, write a new ADR that names the old one under "Supersession history", and add "Superseded by ADR-NNNN" to the old one's header. Do not delete or rewrite an accepted ADR.
- An ADR records a decision. It is not evidence that the decision is implemented. Implementation status uses the lifecycle states and conditions in [ADR-0004](./ADR-0004-unified-lifecycle-states.md), with evidence at an exact revision.
- Never put secrets, credentials, recovery codes, personal data or conversation transcripts in an ADR.

## Decision status

An ADR's own header uses only these values: `PROPOSED` (in review), `ACCEPTED` (approved by the named authority and merged to `main`), `SUPERSEDED` (replaced by a later ADR). These describe the decision record, not the state of any implementation.

## Index

| ADR | Decision | Status |
|---|---|---|
| [ADR-0001](./ADR-0001-founder-directive-strategic-baseline.md) | The 2026-12-12 Founder Directive is the permanent strategic baseline | PROPOSED |
| [ADR-0002](./ADR-0002-ai-ceo-and-digital-me-roles.md) | AI CEO, Digital Me and agent separation of responsibilities | PROPOSED |
| [ADR-0003](./ADR-0003-dot-identity-and-access.md) | Dot's role, machine identity and access | PROPOSED |
| [ADR-0004](./ADR-0004-unified-lifecycle-states.md) | Six canonical lifecycle states, separate conditions, compatibility mappings | PROPOSED |
| [ADR-0005](./ADR-0005-decision-records-and-succession.md) | This ADR location and the succession and continuity procedure | PROPOSED |
| [ADR-0006](./ADR-0006-agent-startup-handoff-and-acknowledgment.md) | Agent startup, handoff and evidence-backed acknowledgment | PROPOSED |

ADR-0001 to ADR-0006 become `ACCEPTED` when the Founder merges the pull request that adds them.

## Template

```markdown
# ADR-NNNN: Title

**Decision status:** PROPOSED | ACCEPTED | SUPERSEDED (by ADR-NNNN)
**Date:** YYYY-MM-DD
**Source:** where the decision was made (repository path of the verbatim text, issue or pull request)

## Context and rationale
## Decision
## Alternatives considered
## Architectural consequences
## Governance and sustainability implications
## Acceptance criteria
## Approval authority
## Supersession history
```
