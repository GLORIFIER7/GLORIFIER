# DeepSeek and Qwen interoperability review

Scope: GLR-DEEPSEEK-QWEN-UNIFIED-INTEGRATION-001. Baseline `01d5a690e59fca5aeb0c4da854e138a63f5e8ae9`. This is a source-level integration increment, not production activation or a claim of live interoperability. The three upstreams are registered as `REVIEW_ONLY` in the GEAS upstream registry with exact revisions and root license digests; no upstream packages, executable code, weights or binaries are imported.

## Capability mapping

| Capability | Existing GLORIFIER seam | This increment / remaining work |
| --- | --- | --- |
| DeepSeek plugin registration and lifecycle | SkillHub, native agent harness, GEAS grants | Reference pin only; lifecycle adapters require separate ABI/dependency and cancellation review. |
| DeepSeek session recovery, terminal events | `agent-state-store.ts`, `agent-harness.ts`, durable receipts | Bounded offline output inspection of session and final events; it cannot authenticate an execution receipt or trigger recovery. |
| Context compaction and persistent sessions | Existing context compaction and polyglot memory | Reuse existing storage, tenant boundaries and current memory revision contract; no competing store. |
| Qwen Code coding, patches, terminals | Digital Me mission ledger, Autopilot, GCEF, COORD/1 | Source architecture already supports governed repository work; Qwen Code itself is not launched. Foreground structured output recognition only. |
| Qwen Code subagents, MCP, skills | Native graph, A2A/MCP, SkillHub | No live integration; preserve exclusive mutation scheduling, scoped grants and independent publication review. |
| Qwen-Agent function calls and orchestration | Governed tool gate, AI CEO/Specialist Council, GAME | Recognize limited assistant-text snapshots only; function calls never acquire authority from a transcript. |
| Qwen-Agent RAG, multimodal and long context | World Graph, memory history and ranked retrieval; provider capabilities | Review only; verify provenance, access and resource limits before wiring adapters. |
| Qwen-Agent code interpreter | GCEF isolated execution | Do not adopt upstream unsandboxed Python execution or expose a local daemon. Governed isolation and grants are mandatory. |
| Provider discovery, routing and quotas | `src/lib/ai/provider-discovery.ts`, `registry.ts`, free contributor policy | Exact explicit DeepSeek model; Qwen documented shared and workspace-specific DashScope paths; credit-only policy matches actual eligibility; catalog refuses redirects and oversized responses. |
| Evidence | Existing protected live AI inference workflow | Exact model identity, completion and usage are distinct; no inference or deployment by offline tests. Account-side zero-cost and independently reviewed operational receipts remain required. |

Reference source: [DeepSeek Harness architecture](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/docs/architecture.md), [Qwen Code](https://github.com/QwenLM/qwen-code/blob/fc03a26a981804b78ee78ddcb12071f3290e30f2/README.md), [Qwen-Agent](https://github.com/QwenLM/Qwen-Agent/blob/31a4d36d123688581a9e9744427272b33ce940e0/README.md). Upstream root licenses are observed, not clearance for dependencies. DeepSeek is an unaudited preview, Qwen Code includes powerful tool/daemon execution, and Qwen-Agent documents code interpreter risks. Retain provider neutrality, GEAS and existing signing custody.

## Offline inspection boundary

`node scripts/inspect-agent-output.mjs <deepseek-harness|qwen-code|qwen-agent> 0 < transcript` accepts at most 1 MiB / 4,096 records. Inputs stay untrusted. It emits only format classification, digest and count. `REPORTED_COMPLETED` means an untrusted foreground transcript claims completion, and `MESSAGE_SNAPSHOT_ONLY` means a snapshot without terminal event; neither is verified or authorized. A nonzero exit indicates refusal. There is no launcher, network access, storage write, model request, automatic skill import or publication. It runs within the existing harness regression command. A future production adapter must bind actual trusted process, mission, signer, grant, session and durable receipt and reconcile ambiguous termination before retry. This small compatibility inspector is an extension to the existing Node harness, not a competing core runtime; new execution infrastructure remains Rust-first.

## Provider acceptance

All 16 registered provider IDs are represented by the existing protected probe. Official public API documentation establishes a contract, not an account entitlement or live result. At this source increment every provider remains **NOT LIVE VERIFIED**; do not dispatch without fresh account-specific evidence and separate approval of the protected run.

| Provider | Contract reference | Account-specific gate |
| --- | --- | --- |
| OpenAI | [Chat API](https://developers.openai.com/api/reference/resources/chat) | Positive API grant; no paid reload or invoice. |
| Gemini | [GenerateContent](https://ai.google.dev/api/generate-content) | Exact eligible model, project billing disabled and sufficient free quota. |
| Anthropic | [Messages API](https://platform.claude.com/docs/en/api/overview) | Actual API grant, no paid reload. |
| Meta Llama | [Local inference](https://github.com/meta-llama/llama-cookbook) | Licensed installed model and isolated existing local runtime. |
| Qwen | [Model Studio](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope) | Exact region/workspace-bound credential, positive promotional grant and charge prevention. |
| xAI | [Grok API](https://docs.grok.com/overview) | Exact supported endpoint and free grant; new documented origin needs contract review. |
| Mistral | [API](https://docs.mistral.ai/api/) | Positive promotional grant, no billing. |
| DeepSeek | [API](https://api-docs.deepseek.com/) | Explicit supported model and grant. |
| Groq | [API](https://console.groq.com/docs/openai) | Current free developer plan and model quota. |
| Together | [API](https://docs.together.ai/docs/inference/openai-compatibility) | Positive promotional grant. |
| Fireworks | [API](https://docs.fireworks.ai/api-reference/post-chatcompletions) | Positive promotional grant. |
| OpenRouter | [Free models](https://openrouter.ai/collections/free-models) | Unfunded account, exact free model, account limits. Dynamic `openrouter/free` is not an exact model identity. |
| Hugging Face | [Inference pricing](https://huggingface.co/docs/inference-providers/pricing) | Remaining included credit, no paid continuation. |
| LLMsRelay | [Gateway](https://llmsrelay.com/) | Verified positive grant, no spend. |
| NVIDIA | [NIM API](https://docs.api.nvidia.com/nim/reference/llm-apis) | Active non-production developer entitlement, exact requested/served model. |
| Ollama | [Local API](https://docs.ollama.com/api/chat) | Installed model, isolated existing no-egress runtime; separately verify deployed adapter path. |

Do not reinterpret provider configuration, HTTP model-list access, synthetic fixtures, free-tier marketing, or a subscription as proof of live inference, cost or durable task execution. For live acceptance, record exact immutable source/deployment, scoped grant, model catalog, bounded output, terminal reason, independent reviewer, usage/request evidence and reconciled account-side billing, with secret redaction. The open issues #471, #1034 and #1468 cannot be closed by this increment. No automatic provider fallback, new daemon, production deployment, credentials or spending is authorized by source registration.
