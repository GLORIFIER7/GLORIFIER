# GLORIFIER — Current Architecture

## Purpose

This document records the current implemented architecture and its governing boundaries.

## Official brand identity

- Official mark: **GLORIFIER SERVICES — Official Logo #001**, the existing Ethereum Mainnet ERC-721 artwork (token ID 1).
- Contract: `0xd62EB4963423f6e224Af0BccCabF75f566Fb9ad7`; on-chain token metadata URI: `ipfs://Qme1tGfPb4g8xJQKnvtHbSdVUZXAHCAVgahKciUQ9JUqst/1`.
- Canonical on-chain image URI: `ipfs://bafkreidnoy2bugujfuc5prawef3onhrxihyo3inoi5s73dhlrm2f5bnxsa`.
- Canonical artwork SHA-256: `6d76341a1a892d05d7c4162176e69e3741f0eda1ae4765fd8ceb8b345e85b790` (PNG, 500 × 500, 55,886 bytes); the owner-uploaded artwork matches this digest.
- App path: `public/glorifier-services-official-logo-001.png`, kept byte-identical to the existing root asset `GLORIFIER SERVICES.png` and the on-chain image CID digest.
- Use the shared record `src/lib/brand-assets.ts`; the header, browser metadata, PWA manifest, app icon, and project page must all use this same artwork.
- Do not substitute generated, Gravatar, historical, or unrelated art. Do not crop, stretch, recolor, or place the mark on a competing tile.
- The older historical source PNG hash `0a0d5b0e485dbd4a5ed7383a7bfd288c893b22d8834680b641475c33dd9c8513` refers to a different file and is not the current token image.
- Trademark/legal clearance remains pending and is not implied by the artwork's NFT status.


## System identity

- Product name: GLORIFIER
- Repository: GLORIFIER7/GLORIFIER
- Architecture: provider-neutral intelligence orchestration
- Human owner: final authority
- Core motto: "No single AI is hard-coded like the brain."

## System flow

HUMAN OWNER → AI CEO → MEDIATOR → INTELLIGENCE / GOVERNANCE / CONNECTIONS → OPPORTUNITY → EVIDENCE → AUTHORIZATION → EXECUTION → DELIVERY → ACCEPTANCE → SETTLEMENT EVIDENCE → REVENUE CONTROL PLANE → AUTHORITATIVE POSTGRESQL LEDGER → LEARNING

## Permanent planes

1. Human Authority
2. Intelligence
3. Mediation + Governance
4. Execution
5. Evidence + Economic Truth
6. Learning + Continuous Improvement

## Mediator

The mediator is the provider-neutral interoperability boundary. Nodes are typed as:

- ai_provider
- specialist
- demand_source
- marketplace
- execution_connector
- settlement_rail
- evidence_system
- revenue_ledger

Authentication status and authorization status remain separate.

## Discovery

The 24/7 discovery subsystem observes configured public/API sources, stores findings and provenance, routes findings to specialists and registered models/agents, and creates monetization opportunities for review.

Discovery never converts observation or estimates into verified revenue.

## Governance

GATS enforces:
- human authority
- evidence integrity
- opportunity integrity
- economic truth
- action governance
- model governance
- connection governance

GEAS and the Policy Scientist provide the broader governance/evidence coordination layer.

## Economic truth

Verified revenue is restricted to qualifying externally evidenced settlement events represented in the authoritative revenue ledger. Unbound historical GitHub bounty settlement rows and manual bounty claims are held out of confirmed net revenue and payout balances; their records are retained for reconciliation. Pending payout reservations are not transfers and must be revalidated before any separately authorized execution. For older ledgers, initialization adds a nullable `user_reference` column without assigning historical earnings to the payer. Positive receipts need a known earner, a transaction ID and verified live evidence. PayPal capture IDs must match the ledger event. Reconcile historical account and environment evidence before activation.

The following are not automatically revenue:

- opportunity
- market value
- estimate
- pipeline
- invoice
- account balance
- model-generated claim

## Revenue ledger

PostgreSQL is the authoritative economic ledger. The active provider is configured through `DATABASE_URL`; Neon is the currently recorded deployment provider. A provider change is not complete until schema, data, permissions, indexes, ledger reconciliation, application health, and rollback are verified.

Revenue events include:
- event ID
- provider
- provider transaction ID
- customer reference
- user reference
- currency
- amount
- status
- occurrence/receipt timestamps
- metadata

Supported statuses:
- paid
- refunded
- disputed
- voided

### PayPal

A completed live capture is booked as `paid`. PayPal reports the money that it takes back to `POST /api/webhooks/paypal`. The server books `PAYMENT.CAPTURE.REFUNDED` as `refunded` and `PAYMENT.CAPTURE.REVERSED` as `disputed`, against the payment they belong to and only after PayPal confirms that it sent the message. Sandbox messages are checked but never booked.

