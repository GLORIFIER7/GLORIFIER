# Governed autonomous engineering capability assessment

Baseline: GitHub-verified signed main `456870e79b803442b65dc03e08dd2c07fa0f023a`, tree `af2e08460bf4a1544edf98565d2e34c7a4d21fff`. This integration is a scoped improvement, not a claim of feature parity or operational acceptance.

## Native operator surface

The `glorifier` npm executable (or `node scripts/glorifier-cli.mjs`) uses the existing Autopilot API, not an independent agent or permission system. `--help` needs no service or credentials. To use it, explicitly configure `GLORIFIER_CLI_ORIGIN` as an isolated, trusted local `http://127.0.0.1:<port>` server and `GLORIFIER_CLI_TOKEN` as a valid owner bearer from the supported authentication system; do not put the token in command arguments, source, logs or shell history. The executable never discovers a token or follows a redirect and accepts no non-loopback origin. It returns JSON on successful server confirmation or a nonzero exit with a bounded diagnostic, without retrying ambiguous writes.

- `glorifier status` / `glorifier missions`: server status and mission list.
- `glorifier plan <idempotency-key> <objective>`: durable mission admission only; requires the server to confirm `accepted: true` and `executionStarted: false`. Reuse the same idempotency key after an ambiguous response; do not reuse it for different content.
- `glorifier report <mission-id>`: existing governed mission report.
- `glorifier cancel <mission-id> <reason>`: existing owner-only cancellation, not independent authorization.

This CLI does not approve, execute, invoke a model, publish or merge. It does not offer arbitrary shell/filesystem access, unsupported coding commands, an unrestricted remote server, or an interactive agent conversation. The web workspace now mounts the same native MissionControl used by AI CEO; denied or invalid reads clear the list/report, hide action controls, and do not show stale mission metadata. While the list is read again, the last confirmed list and anything already typed stay in place, and every action waits for the answer. The actual backend continues to enforce every permission.

## 13-priority matrix

| Priority | Evidence classification | Implemented / remaining acceptance |
|---|---|---|
| P0-01 CLI | PARTIALLY VERIFIED | Bounded native mission CLI; loopback contract fixtures. Interactive coding, streaming, context, editing, provider/memory/diff and cross-platform executable acceptance remain unverified. |
| P0-02 code generation | PARTIALLY VERIFIED | Existing reviewed patch and agent harness contracts; reviewed owner publication can accept up to eight exact existing paths, while scheduler recipes remain narrower. General novel code creation, arbitrary multi-file changes and conflicts under independently authorized scope remain blocked. No blanket limit increase. |
| P0-03 secure execution | PARTIALLY VERIFIED | Existing GCEF/agent harness and defensive assurance source contracts. Actual host containment/egress, resource limits and process-tree cleanup require independently approved isolated host. |
| P0-04 diagnose and repair | PARTIALLY VERIFIED | Five reviewed repair recipes and repair receipts, not an unrestricted autonomous engineer. Runtime-generated novel solution, test synthesis and bounded repair still unverified. |
| P0-05 unattended/recovery | PARTIALLY VERIFIED | Native scheduler published #1667. After #1687, [scheduler run 53106290103](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/53106290103) reported one reconciled mission; its public log does not name that mission, so the exact durable identity remains unbound here. Scheduler on baseline has zero eligible missions; interruption recovery is not authorized. This change rejects altered persisted scope in recovery acknowledgements, without activation. |
| P0-06 unseen-objective proof | BLOCKED | No independent GLORIFIER-native novel code/test/signed PR lifecycle. Requires actual authorized zero-cost inference or eligible local model, verified sandbox and durable execution; externally delegated changes do not count. |
| P1-07 providers | PARTIALLY VERIFIED | Native source adapters and protected probe contracts; each actual provider/model, entitlement, usage and billed fallback requires independent current proof. See provider table. |
| P1-08 specialist agents | PARTIALLY VERIFIED | Workforce orchestration, AI CEO/Council and governed delegation contracts; exact-main local lifecycle uses simulated integrations and real isolated PostgreSQL. Concurrent autonomous coding and independent reviewer separation not demonstrated live. |
| P1-09 memory | PARTIALLY VERIFIED | Polyglot snapshot/restore, integrity, ranked lexical retrieval and compaction; no authenticated cross-agent native recall integration or production capacity proof. Whole-scope export cannot be delegated to a narrower caller. |
| P1-10 interoperability | PARTIALLY VERIFIED | Real local HTTP/PostgreSQL lifecycle exercises durable A2A readback after restart, denial across principals; source steps now explicitly check submission HTTP 202. Official staging A2A and modern MCP incomplete; external independent client, COORD/1 and GCEF live proof remain blocked. |
| P2-11 IDE | NOT IMPLEMENTED | External editor link is not a native VS Code extension. |
| P2-12 web workspace | PARTIALLY VERIFIED | Existing public GitHub revision observations and native governed mission controls; no native arbitrary repository editor/terminal, multi-file editing or Git publication UI. |
| P2-13 platforms | PARTIALLY VERIFIED | Existing Linux source CI, responsive web and Android build. Real Windows/macOS/WSL2/Android device and cross-platform CLI/IDE execution not independently tested. |

