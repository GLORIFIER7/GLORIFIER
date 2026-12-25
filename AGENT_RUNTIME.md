# GLORIFIER Agent-to-Agent Runtime

GLORIFIER is an AI-to-AI application first. The browser is an optional observability client, not the system of record.

## Runtime
- Agent discovery: `GET /api/agents`
- Submit task: `POST /api/agents/tasks`
- Task status: `GET /api/agents/tasks/:id`
- Protocol manifest: `GET /.well-known/glorifier-agent.json`

## Protocol
GLORIFIER-A2A-v1 uses task-oriented JSON over HTTP. It is intentionally compatible with the same conceptual model used by modern agent interoperability protocols: capability discovery, delegation, task lifecycle, artifacts, and explicit authorization boundaries. A2A is an open protocol for agent collaboration, while MCP focuses on agent-to-tool/context integration.

## Design
AI CEO -> delegates -> GPT/Gemini/specialists -> evidence/artifact -> synthesis -> human approval boundary.

No agent may autonomously merge code, deploy production, expose secrets, or make financial/legal commitments.


## Persistent Autopilot mission control

The authenticated mission-control API is available at:

- `GET /api/autopilot/status` — reports durable persistence and explicitly reports which autonomy capabilities are and are not enabled.
- `POST /api/autopilot/missions` — creates a durable mission. Supply an `Idempotency-Key` header and an `objective` field. This only records the mission; it does not claim that planning or execution has started.
- `GET /api/autopilot/missions` — lists missions visible to the authorized owner/internal service.
- `GET /api/autopilot/missions/:id` — retrieves an authorized mission.

Mission records are requester-scoped and idempotent. Mission state changes use optimistic version checks. Workers claim queued missions with bounded leases. An expired lease first moves to `reconciliation-required`. The recovery policy may requeue only an explicitly allowlisted, idempotent read-only GitHub step, and only for one bounded retry; other work remains quarantined. A step marked `irreversible` requires an explicit approval record before it can be claimed. Completion requires evidence references and records verification separately from completion.

The mission ledger provides durable state, requester scoping, idempotent creation, optimistic concurrency, bounded leases, evidence references, and crash reconciliation. Provider-backed planning, bounded read-only inspection, and optional branch-scoped GitHub maintenance are described in the `Native bounded agent graph` section below.

### Native bounded agent graph

New Autopilot plans use a validated directed acyclic graph (DAG) carried inside the existing mission payload. Each step can declare `dependsOn` prerequisite step IDs. The validator rejects duplicate IDs, unknown/self/duplicate dependencies, cycles, unsupported effects and graphs larger than six nodes. Plans from before dependency support remain sequential by default.

The scheduler releases a step only after each prerequisite is completed with verified evidence. It may dispatch up to two independent read-only GitHub steps concurrently. Mutating and irreversible steps are serialized; the existing capability authorization, GEAS, isolated-branch writer and human approval controls remain mandatory. Claims and completion writes are serialized through the mission store's optimistic version checks. All in-flight steps settle before a failed wave is moved into reconciliation, and successful siblings are recorded before failure handling.

Dependencies are stored in the existing JSONB mission payload, so this feature does not require a new database, scheduler, hosted platform, paid service, or schema migration. This graph contract is not a claim that every third-party agent framework is connected or that external A2A/MCP conformance has been completed.

### Digital Me agent proposal intake

Agents using a repository-authorized GitHub App bot can submit a same-repository pull request targeting `main`. The bot comments `/glorifier propose <40-character head SHA>` on a pull request it authored. The existing Digital Me coding intake workflow checks the event actor against the repository variable `DIGITAL_ME_AGENT_ALLOWED_BOT_IDS`, a comma-separated list of numeric GitHub bot account IDs. The job requires both `DIGITAL_ME_ADMISSION_ENABLED=true` and `DIGITAL_ME_AGENT_INTAKE_ENABLED=true`. Removing the bot account ID disables new submissions from that account.

The workflow reads back the unedited comment, exact pull request head, and current verified signed `main` commit before opening the dedicated admission store. It stores a blocked mission with the submitter and source snapshot. The provider behind the bot is not part of the authorization decision. A separate GEAS execution grant and independent review remain required. This intake has no signing credential, model inference, or publication permissions.

### Unified observation intake

The system daemon now submits component failures to the same persistent mission ledger through `src/lib/autopilot-observation-intake.ts`. Observation sources are allowlisted (daemon components, continuous improvement, CI, GEAS, providers, integrations, security, opportunities, agent runtime, and business operations). Each event is bounded, timestamp-validated, credential-redacted, and assigned a deterministic source-scoped idempotency key. The event is stored as an investigation mission; intake does not start execution or bypass AI CEO planning, GEAS/GATS policy, capability authorization, budget controls, or human approval. Observation text is explicitly untrusted data and cannot become an instruction to the executor.

The daemon records an observation mission when a scheduled component throws and durable mission storage is available. Repeated failures with the same component, hourly window, and error digest deduplicate to one mission. If mission storage is unavailable, the daemon retains its component error in its in-memory health snapshot; it cannot claim durable incident intake. This is an initial internal observation source, not proof that every CI workflow, external provider, or business subsystem already publishes events. Event-driven triggers and non-GitHub external action adapters remain unimplemented.


## Governed Autopilot orchestration

The persistent mission engine is connected to the GLORIFIER AI CEO policy, Specialist Council, provider orchestrator/registry, persistent A2A task runtime, capability authorization, GEAS policy engine, and GitHub adapters. Long-running provider and A2A operations now run under a renewable mission lease. Compare-and-swap state transitions pause and drain the heartbeat before updating the mission version. Planning failures are recorded immediately; uncertain execution is moved to `reconciliation-required`.

