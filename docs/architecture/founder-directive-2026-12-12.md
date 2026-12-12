# Founder Directive (2026-12-12): permanent strategic baseline

**Status:** Proposed for adoption by the Founder through this pull request. Once the Founder merges it, the directive is GLORIFIER's permanent strategic baseline until the Founder explicitly supersedes it.
**Directive text:** [`founder-directive-2026-12-12.verbatim.txt`](./founder-directive-2026-12-12.verbatim.txt), kept exactly as the Founder wrote it.
**Directive SHA-256:** SHA-256: `2b1fc77718d5311e9ad05d0903522f79c7a294b1e436df7555731a1e96defba6`
**Handoff record:** `HO-20261212-001` in [`docs/operations/agent-handoff-ledger.json`](../operations/agent-handoff-ledger.json)
**Founder Decision (architectural alignment, 2026-12-12):** [`founder-decision-2026-12-12-architectural-alignment.verbatim.txt`](./founder-decision-2026-12-12-architectural-alignment.verbatim.txt), kept exactly as the Founder wrote it, recorded in [ADR-0002 to ADR-0005](../decisions/README.md) and handoff `HO-20261212-002`
**Decision SHA-256:** SHA-256: `d00e77b3628f277d0c3f4c5d12fa344b77317d28c53ba9fae2eafe481c468fbf`
**Founder Directive (complete architectural alignment, 2026-12-12):** [`founder-directive-2026-12-12-complete-alignment.verbatim.txt`](./founder-directive-2026-12-12-complete-alignment.verbatim.txt), kept as the Founder wrote it except that the successor's name is withheld because this repository is public; recorded in [ADR-0006](../decisions/ADR-0006-agent-startup-handoff-and-acknowledgment.md) and handoff `HO-20261212-003`
**Complete-alignment SHA-256:** SHA-256: `62ca7be106bb36bef1fc253ce538f577d6fbdeeec957ba4dd74e5e39c2ab7ea3`

This companion page records how the directive fits the existing canonical documents. It does not restate or reword the directive. If this page and the directive text ever disagree, the directive text governs.

## 1. Precedence and what this does not change

- The directive is the Founder's strategic baseline. Under the [Humanity-first charter](./humanity-first-universal-enterprise-charter.md) (section 4), the Human Owner holds the highest internal enterprise authority, and under its section 8 a mission or governance change takes effect only through accountable human review. This pull request is that review path; no agent may adopt, amend or supersede the directive on its own.
- Where an older document describes GLORIFIER's purpose, priorities or agent roles differently, the directive governs on strategy. Section 3 below lists every such difference found.
- The directive grants no agent, provider or workflow any new permission, credential, spending authority or approval right. It keeps the existing controls in force: signed history, branch protection, independent review, GEAS authorization, the zero-budget default, and Founder-reserved actions (sections 6, 7, 8 and 12 of the directive).
- "Universally interoperable" and "fully automated" are objectives. Reports must keep using scoped, evidence-backed status (directive section 13; charter section 11). They are not current capability claims.

## 2. Canonical records the directive asks for (section 4)

Existing records are reused. The handoff ledger, the decision-record folder and the succession procedure are new, because nothing comparable existed.

| Directive record | Canonical location today | State |
|---|---|---|
| Foundational mission and architectural principles | This directive; [charter](./humanity-first-universal-enterprise-charter.md); [North Star](../GLORIFIER-NORTH-STAR-ARCHITECTURE.md); [motto](../official-motto-and-organizational-architecture.md) | Exists |
| Agent responsibilities and delegated authorities | Directive section 2; [ADR-0002](../decisions/ADR-0002-ai-ceo-and-digital-me-roles.md); [ADR-0003](../decisions/ADR-0003-dot-identity-and-access.md); [`AGENTS.md`](../../AGENTS.md); [`GEMINI.md`](../../GEMINI.md); [`AGENT_RUNTIME.md`](../../AGENT_RUNTIME.md); [`config/glorifier-capabilities.json`](../../config/glorifier-capabilities.json) | Exists; Dot defined in ADR-0003, its access inventory in [`DOT-ACCESS-INVENTORY.md`](../operations/DOT-ACCESS-INVENTORY.md) |
| Current system capabilities | [`interoperability-capabilities.json`](./interoperability-capabilities.json); [Interoperability verification matrix](../INTEROPERABILITY-VERIFICATION-MATRIX.md); [Current architecture](../GLORIFIER-CURRENT-ARCHITECTURE.md) | Exists, spread over several files |
| Verified acceptance criteria | [`issue-471-verification-ledger.json`](./issue-471-verification-ledger.json); issues #471 and #1034 | Exists for #471; #1034 lives in its issue |
| Operational state and outstanding blockers | [`issue-471-workstream-packets.json`](../operations/issue-471-workstream-packets.json); open issues and pull requests | Exists, snapshot dated 2026-11-21 |
| Architectural decision records | [`docs/decisions/`](../decisions/README.md) ([ADR-0005](../decisions/ADR-0005-decision-records-and-succession.md)); wiki Governance points there | New |
| Governance and sustainability policies | [GEAS architecture controls](../GEAS-ARCHITECTURE-CONTROLS.md); [Security and governance guardrails](../SECURITY-AND-GOVERNANCE-GUARDRAILS.md); [AI inference budget policy](../operations/AI-INFERENCE-BUDGET-POLICY.md) | Exists |
| Agent handoffs and execution receipts | [`agent-handoff-ledger.json`](../operations/agent-handoff-ledger.json) with schema [`agent-handoff-record.schema.json`](../../agent-network/agent-handoff-record.schema.json); Digital Me receipts in the database | New ledger; Digital Me receipts exist |
| Recovery and succession procedures | [`SUCCESSION-AND-CONTINUITY.md`](../operations/SUCCESSION-AND-CONTINUITY.md), linking the existing rollback SQL in [`docs/operations/rollback`](../operations/rollback) and provider recovery notes | New procedure; Founder actions open |