## Provider-by-provider boundary

The registered adapter contracts identify OpenAI, Google Gemini, Anthropic, Meta Llama, Alibaba Qwen, xAI, Mistral, DeepSeek, Groq, Together, Fireworks, OpenRouter, Hugging Face, LLMsRelay, NVIDIA NIM and Ollama. For each of these 16, adapter-level evidence is separate from operational verification: actual zero-cost inference, served identity, live failover and account reconciliation are **BLOCKED** pending current provider-specific authorization, enforced no-spend limits and isolated receipt evidence. Ollama additionally requires eligible authorized local model and hardware. Xiaomi MiMo is a separate 17th disabled adapter; no credential read, network request or activation permitted until qualifying zero-cost evidence. No provider credentials or inference were used by the CLI fixture. See [GATS provider acceptance](../ops/gats-provider-acceptance.md).

## Comparison boundary

[OpenAI Codex platform](https://developers.openai.com/blog/codex-as-a-platform) describes a shared coding harness, headless `codex exec`, IDE/app and SDK event/session integration. [Claude Code overview](https://code.claude.com/docs/en/overview), [execution mechanics](https://code.claude.com/docs/en/how-claude-code-works) and [sandboxing](https://code.claude.com/docs/en/sandboxing) describe interactive and headless engineering, IDE, permissions and checkpoints. GLORIFIER implements original governed mission and evidence infrastructure. Its existing reviewed recipe publisher, mission CLI and workspace controls are narrower; they are not evidence of comparable autonomous repository comprehension, editing, streaming, tool execution or independently verified novel repairs. No proprietary source, private prompts or protocols were imported.

The baseline's #1689 exact-head hosted database job [164541823056](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/53135670281/job/164541823056) and merged-main job [164547037075](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/53137327907/job/164547037075) each passed all 18 lifecycle checks using real loopback HTTP and disposable PostgreSQL, simulated providers/GitHub/sign-in. Their prior submit status was not asserted. The new CLI and 202 assertions extend that existing test, not a second control plane. Their final-revision hosted results must be read back separately.

## Verification and rollback

Run `node --test digital-me/test/glorifier-cli.test.mjs digital-me/test/dispatcher-interruption-recovery.test.mjs digital-me/test/dispatcher-scheduler-runtime.test.mjs`, `npm run test:digital-me`, `npm run lint`, `npm run build`, and the existing Playwright homepage and isolated mission lifecycle suites. The existing required checks and independent final-head review remain mandatory. Use a disposable PostgreSQL and only synthetic sign-in/model/GitHub fixtures for the lifecycle suite; never use production credentials or read/write production data. The rollback is a source revert of this PR (no schema, credential, deployment or policy change). Retain review and failure evidence; no source test constitutes live provider, deployment, signed native engineering or host containment verification.
