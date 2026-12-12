# ADR-0003: Dot's role, machine identity and access

**Decision status:** PROPOSED (approved by the Founder on 2026-12-12; becomes ACCEPTED when merged)
**Date:** 2026-12-12
**Source:** [Founder Decision: Architectural Alignment](../architecture/founder-decision-2026-12-12-architectural-alignment.verbatim.txt), section 2

## Context and rationale

The Founder Directive gives Dot operational coordination, monitoring, infrastructure management and authorized remediation, but no repository document defined Dot, its identity or its access. A search of this repository on 2026-12-12 found no Dot account, bot ID, credential reference or commit. Without a defined identity, Dot's actions could not be attributed, limited or revoked.

## Decision

- **Role:** Dot is GLORIFIER's persistent operational coordination and infrastructure management agent. It works under Digital Me's orchestration path ([ADR-0002](./ADR-0002-ai-ceo-and-digital-me-roles.md)) and does not run a separate orchestrator.
- **Identity:** Dot gets its own attributable machine identity wherever a platform supports one, never the Founder's signed-in session. Access to the Founder's signed-in accounts grants Dot no authority.
- **Every grant to Dot must be:** explicitly delegated and recorded; least-privilege; limited to named repositories and infrastructure; revocable by the Founder at any time; enforced by GEAS; backed by auditable execution receipts; and isolated from other agents' credentials.
- **Access inventory:** Dot's accounts, integrations, permissions and execution capabilities are listed in [`DOT-ACCESS-INVENTORY.md`](../operations/DOT-ACCESS-INVENTORY.md), which separates verified access from intended access. Intended access is not granted access.
- **Cost:** no paid account, unrestricted credential or additional permanent secret is created for Dot without the Founder's explicit authorization.

## Alternatives considered

- **Dot acts through the Founder's signed-in accounts.** Rejected by the Founder: not attributable, not least-privilege, not revocable separately.
- **Dot shares Digital Me's or another agent's identity.** Rejected: breaks attribution and credential isolation.
- **A new orchestration service for Dot.** Rejected: duplicates Digital Me ([ADR-0002](./ADR-0002-ai-ceo-and-digital-me-roles.md)).

## Architectural consequences

- On GitHub, the supported free identity is a GitHub App or machine account for Dot, installed only on named repositories with the smallest permission set. Its numeric bot ID can be added to the existing `DIGITAL_ME_AGENT_ALLOWED_BOT_IDS` allowlist, so Dot's changes enter through the existing Digital Me intake and review path ([`AGENT_RUNTIME.md`](../../AGENT_RUNTIME.md)). Removing the ID revokes intake.
- Creating that identity, setting its permissions and holding its key are the Founder's actions. No agent creates or rotates credentials.
- Dot records handoff acknowledgements and receipts in [`agent-handoff-ledger.json`](../operations/agent-handoff-ledger.json) through reviewed changes made with its own identity.

## Governance and sustainability implications

Dot is a governed agent like any other: GEAS evaluates its privileged operations, and Founder-reserved actions (merge, production deploy, secrets, money, legal) stay with the Founder. The GitHub identity above has no cost. Any paid platform identity needs separate authorization.

## Acceptance criteria

- This ADR is merged.
- `DOT-ACCESS-INVENTORY.md` lists every account, integration and permission Dot holds, each marked verified (with evidence) or intended.
- Dot's machine identity exists with only the permissions in the inventory, and its first repository change is attributable to that identity.
- Dot acknowledges handoffs `HO-20261212-001` and `HO-20261212-002` in the ledger with a reference it published itself.

## Approval authority

The Founder. GEAS policy enforces the grants.

## Supersession history

None.
