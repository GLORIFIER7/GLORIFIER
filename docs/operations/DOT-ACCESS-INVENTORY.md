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

## Machine identity requirements

Requested by the Founder on 2026-12-12 ([directive](../architecture/founder-directive-2026-12-12-complete-alignment.verbatim.txt), section 1). This uses mechanisms GitHub and the repository already support; it adds no service, server or cost.

**Account type:** a GitHub App named for Dot (for example `glorifier-dot`), owned by the `GLORIFIER7` personal account and installed only on `GLORIFIER7/GLORIFIER`. GitHub Apps are free, act under their own bot identity (never the Founder's), issue installation tokens that expire after one hour, and can be uninstalled or have their key revoked at any time. Commits Dot creates through the GitHub API with its installation token are signed and verified by GitHub, which satisfies the signed-commit rule on `main`. A second personal "machine user" account was considered and rejected: it needs a long-lived personal token and a separate account to secure.

**Repository permissions (and nothing else):**

| Permission | Level | Why |
|---|---|---|
| Metadata | Read | Required by GitHub for every App |
| Contents | Read and write | Push `ai/dot/*` branches. Branch protection on `main` still blocks direct pushes and merges |
| Pull requests | Read and write | Open and update its own draft pull requests |
| Issues | Read and write | Post checkpoints and acknowledgements on issues such as #471 and #1034 |
| Checks, Commit statuses, Actions | Read | Read CI results; never re-run or write checks |

Not granted: Administration, Workflows, Secrets, Variables, Environments, Deployments, Pages, Members, Organization or account permissions, and no webhook. Dot cannot merge, change branch protection, edit workflows or instruction files (both are protected paths), or read secrets.

**Admission into the governed path:** the existing Digital Me intake already admits a bot by its numeric GitHub account ID through the repository variable `DIGITAL_ME_AGENT_ALLOWED_BOT_IDS` ([`AGENT_RUNTIME.md`](../../AGENT_RUNTIME.md)). Adding Dot's bot ID there routes Dot's proposals through the same reviewed publisher; removing it stops new submissions. No new intake is built.

**Credential custody:**

- The App's private key is the only long-lived secret. It is a new permanent secret, so the Founder authorizes and creates it.
- The Founder generates the key in GitHub and places it directly in the secret store of the runtime where Dot runs. It is never pasted into chat, the repository, the ledger, an ADR, an issue or agent memory, and no other agent receives it.
- Dot exchanges the key for one-hour installation tokens at the moment of use and never stores tokens.
- Rotation and revocation: the Founder can delete the key and generate a new one, suspend or uninstall the App, or remove the bot ID from the allowlist. Each change is recorded in this inventory and the ledger.

**Founder actions, in order:**

1. Decide where Dot runs and confirm that platform has a free secret store. Dot's own inventory (below) should name it.
2. Create the GitHub App under `GLORIFIER7` (Settings, Developer settings, GitHub Apps, New GitHub App) with webhook off, the permissions above only, and "Only on this account".
3. Install it on `GLORIFIER7/GLORIFIER` only.
4. Authorize and generate one private key and put it straight into Dot's runtime secret store.
5. Record the App ID, installation ID and bot account ID (identifiers, not secrets) in the verified table above.
6. When ready to admit Dot's proposals, add the bot ID to `DIGITAL_ME_AGENT_ALLOWED_BOT_IDS`.

Infrastructure platforms (Railway, Neon, Cloudflare, Vercel) follow the same pattern later: a free, read-only scoped token per platform, created by the Founder, held only in Dot's runtime, listed here before use.

## Open items

- Dot lists every account, integration and permission it currently holds, each with evidence, and moves verified entries into the table above.
- The Founder decides which intended grants to create. Each grant becomes a verified row only after it exists and Dot shows evidence of it.
