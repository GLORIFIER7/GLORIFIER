# Founder Directive (2026-12-12): permanent strategic baseline

**Status:** Proposed for adoption by the Founder through this pull request. Once the Founder merges it, the directive is GLORIFIER's permanent strategic baseline until the Founder explicitly supersedes it.
**Directive text:** [`founder-directive-2026-12-12.verbatim.txt`](./founder-directive-2026-12-12.verbatim.txt), kept exactly as the Founder wrote it.
**Directive SHA-256:** SHA-256: `2b1fc77718d5311e9ad05d0903522f79c7a294b1e436df7555731a1e96defba6`
**Handoff record:** `HO-20261212-001` in [`docs/operations/agent-handoff-ledger.json`](../operations/agent-handoff-ledger.json)

This companion page records how the directive fits the existing canonical documents. It does not restate or reword the directive. If this page and the directive text ever disagree, the directive text governs.

## 1. Precedence and what this does not change

- The directive is the Founder's strategic baseline. Under the [Humanity-first charter](./humanity-first-universal-enterprise-charter.md) (section 4), the Human Owner holds the highest internal enterprise authority, and under its section 8 a mission or governance change takes effect only through accountable human review. This pull request is that review path; no agent may adopt, amend or supersede the directive on its own.
- Where an older document describes GLORIFIER's purpose, priorities or agent roles differently, the directive governs on strategy. Section 3 below lists every such difference found.
- The directive grants no agent, provider or workflow any new permission, credential, spending authority or approval right. It keeps the existing controls in force: signed history, branch protection, independent review, GEAS authorization, the zero-budget default, and Founder-reserved actions (sections 6, 7, 8 and 12 of the directive).
- "Universally interoperable" and "fully automated" are objectives. Reports must keep using scoped, evidence-backed status (directive section 13; charter section 11). They are not current capability claims.

## 2. Canonical records the directive asks for (section 4)

Existing records are reused. Only the handoff ledger is new, because nothing comparable existed.