## 3. Reconciliation with existing documents

Each item is either consistent, reconciled here, or left for the Founder.

1. **Purpose wording.** `README.md` and `CLAUDE.md` call GLORIFIER "the governed intelligence layer for AI-powered businesses"; the North Star calls it a "provider-neutral intelligence operating system"; the charter's mission is to "serve humanity". The directive's objective is the strategic level above these. They are compatible and no wording is changed here.
2. **"Universal" claims.** The charter (section 11) and `CLAUDE.md` forbid calling GLORIFIER universal without scoped evidence. The directive states universality as an objective and forbids misrepresentation (sections 7 and 13). Consistent, as long as "universal" stays a target in reports.
3. **Zero spending.** `CLAUDE.md`, the workstream packets (`max_paid_inference_usd: 0`) and the directive agree. The existing per-run paid-inference gate in [`AUTONOMOUS_ENGINEERING_OPERATING_MODEL.md`](../AUTONOMOUS_ENGINEERING_OPERATING_MODEL.md) is itself an explicit owner authorization, so it fits "until I explicitly authorize otherwise". Consistent.
4. **Autonomy.** The directive wants routine operations without constant supervision while keeping Founder-reserved authority. The charter's tiers (R0 to R2 automatic within limits, R3 and R4 need explicit authorization) already express this. Consistent.
5. **Authority order.** `README.md` and the directive put GEAS directly under the Founder. `GEMINI.md` lists "Human Owner → AI CEO → Agent Runtime / Control Plane → …" without GEAS. The directive supersedes on this point. `GEMINI.md` is an instruction file, so the edit is proposed for the owner-controlled path rather than made here.
6. **AI CEO and Digital Me.** `GEMINI.md`, `AGENT_RUNTIME.md` and the North Star gave orchestration to an "AI CEO"; the directive gave governed orchestration to Digital Me. Reconciled by the Founder's decision in [ADR-0002](../decisions/ADR-0002-ai-ceo-and-digital-me-roles.md): the AI CEO is the strategic-intelligence role and Digital Me is its governed execution arm. The instruction-file wording is proposed in section 6.
7. **Dot.** No repository document defined Dot. Reconciled by [ADR-0003](../decisions/ADR-0003-dot-identity-and-access.md): Dot is the persistent operational coordination and infrastructure management agent with its own least-privilege machine identity. Until that identity exists, Dot holds no repository authority beyond reading and proposing through reviewed changes ([`DOT-ACCESS-INVENTORY.md`](../operations/DOT-ACCESS-INVENTORY.md)).
8. **Status vocabulary.** Four overlapping sets existed. Reconciled by [ADR-0004](../decisions/ADR-0004-unified-lifecycle-states.md): six canonical lifecycle states, five separate conditions, and a temporary compatibility mapping for every older value.

## 4. Durable coordination records

The directive (sections 11 and 14) requires agents to coordinate through the repository rather than shared conversation memory. The handoff ledger is the smallest record that does this with the repository's existing conventions (a JSON Schema in `agent-network/`, an operational record in `docs/operations/`).

