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

- The page is the single source of the Astra role, its view and the shared ledger validator (the `ASTRA CORE` block). `node agent-network/astra/build-astra-page.mjs --write` refreshes its derived data from `docs/operations/agent-handoff-ledger.json` and `agent-network/agent-handoff-record.schema.json`, and recomputes the Content-Security-Policy hashes of its one script and one style element. Any ledger change, and any edit to the page's script or style, therefore needs a refresh.
- `node --test scripts/astra-page.test.mjs` checks that the committed page is fresh, that the CSP allows only those two hashes, and that the projection shows only current handoffs to `astra`. `scripts/agent-handoff-ledger.test.mjs` loads its validator from the same `ASTRA CORE` block, so Node and the browser run one copy.
- A handoff to Astra is an ordinary ledger record with `astra` as a recipient, added through a reviewed change with an owner `authorization_reference`. Astra has no attributable identity, so its entry must stay `PENDING`; `scripts/astra-page.test.mjs` enforces this on the repository ledger. The page itself only displays the status a ledger records (see [AGENT-STARTUP-AND-HANDOFF.md](../docs/operations/AGENT-STARTUP-AND-HANDOFF.md#3-acknowledgment-delivery-is-not-receipt)).
