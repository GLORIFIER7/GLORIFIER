# ADR-0004: Six canonical lifecycle states, separate conditions, compatibility mappings

**Decision status:** PROPOSED (approved by the Founder on 2026-12-12; becomes ACCEPTED when merged)
**Date:** 2026-12-12
**Source:** [Founder Decision: Architectural Alignment](../architecture/founder-decision-2026-12-12-architectural-alignment.verbatim.txt), section 3

## Context and rationale

Agents reported status in at least four overlapping vocabularies: the Founder Directive (section 13), the charter (section 11), `AGENTS.md`, and the labels in `CLAUDE.md` and the evidence ledgers. The same work could read as "VERIFIED" in one file and "test-passed" in another, and lifecycle stages were mixed with conditions such as BLOCKED.

## Decision

### Lifecycle states

Every participating agent reports lifecycle with these six states, in this order. Each state is scoped (target, environment) and attributed to an exact revision or deployment, and is claimed only when its acceptance requirement is met.

| # | State | Meaning | Acceptance requirement before claiming it |
|---|---|---|---|
| 1 | `IMPLEMENTED` | The required functionality exists | Commit SHA where the code or configuration exists |
| 2 | `TESTED` | Applicable tests have passed | Named tests, their result and the commit SHA they ran on |
| 3 | `PUBLISHED` | Integrated into the canonical source through authorized procedures | Signed, reviewed pull request and the merge commit SHA on `main` |
| 4 | `DEPLOYED` | The identified release is present in the intended environment | Release or deployment identifier and environment name |
| 5 | `OPERATIONAL` | Runtime functionality has been demonstrated | Timestamped observation of the function working in that environment |
| 6 | `INDEPENDENTLY_VERIFIED` | Acceptance evidence has been validated independently | Identity of a verifier other than the implementer, and its validation reference |

A state normally includes the ones before it for the same scope. When it does not (for example a preview deployment of an unmerged branch), the scope says so.

### Conditions

`BLOCKED`, `FAILED`, `DEGRADED`, `PENDING` and `NOT_APPLICABLE` are conditions, not lifecycle stages. A condition sits beside the current state (or beside no state yet) and needs its own evidence: a named blocker for `BLOCKED`, the failing evidence for `FAILED`, the affected function for `DEGRADED`, what is awaited for `PENDING`, and the reason for `NOT_APPLICABLE`.

### Compatibility mappings (temporary)

Existing vocabularies stay readable through this table until each file is next edited, when it moves to the six states. No new record may use an old vocabulary.

| Old value | Where it is used | Canonical state | Condition |
|---|---|---|---|
| implemented | Directive section 13, `AGENTS.md` | `IMPLEMENTED` | — |
| configured | `AGENTS.md` | `IMPLEMENTED` (configuration exists) | — |
| tested, test-passed | Directive, `AGENTS.md` | `TESTED` | — |
| published | Directive | `PUBLISHED` | — |
| deployed | Directive | `DEPLOYED` | — |
| operational, live-verified | Directive, `AGENTS.md` | `OPERATIONAL` | — |
| independently verified | Directive | `INDEPENDENTLY_VERIFIED` | — |
| not-verified, NOT VERIFIED | `AGENTS.md`, `CLAUDE.md`, evidence ledgers | No state yet | `PENDING` |
| DESIGNED | Charter section 11 | No state yet (design is documentation, not functionality) | `PENDING` |
| IMPLEMENTED, IMPLEMENTED BUT NOT VERIFIED | Charter, `issue-471-verification-ledger.json` | `IMPLEMENTED` | — |
| TESTED | Charter | `TESTED` | — |
| INTEGRATION VERIFIED | Charter | `OPERATIONAL`, scoped to that integration | — |
| PRODUCTION VERIFIED | Charter | `OPERATIONAL`, scoped to production (requires `DEPLOYED` there) | — |
| OUTCOME VERIFIED | Charter | `INDEPENDENTLY_VERIFIED` if the validation was independent; otherwise `OPERATIONAL` | — |
| VERIFIED | `CLAUDE.md`, evidence ledgers | The highest state its evidence supports, usually `OPERATIONAL` | — |
| PARTIALLY VERIFIED | `CLAUDE.md`, evidence ledgers | The highest state met for the verified part | `PENDING` for the rest, split into its own scope |
| DEGRADED | `CLAUDE.md`, `interoperability-capabilities.json` | Unchanged | `DEGRADED` |
| NOT OBSERVABLE | `CLAUDE.md`, `interoperability-capabilities.json` | Unchanged | `PENDING`, with the reason it cannot be observed |
| BLOCKED, FAILED | `issue-471-verification-ledger.json` | Unchanged | `BLOCKED` or `FAILED` |
| ROUTING_DEFINED_NOT_DISPATCHED | `issue-471-workstream-packets.json` | No state yet | `PENDING` |

## Alternatives considered

- **Keep four vocabularies with a permanent crosswalk.** Rejected by the Founder.
- **Treat BLOCKED and FAILED as stages.** Rejected: they describe a situation at any stage and would hide how far the work actually got.

## Architectural consequences

- The handoff ledger schema ([`agent-handoff-record.schema.json`](../../agent-network/agent-handoff-record.schema.json)) uses `lifecycle_state` and `conditions` from this ADR and enforces the revision, evidence, blocker and independent-verifier rules.
- `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` are protected instruction files, so their wording changes are proposed in the [Founder Directive page](../architecture/founder-directive-2026-12-12.md#6-proposed-edits-to-protected-instruction-files).
- Code that emits old values (for example `src/lib/compliance-policy.ts`, `src/lib/ai-factory-operations.ts`) keeps working; it moves to the six states when next changed, under its own tests.

## Governance and sustainability implications

A single vocabulary makes overstated claims easier to catch in review. No state is promoted without its acceptance requirement. The change is documentation and schema only, at no cost.

## Acceptance criteria

- This ADR is merged.
- The handoff ledger validates against the updated schema (`node --test scripts/agent-handoff-ledger.test.mjs`).
- Each file listed in the mapping table moves to the six states the next time it is edited, and the proposed instruction-file edits are applied through the owner-controlled path.

## Approval authority

The Founder.

## Supersession history

None. Replaces the open vocabulary question in the [Founder Directive page](../architecture/founder-directive-2026-12-12.md).