With no write credential, the AI CEO can plan only four bounded read operations on the public `GLORIFIER7/GLORIFIER` repository:

- `github.get_repository` — repository metadata.
- `github.list_pull_requests` — bounded pull-request listing.
- `github.list_workflow_runs` — bounded workflow-run listing.
- `github.read_file` — bounded text-file reads at an explicit branch, tag, or commit.

The owner-controlled GitHub App enables three additional repository operations. Configure `GLORIFIER_GITHUB_APP_ID`, `GLORIFIER_GITHUB_APP_INSTALLATION_ID`, `GLORIFIER_GITHUB_APP_PRIVATE_KEY` and `GLORIFIER_GITHUB_APP_SLUG` on the backend. The model and browser never receive the short-lived installation token. The adapter is fixed to this repository and the GitHub HTTPS API origin. It can create a branch in the `autopilot/mission-*` namespace from `main`, update at most two previously inspected source files on that branch, and open one draft pull request back to `main`. File paths are restricted to `src/`, `scripts/`, `tests/`, `docs/`, `AGENT_RUNTIME.md`, and `README.md` (GitHub Actions workflows are excluded from autonomous writes); secrets, environment files, dependency manifests, lockfiles, generated files, and out-of-scope paths are rejected. The current file must still match the SHA-256 captured during preflight inspection or the update is refused. A new or uninspected file cannot be created by this adapter.

Limit the installation to `GLORIFIER7/GLORIFIER`. The app may request Contents and Pull requests read/write and optional Metadata read-only. Keep the private key in backend secret storage. Never place it in a `VITE_*` variable, client bundle, public Worker variable, source file, issue, log, or prompt. No GitHub Administration, Actions dispatch, secrets, deployments, package publishing, merge, wallet, billing, or financial permission is used.

Each plan is bounded to six steps. A repair plan must create its exact mission-scoped branch first, re-read each target file on that branch, update only the inspected paths with their preflight content hash, and create a draft PR last. Each step is checked by capability authorization and GEAS before dispatch. A second verifier makes a fresh GitHub REST read and compares the resulting branch reference, file SHA, or pull-request metadata with the adapter result. SHA-256 evidence, verifier identity, timestamp, and source URL are stored with the completed step. The A2A analysis artifact is supplementary, not external proof. The verifier is a separate code path but shares GitHub as its trust domain; it is not independent third-party attestation.

Recovery quarantines expired leases first. Only unfinished, explicitly read-only, idempotent GitHub operations may be requeued for one bounded retry. Any interrupted branch/file/PR mutation remains in `reconciliation-required`; write operations are never replayed automatically because a commit may already have been created. The adapter cannot merge a PR or deploy a production release. Draft PRs require human review, successful CI, and a separate human-controlled merge. High-impact, irreversible, financial, legal, security, production, credential, and destructive actions remain outside autonomous authority.

The daemon processes at most one due mission per cycle. Runtime readiness still requires durable mission storage, persistent A2A storage, an A2A signing secret, an eligible provider and the free-tier controls below. The write adapter requires the GitHub App settings. Configuration alone is insufficient because the code cannot prove that the deployed secret has valid repository permissions without a live runtime write-and-readback check. Event-driven triggers, non-GitHub external adapters, a second trust domain, and production deployment automation are not claimed as implemented.

**Repository Autopilot inference cost and egress gate**

Repository Autopilot defaults to disabled. The general inference authorization helper is not the repository free-only admission gate; enabling general paid inference or broad external egress would disqualify this mode. The owner must explicitly set `GLORIFIER_REPOSITORY_AI_FREE_ONLY=true`, `GLORIFIER_REPOSITORY_PUBLIC_CODE_EGRESS=true`, `GLORIFIER_MONTHLY_AI_BUDGET_USD=0` and `GLORIFIER_PAID_INFERENCE_AUTHORIZED=false`. Keep `GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS=false` (or unset); only specifically approved public repository content may leave the service. Configure the server-only `GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON` with an owner-attested JSON array (or object keyed by provider ID). Each entry must contain the exact provider, model and endpoint, `status: "owner-attested"`, the eligible entitlement mode and official evidence URL, fresh `attestedAt` (within 24 hours), future bounded `expiresAt`, zero paid budget, disabled billing, top-up, invoicing and paid fallback, positive bounded request/token limits, and all provider-specific entitlement facts required by [the runtime policy](src/lib/ai/repository-contributor-policy.mjs). Use the actual verified account limits; do not copy hypothetical attestations or treat an owner attestation as independent vendor verification. Missing, stale or invalid evidence leaves the provider ineligible; for Gemini configure an explicit `GEMINI_MODEL`, since blank or `auto` cannot select a default. Missing authorization leaves work queued. Paid fallback is disabled.

Before including the exact mission ID in `GLORIFIER_REPOSITORY_PUBLIC_CONTENT_APPROVED_MISSION_IDS_JSON`, the owner must verify that the complete mission objective and all context (including derived prompts, instructions, retrieved material and tool results) are public before egress. The mission-ID allowlist is not a privacy filter: it checks an ID, not whether the objective or derived context is public, and does not classify or redact that content. Never include credentials, private or customer data, or other nonpublic material. If any context is private, sensitive, unknown or changes after verification, do not authorize egress; withhold or revoke the mission approval until the complete context is verified public again. If that guarantee cannot be made, keep the mission ineligible for provider egress.

## Native core implementation policy

Agents implementing new execution, recovery, resource accounting, or other core infrastructure must follow the [Rust-first engineering policy](docs/architecture/rust-first-core.md). The existing governed executor and persistence contracts remain authoritative; native components cannot create grants, replay ambiguous external actions or replace the scheduler.
