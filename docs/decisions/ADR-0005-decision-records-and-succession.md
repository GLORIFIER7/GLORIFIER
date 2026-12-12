# ADR-0005: Canonical ADR location and the succession and continuity procedure

**Decision status:** PROPOSED (approved by the Founder on 2026-12-12; becomes ACCEPTED when merged)
**Date:** 2026-12-12
**Source:** [Founder Decision: Architectural Alignment](../architecture/founder-decision-2026-12-12-architectural-alignment.verbatim.txt), section 4

## Context and rationale

The repository had a short decision-record format in [wiki Governance](../wiki/Governance.md#decision-records) but no decision records, and its only recovery records were rollback scripts and provider-specific recovery notes. Nothing described what happens to ownership, credentials or agent authority if the Founder, an agent or a provider becomes unavailable.

## Decision

- `docs/decisions/` is the single ADR location, with the rules, index and template in its [README](./README.md). Wiki Governance points there instead of keeping its own format.
- Every ADR includes: decision identifier; context and rationale; decision and alternatives considered; architectural consequences; governance and sustainability implications; acceptance criteria; approval authority; supersession history.
- [`docs/operations/SUCCESSION-AND-CONTINUITY.md`](../operations/SUCCESSION-AND-CONTINUITY.md) is the formal succession and continuity procedure. It covers Founder ownership and designated succession, repository and intellectual property continuity, secure credential recovery, infrastructure and data recovery, institutional knowledge, governance independence and operational continuity.
- Succession never transfers ownership automatically, discloses credentials, or grants unrestricted authority to an AI agent.

## Alternatives considered

- **Keep decision records in the wiki.** Rejected: the wiki held a format but no records, and separate copies would drift.
- **One ADR per document type, spread across folders.** Rejected: one location is easier to audit.
- **Fold succession into the charter.** Rejected: the charter states principles; succession is an operating procedure that will change more often.

## Architectural consequences

- Existing recovery records ([rollback scripts](../operations/rollback), [Vercel recovery](../VERCEL-DEPLOYMENT-RECOVERY.md), [Postgres migration](../postgres-provider-migration.md), [multi-provider hosting resilience](../architecture/geas-multi-provider-hosting-resilience.md)) are linked from the procedure, not copied.
- ADR-0001 to ADR-0004 record the decisions already made on 2026-12-12.

## Governance and sustainability implications

The procedure keeps Founder ownership and GEAS independence intact during any handover and needs no paid service. Its Founder actions (confirming the designated successor and setting GitHub's account successor for the personal `GLORIFIER7` account) are the Founder's to complete.

## Acceptance criteria

- This ADR, the `docs/decisions/` README and the succession procedure are merged.
- Wiki Governance points to `docs/decisions/`.
- The Founder actions in the succession procedure are recorded as done, by role and date only.

## Approval authority

The Founder.

## Supersession history

None. Supersedes the short decision-record format in wiki Governance.
