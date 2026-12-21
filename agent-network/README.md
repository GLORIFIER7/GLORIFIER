# GLORIFIER Agent Federation

GLORIFIER uses A2A as its agent-to-agent interoperability target and MCP/tool adapters for agent-to-tool/data access.

## Roles
- Agent Registry — canonical discovery records for participating agents.
- Collaboration Broker — routes governed tasks between agents.
- Governance Kernel — authorization, policy and human-approval gates.
- Evidence Layer — records task/result evidence references.
- Crypto Agent — audits and prepares GLR deployment tasks.
- Release Agent — prepares npm publication and release evidence.
- Verification Agent — independently verifies blockchain/package evidence.

## Lifecycle
DISCOVERED -> AUTHORIZED -> ASSIGNED -> RUNNING -> EVIDENCE -> VERIFIED -> SETTLED / FAILED

SETTLED means the governed task completed; it does not authorize automatic financial transfer.

## Protocol boundary
A2A v1.0 is the target federation protocol. MCP 2026-07-28 is the target tool/context protocol.

A2A and MCP are complementary:
- A2A coordinates agents.
- MCP connects agents to tools and context.
- Provider APIs execute model/inference work.
- GEAS decides authority.
- Evidence determines verification.

Current A2A v1.0 conformance is NOT VERIFIED until an external interoperability/conformance test succeeds.

## Security rules
1. Human Authority remains highest.
2. No automatic irreversible production change.
3. No automatic financial transfer.
4. No automatic credential rotation.
5. Skills/capabilities do not grant authority.
6. Provider/model identity does not grant authority.
7. Every governed task requires an authorization reference.
8. Retryable tasks require an idempotency key.
9. No evidence -> UNKNOWN / NOT VERIFIED.
10. Failed component -> DEGRADED / FAILED, never fabricated success.
11. Mainnet deployment requires explicit human authorization.
12. Secrets never belong in Agent Cards or task envelopes.

## Astra: offline, read-only role
Astra (`agent-network/astra/`) is a role, not a running agent. It has no model, no provider, no API key, no permissions and a $0 cost limit. `GLORIFIER-Astra.html` is a single offline page: it shows the handoff ledger records addressed to the recipient `astra`, keeps a work note on the operator's device, and prepares a text brief that a person may paste into an assistant they already use. It sends nothing, acknowledges nothing and cannot approve or execute work.

- The page is generated, never edited by hand. `node agent-network/astra/build-astra-page.mjs --write` rebuilds it from `docs/operations/agent-handoff-ledger.json`, `agent-handoff-record.schema.json`, `astra/astra-role.json`, `astra/astra-core.mjs` and `astra/astra-page.template.html`, and recomputes the Content-Security-Policy script hash. Any ledger change therefore needs a regenerated page.
- `node --test scripts/astra-page.test.mjs` checks that the committed page matches the generator, that the CSP hash matches the only executable script, and that the projection shows only current handoffs to `astra`.
- `astra/astra-core.mjs` is the one copy of the ledger validator, shared by `scripts/agent-handoff-ledger.test.mjs`, the generator and the page.
- A handoff to Astra is an ordinary ledger record with `astra` as a recipient, added through a reviewed change with an owner `authorization_reference`. Astra has no attributable identity, so its acknowledgement stays `PENDING` ([AGENT-STARTUP-AND-HANDOFF.md](../docs/operations/AGENT-STARTUP-AND-HANDOFF.md#3-acknowledgment-delivery-is-not-receipt)).
