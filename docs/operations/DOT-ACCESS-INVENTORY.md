# Dot access inventory

**Decision:** [ADR-0003](../decisions/ADR-0003-dot-identity-and-access.md)
**Last checked:** 2026-12-12, by Claude, against the files of this repository only.

This inventory separates access Dot is shown to hold (verified, with evidence) from access the architecture intends Dot to receive (intended, not yet granted). Intended access is not authority. Access to the Founder's signed-in accounts is not Dot's access.

Only Dot can list its own accounts and integrations, so the verified section is completed by Dot through handoff `HO-20261212-002` in [`agent-handoff-ledger.json`](./agent-handoff-ledger.json). Never put credentials, tokens, keys, recovery codes or account numbers here; name the account and its scope only.

## Verified access

| Platform | Identity | Scope and permissions | Evidence | Revocation |
|---|---|---|---|---|
| — | None found | A repository search on 2026-12-12 found no Dot account, GitHub App, bot ID, credential reference or commit | This repository at the revision of this file | — |

## Intended access (not granted)

| Platform | Intended identity | Intended scope | Granted by |
|---|---|---|---|
| GitHub (`GLORIFIER7/GLORIFIER`) | A dedicated, free GitHub App or machine account for Dot | Read the repository; push `ai/dot/*` branches; open pull requests; comment on issues and pull requests. No merge, admin, secrets, workflow or branch-protection rights | Founder, by creating the identity and adding its bot ID to `DIGITAL_ME_AGENT_ALLOWED_BOT_IDS` |
| Infrastructure (Railway, Neon, Cloudflare, Vercel and others) | A per-platform scoped token or role for Dot, where the platform supports one at no cost | Read status, logs and metrics. Remediation actions only as GEAS-authorized, receipted operations | Founder, per platform |
| Handoff ledger | Dot's own repository identity | Acknowledge its own entries and record receipts through reviewed changes | Covered by the GitHub grant |

## Open items

- Dot lists every account, integration and permission it currently holds, each with evidence, and moves verified entries into the table above.
- The Founder decides which intended grants to create. Each grant becomes a verified row only after it exists and Dot shows evidence of it.