To receive these messages, register the HTTPS address of that route for these two event types in the PayPal developer dashboard, and set `PAYPAL_WEBHOOK_ID` to the ID that PayPal gives the webhook. Until then the server refuses supported reversal messages and ignores unrelated events. A missing or excessive fee credit stays on hold while the confirmed gross debit reduces the balance.

`amount` is the amount before fees. The fee that PayPal reports is kept in metadata as `feeMinor`. Known fees are deducted from net totals; missing fees remain unknown and paid amounts with missing fee evidence are held from available funds. Gross receipts are not verified net revenue.

### Plan credits

One credit reserves one requested AI dispatch before execution. A non-200 status or disconnected client does not prove inference did not run; no automatic credit restoration occurs without separately governed, exact execution reconciliation. A quota-ledger failure returns 503 before dispatch. A signed-in customer uses the credits of an active plan first, then the free allowance of 100 requests in 30 days (`FREE_AI_REQUESTS` in `src/lib/business-model-contract.ts`). When both are used up, the server answers 402 and does not ask the AI.

The server reserves a credit for validated AI requests, immediate agent tasks and compute tasks. Unknown routes, controls and tasks waiting for approval consume no credits. Quota reservations do not count as completed work in reports or valuation. Live runtime probes require an owner or the internal service. The owner and the internal service are not counted. `/api/a2a/tasks` runs AI only with the owner's approval, and `/api/glr-commerce/ai-summary` is paid in GLR. Customer dispatch is refused when the authoritative quota ledger is unavailable. The owner and internal service still require their separate GEAS authorization and provider budget checks.

A payment covers 30 days and does not renew by itself. Paying again in the same verified payment environment while a plan is active adds 30 days and new credits to what remains. New checkout and credit rows are environment-bound; production refuses sandbox checkout and sandbox plan credits. Historical unclassified credits are retained but held for reconciliation before another checkout.

### Reinvestment

In every cycle the system daemon looks at the earnings of the payout account (`PAYOUT_OWNER_USER_REFERENCE`, otherwise `GLORIFIER_OWNER_UID`) and sets 20% of what is new aside as a reinvestment plan. New is what the account has earned after refunds, disputes and fees beyond the amount at the last plan, so no dollar is counted twice. The plan is a record that the owner reads through `GET /api/payouts`. The server does not spend it.

- Scheduled growth cycles are planning-only. `GLORIFIER_AUTO_REINVEST_ENABLED=false` stops these plans; `GLORIFIER_AUTO_REINVEST_RATE_PCT` changes the share. Neither setting authorizes spending.
- Keep `GLORIFIER_AUTO_PAYOUT_ENABLED=false` (default). Even when enabled it does not authorize scheduled payout requests. A separately authorized explicit owner-account attempt requires `GLORIFIER_AUTO_PAYOUT_METHOD`, `GLORIFIER_AUTO_PAYOUT_DESTINATION`, and known available net funds of at least `GLORIFIER_AUTO_PAYOUT_MIN_USD` (default 1). Pending, created, failed or ambiguous growth attempts stay on reconciliation hold until independently reconciled; no automatic retry or transfer. The ledger-only fallback `glorifier-platform` when no earner/owner identity is configured has no payout authority and requires separate ownership reconciliation.

Marketplace initialization checks the existing PostgreSQL catalog against its versioned table, constraint and index contract before admitting work. Missing objects may be created by the existing serialized startup initializer. An incompatible table or invalid named index fails closed with the affected object's name. Do not drop an existing index or rewrite a table automatically: verify the exact schema and dependencies, then use a separately authorized, independently reviewed repair with rollback evidence. The disposable PostgreSQL acceptance test exercises that explicit repair and validates readiness again without production data.

## Execution

Execution connectors include the current GitHub/GitHub Actions, Railway and Vercel architecture, with provider-neutral extension through the connection registry.

## Continuous operations

The architecture supports:
- 24/7 discovery
- monitoring
- CI/CD
- code sentinel/recovery workflows
- deployment verification
- provider substitution/fallback
- continuous improvement

Autonomous observation and planning are distinct from autonomous consequential action.

## Frontend

The frontend exposes focused control surfaces and uses GLORIFIER Live Economic Data as the primary landing surface. Data truth is explicitly labeled as verified/not verified and configuration as configured/needs-configuration where applicable.

## Current implementation boundary

The architecture is implemented across the repository, but individual external connectors, settlement rails, credentials, deployments, and end-to-end routes may still require configuration or verification. GLORIFIER must expose those states rather than represent them as verified.

## Architectural objective

Operate toward an AI-first autonomous enterprise with minimal routine human intervention: specialist agents continuously observe, diagnose, plan, coordinate, execute bounded actions, verify outcomes, recover from safe failures, and report exceptions. Human authority remains final for consequential, privileged, financial, legal, irreversible, and production-destructive actions. This is the target operating model, not a claim that every agent or external service is currently operational.

Create a provider-neutral operating layer where intelligence can be substituted, capabilities can be mediated, actions can be governed, outcomes can be evidenced, and economic claims can be reconciled against authoritative external settlement evidence.
