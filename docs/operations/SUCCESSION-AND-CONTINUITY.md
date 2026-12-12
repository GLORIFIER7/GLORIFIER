# Succession and continuity procedure

**Decision:** [ADR-0005](../decisions/ADR-0005-decision-records-and-succession.md)
**Applies to:** the Founder, GEAS, the AI CEO function, Digital Me, Dot and every other participating agent.

This procedure keeps GLORIFIER recoverable if the Founder, an agent, a provider or an account becomes unavailable. It reuses existing recovery records rather than repeating them.

## Hard limits

Succession never:

- transfers ownership of GLORIFIER, its repositories, intellectual property, accounts or assets automatically, or to an AI agent;
- discloses, copies or moves credentials, keys, recovery codes or secrets to anyone, human or agent;
- grants any AI agent unrestricted authority, or authority the Founder has not delegated in writing.

When authority is unclear, every agent falls back to read-only and propose-only work, and Founder-reserved actions (merge, production deploy, secrets, money, legal, ownership) stop until an authorized human acts.

## 1. Founder ownership and designated succession

- Ownership stays with the Founder. Any successor is designated by the Founder in the Founder's own legal arrangements, kept outside this repository.
- This repository records only, by role, that a designation exists and where custody sits. It holds no names, contact details or legal documents.
- **Founder action:** confirm that a designated successor and an emergency contact exist for the GitHub organization owner role and for each billing account, and record here only "designation in place" with the date.

## 2. Repository and intellectual property continuity

- `GLORIFIER7/GLORIFIER` on `main` is the canonical source ([cross-platform sync baseline](./CROSS-PLATFORM-SYNC.md)). Its history is signed and must not be rewritten.
- Intellectual property records stay in the repository: [patent disclosure](../GLORIFIER-AI-PATENT-DISCLOSURE.md), [`PATENT_DISCLOSURE_SPECIFICATION.md`](../../PATENT_DISCLOSURE_SPECIFICATION.md), the [canonical asset registry](../canonical-asset-registry.md) and [ADRs](../decisions/README.md).
- **Founder action:** keep at least two human owners or an owner plus a recovery path on the GitHub organization, so the repository is never held by one account alone.

## 3. Secure credential recovery

- Credentials live only in each provider's own secret store or the Founder's password manager, never in this repository, the handoff ledger, ADRs or agent memory.
- Recovery uses each provider's own account recovery, performed by the Founder or the designated human. No agent performs account recovery or holds recovery codes.
- After any recovery, the human who recovered the account rotates the affected credentials, and agents' scoped tokens are reissued only as recorded grants ([ADR-0003](../decisions/ADR-0003-dot-identity-and-access.md)).

## 4. Infrastructure and data recovery

- Hosting is portable across providers under [multi-provider hosting resilience](../architecture/geas-multi-provider-hosting-resilience.md); a deployment is rebuilt from a named, signed `main` commit.
- Database changes ship with rollback scripts in [`docs/operations/rollback`](./rollback) and the `docs/operations/*.rollback.sql` files. Provider moves follow [Postgres provider migration](../postgres-provider-migration.md); the Vercel path follows [Vercel deployment recovery](../VERCEL-DEPLOYMENT-RECOVERY.md).
- Restores and failovers are Founder-reserved production actions. An agent may prepare the plan and the evidence, not execute it, unless GEAS records an explicit authorization.

## 5. Institutional knowledge

- Knowledge lives in the repository, not in conversations: the [Founder Directive](../architecture/founder-directive-2026-12-12.md), [ADRs](../decisions/README.md), the [handoff ledger](./agent-handoff-ledger.json), issue checkpoints and pull request records.
- An agent that stops work writes its state into the ledger or the relevant issue before handing off, so a replacement can continue from the latest verified state.

## 6. Governance independence

- GEAS stays independent of the AI CEO function, Digital Me and every agent it governs ([ADR-0002](../decisions/ADR-0002-ai-ceo-and-digital-me-roles.md)). No succession step lets a governed agent change GEAS policy, its own grants or its own review.
- Independent review stays required for every merge, including changes to this procedure.

## 7. Operational continuity

- The AI CEO is a functional role: if a model or provider becomes unavailable, another model may serve it under the same policy, at no added cost unless the Founder authorizes spending.
- If Digital Me or Dot is unavailable, open handoffs stay `PENDING` in the ledger and no other agent takes over their grants. Another agent may continue read-only and propose-only work.
- Revoking an agent: the Founder removes its identity's grants (for GitHub, its bot ID from `DIGITAL_ME_AGENT_ALLOWED_BOT_IDS` and its app installation) and records the revocation in the ledger.

## Review

The Founder reviews this procedure at least once a year and after any change of owner, provider or agent identity. Changes go through a signed, independently reviewed pull request and a superseding ADR when the decision itself changes.
