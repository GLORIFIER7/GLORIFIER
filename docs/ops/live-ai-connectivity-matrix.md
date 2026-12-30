# Live AI connectivity matrix

The `Live AI Connectivity Matrix` GitHub Actions workflow separates repository-level contract tests from live authenticated probes.

## Coverage

- OpenAI, Gemini, Anthropic, and NVIDIA Nemotron model-catalog requests with configured credentials; NVIDIA includes an anonymous control in no-inference mode.
- Optional bounded inference calls for the configured providers.
- GLORIFIER provider registry observation and an optional two-provider AI Council request.
- Authenticated, read-only A2A `ListTasks` plus the public Agent Card.
- MCP 2026-07-28 `server/discover`, `tools/list`, and a read-only `github_get_repository` call.
- GLORIFIER Neural `/api/neural/health` and `/api/neural/ready` endpoints.

Provider failover deliberately remains `NOT_VERIFIED`: the existing registry has bounded retry/fallback behavior and regression coverage, but no dedicated owner-authenticated live failover canary currently exists.

## Required GitHub configuration

Add only the secrets for integrations intended to be tested:

- `OPENAI_API_KEY`
- `GEMINI_API_KEY`
- `ANTHROPIC_API_KEY`
- `NVIDIA_API_KEY`
- `GLORIFIER_LIVE_PROBE_BEARER_TOKEN`: a short-lived, least-privilege owner or internal-service bearer accepted by GLORIFIER for AI Council and A2A read access. Never commit this value or put it in a URL.

Optional Actions variables:

- `OPENAI_MODEL`, `OPENAI_BASE_URL`
- `GEMINI_MODEL`, required before the Gemini inference probe can run. The probe has no default and never picks a model from the catalogue.
- `ANTHROPIC_MODEL`, required before the Anthropic inference probe can run.
- `NVIDIA_MODEL`, `NVIDIA_BASE_URL`
- `NVIDIA_AUTHORIZED=true`, only after NVIDIA inference has been explicitly authorized.

The workflow can be run without provider secrets. Missing credentials are reported as `NOT_CONFIGURED`; this is not a provider failure.

## NVIDIA catalogue-only verification

Use the existing protected workflow with `nvidia_catalog_only=true` and
`allow_metered_probes=false` on main, once the separate repository variable
`NVIDIA_CATALOG_PROBE_ENABLED=true` is authorized. The Founder account must
dispatch the first attempt and the existing independent environment reviewer
must approve. The global `LIVE_AI_PROBE_ENABLED` switch can remain unset.
Only the NVIDIA key is used, at the fixed NVIDIA HTTPS catalogue URL. No
generation or other live GLORIFIER checks are performed.

A publicly readable catalogue does not prove the key was accepted. The probe
compares anonymous and bearer GETs; if both succeed it reports
`CATALOG_REACHABLE_AUTH_UNVERIFIED`, not verified authentication or inference.
It also confirms whether the configured model is offered. It fails closed on
inconclusive authentication or a missing configured model. No inference, free
entitlement, production acceptance, or direct GitHub writing is established.

## Running

1. Open Actions → Live AI Connectivity Matrix → Run workflow.
2. Keep `allow_metered_probes=false` for non-inference connectivity checks.
3. Set `allow_metered_probes=true` only when the owner explicitly authorizes short inference calls and possible provider charges. The workflow performs at most one short generation request per configured provider (up to four), plus two AI Council participant generations and, when both participants succeed, one synthesis generation. The total upper bound is seven short generation calls.
4. Download the `glorifier-live-ai-connectivity-*` artifact. It records UTC observation time, commit/ref, endpoint stages, HTTP status, latency, safe request IDs, model identifiers, and response digests.

## Evidence labels

- `VERIFIED`: a scoped authenticated inference returned nonempty, normally completed text from the exact requested model, or a scoped live protocol operation returned a valid response. This is not full GATS or independent operational verification.
- `AUTHENTICATED_API_ACCESS`: the authenticated model catalogue succeeded; inference was not run.
- `CATALOG_REACHABLE_AUTH_UNVERIFIED`: NVIDIA catalogue reachable, but the anonymous control did not establish that the credential was required.
- `NOT_CONFIGURED`: a required secret or bearer was absent.
- `BLOCKED_BY_POLICY`: provider-specific authorization was not enabled.
- `PARTIALLY_VERIFIED`: only part of a protocol sequence or Council diversity condition succeeded.
- `DEGRADED_OR_NOT_CONFIGURED`: the Neural health/readiness endpoint returned a fail-closed 503.
- `NOT_VERIFIED`: no qualifying live evidence was collected.

An inference result identifies the requested `modelId`. Only an exact matching provider-reported ID is retained as `servedModel`, ignoring the Gemini resource prefix only for Gemini. `servedModelVerification` distinguishes `matches`, `differs` (a provider may resolve an alias to a dated version, or send the request to another model), and `unreported`. On a mismatch the raw provider-controlled identifier is withheld (`servedModelWithheld: true`), since an upstream field can contain an echoed credential. Mismatch or missing identity produces `PARTIALLY_VERIFIED`; missing or abnormal completion is `FAILED`. No response digest is released in those cases.

## Safety and scope

Provider keys, bearer tokens, prompts, raw completions, and upstream error bodies are never written to the evidence file. Normally completed, exact-identity inference output is represented only by its character count and SHA-256 digest. Responses are capped at 1 MB and requests time out after 15 seconds.

A2A checks only the Agent Card and authenticated read-only `ListTasks`; they do not create tasks. MCP probes only discovery, tool listing, and the repository read tool. These checks do not establish full A2A or MCP TCK conformance, streaming, cancellation, external multi-agent execution, or business authority.

Provider failover requires a separate owner-authorized, bounded live canary before it can be marked verified. Do not infer live failover from mocked or unit tests.