| Directive record | Canonical location today | State |
|---|---|---|
| Foundational mission and architectural principles | This directive; [charter](./humanity-first-universal-enterprise-charter.md); [North Star](../GLORIFIER-NORTH-STAR-ARCHITECTURE.md); [motto](../official-motto-and-organizational-architecture.md) | Exists |
| Agent responsibilities and delegated authorities | Directive section 2; [`AGENTS.md`](../../AGENTS.md); [`GEMINI.md`](../../GEMINI.md); [`AGENT_RUNTIME.md`](../../AGENT_RUNTIME.md); [`config/glorifier-capabilities.json`](../../config/glorifier-capabilities.json) | Exists; Dot is not yet defined anywhere (question 2) |
| Current system capabilities | [`interoperability-capabilities.json`](./interoperability-capabilities.json); [Interoperability verification matrix](../INTEROPERABILITY-VERIFICATION-MATRIX.md); [Current architecture](../GLORIFIER-CURRENT-ARCHITECTURE.md) | Exists, spread over several files |
| Verified acceptance criteria | [`issue-471-verification-ledger.json`](./issue-471-verification-ledger.json); issues #471 and #1034 | Exists for #471; #1034 lives in its issue |
| Operational state and outstanding blockers | [`issue-471-workstream-packets.json`](../operations/issue-471-workstream-packets.json); open issues and pull requests | Exists, snapshot dated 2026-11-21 |
| Architectural decision records | Format described in [wiki Governance](../wiki/Governance.md#decision-records) | Gap: no decision records are kept yet |
| Governance and sustainability policies | [GEAS architecture controls](../GEAS-ARCHITECTURE-CONTROLS.md); [Security and governance guardrails](../SECURITY-AND-GOVERNANCE-GUARDRAILS.md); [AI inference budget policy](../operations/AI-INFERENCE-BUDGET-POLICY.md) | Exists |
| Agent handoffs and execution receipts | [`agent-handoff-ledger.json`](../operations/agent-handoff-ledger.json) with schema [`agent-handoff-record.schema.json`](../../agent-network/agent-handoff-record.schema.json); Digital Me receipts in the database | New ledger; Digital Me receipts exist |
| Recovery and succession procedures | Rollback SQL in [`docs/operations/rollback`](../operations/rollback) only | Gap: no agent or owner succession procedure |

## 3. Reconciliation with existing documents

Each item is either consistent, reconciled here, or left for the Founder.

1. **Purpose wording.** `README.md` and `CLAUDE.md` call GLORIFIER "the governed intelligence layer for AI-powered businesses"; the North Star calls it a "provider-neutral intelligence operating system"; the charter's mission is to "serve humanity". The directive's objective is the strategic level above these. They are compatible and no wording is changed here.
2. **"Universal" claims.** The charter (section 11) and `CLAUDE.md` forbid calling GLORIFIER universal without scoped evidence. The directive states universality as an objective and forbids misrepresentation (sections 7 and 13). Consistent, as long as "universal" stays a target in reports.
3. **Zero spending.** `CLAUDE.md`, the workstream packets (`max_paid_inference_usd: 0`) and the directive agree. The existing per-run paid-inference gate in [`AUTONOMOUS_ENGINEERING_OPERATING_MODEL.md`](../AUTONOMOUS_ENGINEERING_OPERATING_MODEL.md) is itself an explicit owner authorization, so it fits "until I explicitly authorize otherwise". Consistent.
4. **Autonomy.** The directive wants routine operations without constant supervision while keeping Founder-reserved authority. The charter's tiers (R0 to R2 automatic within limits, R3 and R4 need explicit authorization) already express this. Consistent.
5. **Authority order.** `README.md` and the directive put GEAS directly under the Founder. `GEMINI.md` lists "Human Owner → AI CEO → Agent Runtime / Control Plane → …" without GEAS. The directive supersedes on this point. `GEMINI.md` is an instruction file, so the edit is proposed for the owner-controlled path rather than made here.
6. **AI CEO and Digital Me.** `GEMINI.md`, `AGENT_RUNTIME.md` and the North Star give orchestration to an "AI CEO". The directive gives governed orchestration to Digital Me and does not mention the AI CEO. Not reconciled: Founder question 1.
7. **Dot.** The directive gives Dot operational coordination, monitoring, infrastructure management and authorized remediation. No repository document defines Dot's identity, credentials or channel. `AGENTS.md` rule 9 says model processes never receive GitHub write tokens. Until the Founder defines Dot's access, Dot holds no repository authority beyond reading and proposing through reviewed changes. Founder question 2.
8. **Status vocabulary.** Four overlapping sets exist. They are mapped below without replacing any of them. Founder question 3.

| Directive (section 13) | Charter (section 11) | `AGENTS.md` |
|---|---|---|
| implemented | IMPLEMENTED | implemented / configured |
| tested | TESTED | test-passed |
| published | no separate state (merged to main) | no separate state |
| deployed | no separate state; PRODUCTION VERIFIED needs fresh evidence | no separate state |
| operational | PRODUCTION VERIFIED | live-verified |
| independently verified | INTEGRATION VERIFIED / OUTCOME VERIFIED | no separate state |

The `CLAUDE.md` labels (VERIFIED, PARTIALLY VERIFIED, NOT VERIFIED, DEGRADED, NOT OBSERVABLE) are a separate axis: they qualify any of these states by target, timestamp and test.

## 4. Durable coordination records

The directive (sections 11 and 14) requires agents to coordinate through the repository rather than shared conversation memory. The handoff ledger is the smallest record that does this with the repository's existing conventions (a JSON Schema in `agent-network/`, an operational record in `docs/operations/`).

- Before starting work, read the ledger, open pull requests and the issue's latest checkpoint.
- To hand off work, add a record with a new `handoff_id`, the acceptance criteria, the authorization reference and each recipient as `PENDING`.
- Only the receiving agent changes its own entry to `ACKNOWLEDGED` or `DECLINED`, with a reference it published itself (its commit, branch, pull request, issue comment or execution receipt). Publishing a record is not evidence of receipt. Never mark another agent's acknowledgement.
- Change a record's `status` only with evidence: `VERIFIED` needs at least one evidence reference and `BLOCKED` needs a named blocker. Replace, don't delete: a new record sets `supersedes`.
- Ledger changes go through the same signed, reviewed pull requests as code. Never put secrets, tokens, personal data or conversation transcripts in the ledger.
- `node --test scripts/agent-handoff-ledger.test.mjs` checks the ledger against the schema and checks that the directive text still matches the SHA-256 above.

## 5. Open questions for the Founder

1. **AI CEO and Digital Me:** is Digital Me the successor to the AI CEO role, its execution arm, or a separate peer under GEAS?
2. **Dot's identity and access:** which account or channel does Dot use, what may it read and change, and how will it write its acknowledgement into the ledger?
3. **Status vocabulary:** keep the four sets with the mapping above, or adopt the directive's six states as the single reporting vocabulary?
4. **Decision records and succession:** should the next step create a decision-record folder (for example `docs/decisions/`) and an owner and agent succession procedure?

## 6. Proposed edits to protected instruction files

These files are owner-controlled, so the changes are proposed here and not made in this pull request:

- `CLAUDE.md` and `AGENTS.md`, "sources of truth": add `docs/architecture/founder-directive-2026-12-12.md` (strategic baseline) and `docs/operations/agent-handoff-ledger.json` (handoffs).
- `GEMINI.md`, authority line: insert GEAS directly under the Human Owner, matching `README.md` and the directive.
- `.github/workflows/ci.yml`: add a step `node --test scripts/agent-handoff-ledger.test.mjs` so the ledger and directive hash are checked on every pull request.