- Before starting work, read the ledger, open pull requests and the issue's latest checkpoint.
- To hand off work, add a record with a new `handoff_id`, the acceptance criteria, the authorization reference and each recipient as `PENDING`.
- Only the receiving agent changes its own entry to `ACKNOWLEDGED` or `DECLINED`, with a reference it published itself (its commit, branch, pull request, issue comment or execution receipt). Publishing a record is not evidence of receipt. Never mark another agent's acknowledgement.
- Record progress with `lifecycle_state` and `conditions` from [ADR-0004](../decisions/ADR-0004-unified-lifecycle-states.md). Any lifecycle state needs the exact `revision` and at least one evidence reference; `INDEPENDENTLY_VERIFIED` also needs an `independent_verifier` other than the sender; the `BLOCKED` condition needs a named blocker. Never promote a state before its acceptance requirement is met. Replace, don't delete: a new record sets `supersedes`.
- Ledger changes go through the same signed, reviewed pull requests as code. Never put secrets, tokens, personal data or conversation transcripts in the ledger.
- `node --test scripts/agent-handoff-ledger.test.mjs` checks the ledger against the schema, checks that the directive and decision texts still match the SHA-256 values above, and checks every ADR's required sections.

## 5. Founder decisions on the open questions

The Founder answered all four questions on 2026-12-12 ([decision text](./founder-decision-2026-12-12-architectural-alignment.verbatim.txt)):

1. **AI CEO and Digital Me:** Digital Me is the governed execution arm of the AI CEO function ([ADR-0002](../decisions/ADR-0002-ai-ceo-and-digital-me-roles.md)).
2. **Dot's identity and access:** Dot is the persistent operational coordination and infrastructure management agent, with its own least-privilege, revocable identity ([ADR-0003](../decisions/ADR-0003-dot-identity-and-access.md)).
3. **Status vocabulary:** six canonical lifecycle states, with conditions tracked separately ([ADR-0004](../decisions/ADR-0004-unified-lifecycle-states.md)).
4. **Decision records and succession:** approved ([ADR-0005](../decisions/ADR-0005-decision-records-and-succession.md), [succession procedure](../operations/SUCCESSION-AND-CONTINUITY.md)).

## 6. Proposed edits to protected instruction files

These files are owner-controlled, so the changes are proposed here and not made in this pull request. The Founder asked on 2026-12-12 for the full changes to be prepared; they are prepared as one patch for the owner-controlled publication path, with the same mission, authority model, lifecycle vocabulary and startup procedure in every instruction file. In summary:

- `CLAUDE.md` and `AGENTS.md`, "sources of truth": add `docs/architecture/founder-directive-2026-12-12.md` (strategic baseline), `docs/decisions/` (architectural decisions) and `docs/operations/agent-handoff-ledger.json` (handoffs).
- `GEMINI.md`, authority line: replace with "Human Owner → GEAS → AI CEO (strategic intelligence) → Digital Me (governed execution) → Agent Runtime / Control Plane → Dot / Claude / Codex / GPT / Gemini / specialist agents → Tools & Data", matching `README.md` and [ADR-0002](../decisions/ADR-0002-ai-ceo-and-digital-me-roles.md).
- `GEMINI.md`, "AI CEO governance": describe the AI CEO as strategic intelligence, enterprise planning, prioritization and performance evaluation, served by any model under GEAS policy, and move "orchestration" to Digital Me. Keep every existing prohibition (no autonomous merge, deploy, secrets, financial or legal authority).
- `AGENT_RUNTIME.md`, line 15: "AI CEO (plans) -> Digital Me (orchestrates) -> GPT/Gemini/Dot/specialists -> evidence/artifact -> synthesis -> human approval boundary."
- `AGENTS.md`, status rule: replace "`implemented`, `configured`, `test-passed`, `live-verified`, and `not-verified`" with the six lifecycle states and five conditions of [ADR-0004](../decisions/ADR-0004-unified-lifecycle-states.md), keeping the sentence that a workflow file, adapter, secret name or model response is not proof of a live operation.
- `CLAUDE.md`, status labels: keep VERIFIED, PARTIALLY VERIFIED, NOT VERIFIED, DEGRADED and NOT OBSERVABLE only through the ADR-0004 compatibility mapping, and report new work in the six states.
- All four instruction files: one shared "Foundational mission and continuity" section pointing to the Founder Directive, `docs/decisions/` and [`AGENT-STARTUP-AND-HANDOFF.md`](../operations/AGENT-STARTUP-AND-HANDOFF.md).
- `.github/workflows/ci.yml`: add a step `node --test scripts/agent-handoff-ledger.test.mjs` so the ledger, the Founder texts' hashes and the ADR structure are checked on every pull request.
