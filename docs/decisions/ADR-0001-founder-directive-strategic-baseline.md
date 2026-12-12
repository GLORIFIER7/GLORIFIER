# ADR-0001: The 2026-12-12 Founder Directive is the permanent strategic baseline

**Decision status:** PROPOSED (becomes ACCEPTED when the Founder merges it)
**Date:** 2026-12-12
**Source:** [`founder-directive-2026-12-12.verbatim.txt`](../architecture/founder-directive-2026-12-12.verbatim.txt); companion page [`founder-directive-2026-12-12.md`](../architecture/founder-directive-2026-12-12.md)

## Context and rationale

GLORIFIER's purpose, priorities and agent roles were described in several documents (charter, North Star, motto, `README.md`, `CLAUDE.md`, `GEMINI.md`) with different wording. Agents coordinate across sessions and providers and cannot rely on shared conversation memory, so they need one written strategic baseline in the canonical repository.

## Decision

The Founder Directive of 2026-12-12, kept word for word, is GLORIFIER's permanent strategic baseline until the Founder explicitly supersedes it. Where another document describes purpose, priorities or agent roles differently, the directive governs on strategy. The companion page records how it fits the existing documents.

## Alternatives considered

- **Rewrite the charter to absorb the directive.** Rejected: it would lose the Founder's exact words and blur which text governs.
- **Keep the directive only in conversation or agent memory.** Rejected: the directive itself forbids relying on conversation memory (sections 11 and 14).

## Architectural consequences

- The directive text is hash-checked by `scripts/agent-handoff-ledger.test.mjs`, so any change to it shows up in review.
- Agents coordinate through the handoff ledger ([`agent-handoff-ledger.json`](../operations/agent-handoff-ledger.json)) and these ADRs, not shared memory.

## Governance and sustainability implications

The directive grants no agent, provider or workflow any new permission, credential, spending authority or approval right. Signed history, branch protection, independent review, GEAS authorization, Founder-reserved actions and the strict $0 additional expenditure constraint all stay in force.

## Acceptance criteria

- The verbatim text and companion page are merged to `main` through a signed, independently reviewed pull request.
- The recorded SHA-256 matches the merged text.
- Each recipient of handoff `HO-20261212-001` records its own acknowledgement.

## Approval authority

The Founder (Human Owner), with independent review before merge.

## Supersession history

None. First ADR.
