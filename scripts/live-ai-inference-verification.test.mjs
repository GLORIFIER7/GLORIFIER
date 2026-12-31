import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  LIVE_AI_PROVIDER_IDS,
  verifySelectedLiveAiProvider,
} from "./live-ai-inference-verification.mjs";

const workflow = readFileSync(new URL("../.github/workflows/live-ai-inference-verification.yml", import.meta.url), "utf8");
const now = new Date();
const attestation = {
  providerId: "openai",
  mode: "promotional-credits",
  status: "owner-attested",
  evidenceUrl: "https://platform.openai.com/docs/guides/rate-limits",
  attestedAt: new Date(now.getTime() - 60_000).toISOString(),
  expiresAt: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(),
  monthlyPaidSpendLimitUsd: 0,
  autoTopUpEnabled: false,
  payAsYouGoEnabled: false,
  paidFallbackEnabled: false,
  monthlyInvoicingEnabled: false,
  billingEnabled: false,
  requestsPerMinute: 2,
  requestsPerDay: 2,
  maxTokensPerDay: 128,
  maxInputTokens: 1024,
  maxOutputTokens: 16,
  endpointUrl: "https://api.openai.com/v1",
  modelId: "gpt-4o",
  remainingFreeCreditsUsd: 1,
};

test("live inference selector includes every registered GLORIFIER provider", () => {
  const expected = [
    "openai", "gemini", "anthropic", "meta", "qwen", "xai", "mistral",
    "deepseek", "groq", "together", "fireworks", "openrouter",
    "huggingface", "llmsrelay", "nvidia", "ollama",
  ];
  assert.deepEqual(LIVE_AI_PROVIDER_IDS, expected);
  for (const providerId of expected) {
    assert.ok(workflow.includes("          - " + providerId), "workflow dispatch must offer " + providerId);
  }
});

test("secret-bearing workflow is owner-only, main-only, protected, and manually opt-in", () => {
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /github\.actor_id == '32674233'/);
  assert.match(workflow, /github\.run_attempt == 1/);
  assert.match(workflow, /vars\.LIVE_AI_PROBE_ENABLED == 'true'/);
  assert.match(workflow, /allow_free_inference:[\s\S]*?default: false/);
  assert.match(workflow, /environment: live-ai-probe/);
  assert.match(workflow, /verify-live-ai-probe-environment\.mjs/);
  assert.match(workflow, /GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON/);
  assert.match(workflow, /permissions:\n      contents: read/);
  assert.doesNotMatch(workflow, /schedule:/);
  assert.doesNotMatch(workflow, /pull-requests: write|contents: write|gh pr merge|--auto/);
  assert.match(workflow, /inputs\.provider == 'meta'/);
  assert.match(workflow, /inputs\.provider == 'ollama'/);
  assert.match(workflow, /glorifier-local-ai/);
  assert.match(workflow, /OPENAI_API_KEY:\s*\$\{\{\s*inputs\.provider == 'openai'/);
  assert.match(workflow, /OPENAI_MODEL:\s*\$\{\{\s*inputs\.provider == 'openai' && inputs\.model/);
  assert.ok(workflow.includes("group: live-ai-inference-verification-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}"));
  assert.equal((workflow.match(/vars\.LIVE_AI_PROBE_ENABLED == 'true'/g) || []).length, 2);
});

test("inference is denied before network access unless the owner explicitly opts in", async () => {
  let calls = 0;
  const result = await verifySelectedLiveAiProvider("openai", {
    ALLOW_FREE_INFERENCE: "false",
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([attestation]),
    OPENAI_API_KEY: "test-key",
    OPENAI_MODEL: "gpt-4o",
  }, { now, fetchImpl: async () => { calls += 1; throw new Error("must not call network"); } });

  assert.equal(result.status, "BLOCKED_BY_POLICY");
  assert.equal(result.reason, "explicit-free-inference-opt-in-required");
  assert.equal(calls, 0);
});

test("missing or non-zero-budget owner attestations deny inference before network access", async () => {
  let calls = 0;
  const unsafe = { ...attestation, monthlyPaidSpendLimitUsd: 0.01 };
  const result = await verifySelectedLiveAiProvider("openai", {
    ALLOW_FREE_INFERENCE: "true",
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([unsafe]),
    OPENAI_API_KEY: "test-key",
    OPENAI_MODEL: "gpt-4o",
  }, { now, fetchImpl: async () => { calls += 1; throw new Error("must not call network"); } });

  assert.equal(result.status, "BLOCKED_BY_POLICY");
  assert.equal(calls, 0);
});

test("one explicitly authorized provider is verified with a bounded request and redacted evidence", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (init.method === "GET") {
      return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 });
    }
    return new Response(JSON.stringify({
      model: "gpt-4o",
      choices: [{ message: { content: "GLORIFIER_RUNTIME_PROBE_OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
    }), { status: 200 });
  };

  const result = await verifySelectedLiveAiProvider("openai", {
    ALLOW_FREE_INFERENCE: "true",
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([attestation]),
    OPENAI_API_KEY: "test-provider-secret",
    OPENAI_MODEL: "gpt-4o",
  }, { now, fetchImpl });

  assert.equal(result.status, "VERIFIED");
  assert.equal(result.providerId, "openai");
  assert.equal(result.modelId, "gpt-4o");
  assert.equal(result.inferenceExecuted, true);
  assert.equal(calls.length, 2, "one model-catalogue read and one generation request only");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[1].init.method, "POST");
  assert.equal(calls[1].init.redirect, "error");
  const body = JSON.parse(calls[1].init.body);
  assert.ok(body.max_tokens <= 16);
  assert.equal(body.messages[0].content, "Return exactly this token and nothing else: GLORIFIER_RUNTIME_PROBE_OK");
  assert.equal(JSON.stringify(result).includes("test-provider-secret"), false);
  assert.equal(JSON.stringify(result).includes("GLORIFIER_RUNTIME_PROBE_OK"), false);
  assert.match(result.responseSha256, /^[a-f0-9]{64}$/);
});

test("Gemini uses its native generateContent contract and exact attested endpoint", async () => {
  const geminiAttestation = {
    ...attestation,
    providerId: "gemini",
    mode: "vendor-free-tier",
    evidenceUrl: "https://ai.google.dev/gemini-api/docs/rate-limits",
    billingEnabled: false,
    modelFree: true,
    endpointUrl: "https://generativelanguage.googleapis.com/v1beta",
    modelId: "gemini-3.1-flash-lite",
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return init.method === "GET"
      ? new Response(JSON.stringify({ models: [{ name: "models/gemini-3.1-flash-lite", supportedGenerationMethods: ["generateContent"] }] }), { status: 200 })
      : new Response(JSON.stringify({ modelVersion: "gemini-3.1-flash-lite", candidates: [{ content: { parts: [{ text: "GLORIFIER_RUNTIME_PROBE_OK" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, thoughtsTokenCount: 3, totalTokenCount: 20, private_field: "fixture-private-counter" } }), { status: 200 });
  };
  const result = await verifySelectedLiveAiProvider("gemini", {
    ALLOW_FREE_INFERENCE: "true",
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([geminiAttestation]),
    GEMINI_API_KEY: "test-gemini-secret",
    GEMINI_MODEL: "gemini-3.1-flash-lite",
  }, { now, fetchImpl });

  assert.equal(result.status, "VERIFIED");
  assert.deepEqual(result.usage, { promptTokenCount: 12, candidatesTokenCount: 5, thoughtsTokenCount: 3, totalTokenCount: 20 });
  assert.equal(JSON.stringify(result).includes("fixture-private-counter"), false);
  assert.match(calls[1].url, /:generateContent$/);
  assert.equal(new Headers(calls[1].init.headers).get("x-goog-api-key"), "test-gemini-secret");
  assert.equal(JSON.stringify(result).includes("test-gemini-secret"), false);
});

test("the evidence keeps the attested model and the model that answered apart", async () => {
  const geminiAttestation = {
    ...attestation, providerId: "gemini", mode: "vendor-free-tier", modelFree: true, modelId: "attested-model",
    evidenceUrl: "https://ai.google.dev/gemini-api/docs/rate-limits",
    endpointUrl: "https://generativelanguage.googleapis.com/v1beta",
  };
  const verify = (providerId, owner, env, catalog, reply) => verifySelectedLiveAiProvider(providerId, {
    ALLOW_FREE_INFERENCE: "true", GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([owner]), ...env,
  }, { now, fetchImpl: async (_url, init) => new Response(JSON.stringify(init.method === "GET" ? catalog : reply), { status: 200 }) });
  const gemini = (report) => verify("gemini", geminiAttestation, { GEMINI_API_KEY: "test-key" },
    { models: [{ name: "models/attested-model" }] },
    { candidates: [{ content: { parts: [{ text: "GLORIFIER_RUNTIME_PROBE_OK" }] }, finishReason: "STOP" }], ...report });
  const openai = (report) => verify("openai", attestation, { OPENAI_API_KEY: "test-key" },
    { data: [{ id: "gpt-4o" }] },
    { choices: [{ message: { content: "GLORIFIER_RUNTIME_PROBE_OK" }, finish_reason: "stop" }], ...report });
  const models = (result) => [result.status, result.modelId, result.servedModel, result.servedModelVerification];

  assert.deepEqual(models(await gemini({ modelVersion: "another-model" })), ["PARTIALLY_VERIFIED", "attested-model", null, "differs"]);
  assert.deepEqual(models(await gemini({ modelVersion: "models/attested-model" })), ["VERIFIED", "attested-model", "models/attested-model", "matches"]);
  assert.deepEqual(models(await gemini({})), ["PARTIALLY_VERIFIED", "attested-model", null, "unreported"]);
  assert.deepEqual(models(await openai({ model: "gpt-4o-2024-08-06" })), ["PARTIALLY_VERIFIED", "gpt-4o", null, "differs"]);
});

test("Anthropic model catalogue preserves its query string and uses the Messages API", async () => {
  const anthropicAttestation = {
    ...attestation,
    providerId: "anthropic",
    evidenceUrl: "https://platform.claude.com/docs/en/api/rate-limits",
    endpointUrl: "https://api.anthropic.com/v1",
    // Historical fixture for receipt compatibility only. This retired model is not a live default.
    modelId: "claude-sonnet-4-5",
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return init.method === "GET"
      ? new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-5" }] }), { status: 200 })
      : new Response(JSON.stringify({ model: "claude-sonnet-4-5", content: [{ type: "text", text: "GLORIFIER_RUNTIME_PROBE_OK" }], stop_reason: "end_turn" }), { status: 200 });
  };
  const result = await verifySelectedLiveAiProvider("anthropic", {
    ALLOW_FREE_INFERENCE: "true",
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([anthropicAttestation]),
    ANTHROPIC_API_KEY: "test-anthropic-secret",
    ANTHROPIC_MODEL: "claude-sonnet-4-5",
  }, { now, fetchImpl });

  assert.equal(result.status, "VERIFIED");
  assert.equal(new URL(calls[0].url).searchParams.get("limit"), "100");
  assert.ok(calls[1].url.endsWith("/messages"));
  assert.equal(new Headers(calls[1].init.headers).get("anthropic-version"), "2023-06-01");
  assert.equal(JSON.stringify(result).includes("test-anthropic-secret"), false);
});

test("missing owner attestation denies inference before network access", async () => {
  let calls = 0;
  const result = await verifySelectedLiveAiProvider("openai", {
    ALLOW_FREE_INFERENCE: "true", OPENAI_API_KEY: "test-key", OPENAI_MODEL: "gpt-4o",
  }, { now, fetchImpl: async () => { calls += 1; throw new Error("must not call network"); } });
  assert.equal(result.status, "BLOCKED_BY_POLICY");
  assert.equal(calls, 0);
});

test("a full echoed probe prompt is not accepted as a successful response", async () => {
  const fetchImpl = async (_url, init) => init.method === "GET"
    ? new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 })
    : new Response(JSON.stringify({ choices: [{ message: { content: "Return exactly this token and nothing else: GLORIFIER_RUNTIME_PROBE_OK" } }] }), { status: 200 });
  const result = await verifySelectedLiveAiProvider("openai", {
    ALLOW_FREE_INFERENCE: "true", GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([attestation]),
    OPENAI_API_KEY: "test-key", OPENAI_MODEL: "gpt-4o",
  }, { now, fetchImpl });
  assert.equal(result.status, "FAILED");
  assert.equal(result.reason, "verification-marker-not-returned");
});

test("probe bytes are not compared with the attested input-token count", async () => {
  const bounded = { ...attestation, maxInputTokens: 100 };
  const fetchImpl = async (_url, init) => init.method === "GET"
    ? new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 })
    : new Response(JSON.stringify({ model: "gpt-4o", choices: [{ message: { content: "GLORIFIER_RUNTIME_PROBE_OK" }, finish_reason: "stop" }] }), { status: 200 });
  const result = await verifySelectedLiveAiProvider("openai", {
    ALLOW_FREE_INFERENCE: "true", GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([bounded]),
    OPENAI_API_KEY: "test-key", OPENAI_MODEL: "gpt-4o",
  }, { now, fetchImpl });
  assert.equal(result.status, "VERIFIED");
});
test("Together AI uses its documented default base URL when no override is set", async () => {
  const config = { ...attestation, providerId: "together", evidenceUrl: "https://docs.together.ai/docs/rate-limits", endpointUrl: "https://api.together.ai/v1", modelId: "meta-llama/Llama-3.3-70B-Instruct-Turbo" };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    return init.method === "GET" ? new Response(JSON.stringify({ data: [{ id: config.modelId }] }), { status: 200 }) : new Response(JSON.stringify({ model: config.modelId, choices: [{ message: { content: "GLORIFIER_RUNTIME_PROBE_OK" }, finish_reason: "stop" }] }), { status: 200 });
  };
  const result = await verifySelectedLiveAiProvider("together", { ALLOW_FREE_INFERENCE: "true", GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([config]), TOGETHER_API_KEY: "test-key", TOGETHER_MODEL: config.modelId }, { now, fetchImpl });
  assert.equal(result.status, "VERIFIED");
  assert.equal(new URL(calls[0]).origin, "https://api.together.ai");
});

test("Fireworks uses its documented default base URL when no override is set", async () => {
  const config = { ...attestation, providerId: "fireworks", evidenceUrl: "https://docs.fireworks.ai", endpointUrl: "https://api.fireworks.ai/inference/v1", modelId: "accounts/fireworks/models/llama-v3p1-8b-instruct" };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    return init.method === "GET" ? new Response(JSON.stringify({ data: [{ id: config.modelId }] }), { status: 200 }) : new Response(JSON.stringify({ model: config.modelId, choices: [{ message: { content: "GLORIFIER_RUNTIME_PROBE_OK" }, finish_reason: "stop" }] }), { status: 200 });
  };
  const result = await verifySelectedLiveAiProvider("fireworks", { ALLOW_FREE_INFERENCE: "true", GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([config]), FIREWORKS_API_KEY: "test-key", FIREWORKS_MODEL: config.modelId }, { now, fetchImpl });
  assert.equal(result.status, "VERIFIED");
  assert.equal(new URL(calls[0]).origin, "https://api.fireworks.ai");
});

test("OpenRouter inference request explicitly disables upstream provider fallback", async () => {
  const config = { ...attestation, providerId: "openrouter", mode: "free-model", evidenceUrl: "https://openrouter.ai/docs", endpointUrl: "https://openrouter.ai/api/v1", modelId: "openrouter/free", billingEnabled: false, creditsPurchased: false, requestsPerMinute: 20, requestsPerDay: 50 };
  let posted = null;
  const fetchImpl = async (_url, init) => init.method === "GET" ? new Response(JSON.stringify({ data: [{ id: "openrouter/free" }] }), { status: 200 }) : (posted = JSON.parse(init.body), new Response(JSON.stringify({ model: "fixture-served:free", choices: [{ message: { content: "GLORIFIER_RUNTIME_PROBE_OK" }, finish_reason: "stop" }] }), { status: 200 }));
  const result = await verifySelectedLiveAiProvider("openrouter", { ALLOW_FREE_INFERENCE: "true", GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([config]), OPENROUTER_API_KEY: "test-key", OPENROUTER_MODEL: "openrouter/free" }, { now, fetchImpl });
  assert.equal(result.status, "PARTIALLY_VERIFIED");
  assert.equal(result.servedModelVerification, "differs");
  assert.equal(posted.provider.allow_fallbacks, false);
});

test("an explicit model override must match the owner-attested model", async () => {
  let calls = 0;
  const result = await verifySelectedLiveAiProvider("openai", { ALLOW_FREE_INFERENCE: "true", GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([attestation]), OPENAI_API_KEY: "test-key", OPENAI_MODEL: "unattested-model" }, { now, fetchImpl: async () => { calls += 1; throw new Error("must not call network"); } });
  assert.equal(result.status, "BLOCKED_BY_POLICY");
  assert.equal(result.reason, "configured-model-does-not-match-owner-attestation");
  assert.equal(calls, 0);
});
test("configured endpoint and exact model must match the current attestation", async () => {
  let calls = 0;
  const result = await verifySelectedLiveAiProvider("openai", {
    ALLOW_FREE_INFERENCE: "true",
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([attestation]),
    OPENAI_API_KEY: "test-key",
    OPENAI_BASE_URL: "https://example.com/v1",
    OPENAI_MODEL: "gpt-4o",
  }, { now, fetchImpl: async () => { calls += 1; throw new Error("must not call network"); } });

  assert.equal(result.status, "BLOCKED_BY_POLICY");
  assert.equal(calls, 0);
});

test("provider errors never trigger a second provider or a hidden paid fallback", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (init.method === "GET") return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 });
    return new Response(JSON.stringify({ error: { message: "quota exhausted" } }), { status: 402 });
  };
  const result = await verifySelectedLiveAiProvider("openai", {
    ALLOW_FREE_INFERENCE: "true",
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([attestation]),
    OPENAI_API_KEY: "test-key",
    OPENAI_MODEL: "gpt-4o",
  }, { now, fetchImpl });

  assert.equal(result.status, "FAILED");
  assert.equal(result.reason, "QUOTA_OR_RATE_LIMIT");
  assert.deepEqual(calls.map((call) => call.init.method), ["GET", "POST"]);
  assert.ok(calls.every((call) => new URL(call.url).origin === "https://api.openai.com"));
  assert.equal(JSON.parse(calls[1].init.body).model, "gpt-4o");
});

test("marker alone cannot verify a missing or incomplete provider termination", async (t) => {
  const marker = "GLORIFIER_RUNTIME_PROBE_OK";
  const privateReason = "fixture-private-value";
  const cases = [
    ["openai", attestation, "OPENAI_API_KEY", { data: [{ id: attestation.modelId }] },
      reason => ({ choices: [{ message: { content: marker }, finish_reason: reason }] }),
      ["stop", "length", undefined, "tool_calls", privateReason]],
    ["gemini", { ...attestation, providerId: "gemini", mode: "vendor-free-tier", modelFree: true,
      evidenceUrl: "https://ai.google.dev/gemini-api/docs/rate-limits", endpointUrl: "https://generativelanguage.googleapis.com/v1beta",
      modelId: "gemini-3.1-flash-lite" }, "GEMINI_API_KEY", { models: [{ name: "models/gemini-3.1-flash-lite" }] },
      reason => ({ candidates: [{ content: { parts: [{ text: marker }] }, finishReason: reason === "fixture-continue" ? "STOP" : reason,
        ...(reason === "fixture-continue" ? { continuationToken: privateReason } : {}) }] }),
      ["STOP", "MAX_TOKENS", undefined, "CONTINUATION", "fixture-continue", privateReason]],
    ["anthropic", { ...attestation, providerId: "anthropic", evidenceUrl: "https://platform.claude.com/docs/en/api/rate-limits",
      endpointUrl: "https://api.anthropic.com/v1", modelId: "fixture-anthropic" }, "ANTHROPIC_API_KEY", { data: [{ id: "fixture-anthropic" }] },
      reason => ({ content: [{ type: "text", text: marker }], stop_reason: reason }),
      ["end_turn", "max_tokens", undefined, "pause_turn", privateReason]],
    ["ollama", { ...attestation, providerId: "ollama", mode: "local-self-hosted", localExecution: true, endpointKind: "loopback",
      cloudComputePaid: false, incrementalComputeCostUsd: 0, modelLicenseReviewed: true, networkEgress: false, evidenceUrl: "https://ollama.com",
      endpointUrl: "http://localhost:11434", modelId: "fixture-local" }, "OLLAMA_AUTH_TOKEN", { models: [{ name: "fixture-local" }] },
      reason => ({ message: { content: marker }, done: reason !== "fixture-not-done", done_reason: reason === "fixture-not-done" ? "stop" : reason }),
      ["stop", "length", undefined, "other", "fixture-not-done", privateReason]],
  ];
  for (const [provider, owner, key, catalogue, reply, reasons] of cases) {
    for (const [index, reason] of reasons.entries()) {
      await t.test(provider + " / " + String(reason), async () => {
        let calls = 0;
        const result = await verifySelectedLiveAiProvider(provider, {
          ALLOW_FREE_INFERENCE: "true", GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([owner]),
          [key]: "fixture-only",
        }, { now, fetchImpl: async (_url, init) => {
          calls++;
          return new Response(JSON.stringify(init.method === "GET" ? catalogue : { ...reply(reason), ...(provider === "gemini" ? { modelVersion: owner.modelId } : { model: owner.modelId }) }), { status: 200 });
        } });
        assert.equal(calls, 2);
        assert.equal(result.status, index === 0 ? "VERIFIED" : "FAILED");
        assert.equal(result.inferenceExecuted, true);
        assert.equal(result.completionStatus === "complete", index === 0);
        if (index > 0) assert.equal(result.reason, "normal-provider-completion-not-verified");
        assert.equal(JSON.stringify(result).includes(privateReason), false);
      });
    }
  }
});

test("Ollama preserves only safe native usage counters without inventing missing values", async () => {
  const owner = { ...attestation, providerId: "ollama", mode: "local-self-hosted", localExecution: true,
    endpointKind: "loopback", cloudComputePaid: false, incrementalComputeCostUsd: 0, modelLicenseReviewed: true,
    networkEgress: false, evidenceUrl: "https://ollama.com", endpointUrl: "http://localhost:11434",
    modelId: "fixture-local" };
  const env = { ALLOW_FREE_INFERENCE: "true", GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([owner]) };
  const run = counters => verifySelectedLiveAiProvider("ollama", env, {
    now,
    fetchImpl: async (_url, init) => Response.json(init.method === "GET"
      ? { models: [{ name: owner.modelId }] }
      : { model: owner.modelId, message: { content: "GLORIFIER_RUNTIME_PROBE_OK" },
          done: true, done_reason: "stop", ...counters }),
  });
  const valid = await run({ prompt_eval_count: 12, eval_count: 4, private_value: "fixture-must-not-leak" });
  assert.equal(valid.status, "VERIFIED");
  assert.deepEqual(valid.usage, { prompt_eval_count: 12, eval_count: 4 });
  assert.equal(JSON.stringify(valid).includes("fixture-must-not-leak"), false);
  assert.deepEqual((await run({ prompt_eval_count: -1, eval_count: 0 })).usage, { eval_count: 0 });
  assert.equal((await run({ prompt_eval_count: "12", eval_count: 1.5 })).usage, null);
  assert.equal((await run({})).usage, null);
});

test("Qwen requires the exact attested workspace before reading the catalog or sending a prompt", async () => {
  const endpointUrl = "https://llm-123abc.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
  const config = { ...attestation, providerId: "qwen", modelId: "fixture-qwen",
    evidenceUrl: "https://dashscope.console.aliyun.com/billing", endpointUrl };
  const env = {
    ALLOW_FREE_INFERENCE: "true", QWEN_API_KEY: "fixture-qwen-key",
    QWEN_BASE_URL: endpointUrl, QWEN_MODEL: config.modelId,
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([config]),
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    return init.method === "GET"
      ? Response.json({ data: [{ id: config.modelId }] })
      : Response.json({ model: config.modelId, choices: [{ message: { content: "GLORIFIER_RUNTIME_PROBE_OK" }, finish_reason: "stop" }] });
  };
  const denied = await verifySelectedLiveAiProvider("qwen", {
    ...env, QWEN_BASE_URL: endpointUrl.replace("123abc", "456def"),
  }, { now, fetchImpl });
  assert.equal(denied.reason, "provider-endpoint-does-not-match-attestation");
  assert.equal(calls.length, 0);
  const result = await verifySelectedLiveAiProvider("qwen", env, { now, fetchImpl });
  assert.equal(result.status, "VERIFIED");
  assert.equal(result.servedModelVerification, "matches");
  assert.deepEqual(calls, [
    { url: endpointUrl + "/models", method: "GET" },
    { url: endpointUrl + "/chat/completions", method: "POST" },
  ]);
});

const fixtureProviderEnv = (owner = attestation) => ({
  ALLOW_FREE_INFERENCE: "true",
  GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([owner]),
  OPENAI_API_KEY: "fixture-private-provider-token",
  OPENAI_MODEL: owner.modelId,
});
const fixtureCatalog = () => Response.json({ data: [{ id: "gpt-4o" }] });
const fixtureAnswer = (model = "gpt-4o") => Response.json({
  model, choices: [{ message: { content: "GLORIFIER_RUNTIME_PROBE_OK" }, finish_reason: "stop" }],
});

test("non-Gemini resource-prefix alias is not exact observed identity", async () => {
  const result = await verifySelectedLiveAiProvider("openai", fixtureProviderEnv(), {
    now, fetchImpl: async (_url, init) => init.method === "GET" ? fixtureCatalog() : fixtureAnswer("models/gpt-4o"),
  });
  assert.equal(result.status, "PARTIALLY_VERIFIED");
  assert.equal(result.servedModelVerification, "differs");
  assert.equal(result.servedModel, null);
  assert.equal(result.servedModelWithheld, true);
});

test("provider-controlled substituted identifier cannot leak the provider key into the receipt", async () => {
  const env = fixtureProviderEnv();
  const result = await verifySelectedLiveAiProvider("openai", env, {
    now, fetchImpl: async (_url, init) => init.method === "GET" ? fixtureCatalog() : fixtureAnswer(env.OPENAI_API_KEY),
  });
  assert.equal(result.status, "PARTIALLY_VERIFIED");
  assert.equal(result.servedModelVerification, "differs");
  assert.equal(result.servedModel, null);
  assert.equal(result.servedModelWithheld, true);
  assert.ok(!JSON.stringify(result).includes(env.OPENAI_API_KEY));
});

test("expired or changed local owner authority stops the probe before generation", async (t) => {
  for (const mode of ["expiry", "opt-out", "changed-attestation", "changed-key"]) {
    await t.test(mode, async () => {
      const owner = { ...attestation, expiresAt: new Date(now.getTime() + 1000).toISOString() };
      const env = fixtureProviderEnv(owner);
      let current = now;
      const calls = [];
      const result = await verifySelectedLiveAiProvider("openai", env, {
        clock: () => current,
        fetchImpl: async (_url, init) => {
          calls.push(init.method);
          if (mode === "expiry") current = new Date(owner.expiresAt);
          if (mode === "opt-out") env.ALLOW_FREE_INFERENCE = "false";
          if (mode === "changed-attestation") env.GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON = "[]";
          if (mode === "changed-key") env.OPENAI_API_KEY = "new-secret";
          return init.method === "GET" ? fixtureCatalog() : fixtureAnswer();
        },
      });
      assert.equal(result.status, "BLOCKED_BY_POLICY");
      assert.equal(result.inferenceExecuted, false);
      assert.deepEqual(calls, ["GET"]);
    });
  }
});

test("expired or changed local owner authority after generation withholds output without replay", async (t) => {
  for (const mode of ["expiry", "opt-out"]) {
    await t.test(mode, async () => {
      const owner = { ...attestation, expiresAt: new Date(now.getTime() + 1000).toISOString() };
      const env = fixtureProviderEnv(owner);
      let current = now;
      const calls = [];
      const result = await verifySelectedLiveAiProvider("openai", env, {
        clock: () => current,
        fetchImpl: async (_url, init) => {
          calls.push(init.method);
          if (init.method === "GET") return fixtureCatalog();
          if (mode === "expiry") current = new Date(owner.expiresAt);
          else env.ALLOW_FREE_INFERENCE = "false";
          return fixtureAnswer();
        },
      });
      assert.equal(result.status, "BLOCKED_BY_POLICY");
      assert.equal(result.inferenceExecuted, true);
      assert.equal(result.responseText, "[withheld]");
      assert.equal(result.responseSha256, undefined);
      assert.equal(result.expectedMarkerReturned, undefined);
      assert.deepEqual(calls, ["GET", "POST"]);
    });
  }
});

test("caller cancellation stops requests and withholds an already returned response", async (t) => {
  for (const abortAt of ["before-catalog", "after-catalog", "during-inference"]) {
    await t.test(abortAt, async () => {
      const controller = new AbortController();
      const calls = [];
      if (abortAt === "before-catalog") controller.abort("fixture-private-reason");
      const result = await verifySelectedLiveAiProvider("openai", fixtureProviderEnv(), {
        now, signal: controller.signal, fetchImpl: async (_url, init) => {
          calls.push(init.method);
          if (init.method === "GET") {
            if (abortAt === "after-catalog") controller.abort("fixture-private-reason");
            return fixtureCatalog();
          }
          controller.abort("fixture-private-reason");
          assert.equal(init.signal.aborted, true);
          return fixtureAnswer();
        },
      });
      assert.equal(result.status, "BLOCKED_BY_POLICY");
      assert.equal(result.reason, "probe-cancelled");
      assert.equal(result.inferenceExecuted, abortAt === "during-inference");
      assert.deepEqual(calls, abortAt === "before-catalog" ? [] : abortAt === "after-catalog" ? ["GET"] : ["GET", "POST"]);
      if (abortAt === "during-inference") assert.equal(result.responseText, "[withheld]");
      assert.ok(!JSON.stringify(result).includes("fixture-private-reason"));
    });
  }
});

test("a fixture-only scoped pass cannot claim full GATS runtime or independent assurance", async () => {
  const result = await verifySelectedLiveAiProvider("openai", fixtureProviderEnv(), {
    now, fetchImpl: async (_url, init) => init.method === "GET" ? fixtureCatalog() : fixtureAnswer(),
  });
  assert.equal(result.status, "VERIFIED");
  assert.equal(result.evidenceScope, "synthetic-transport-fixture");
  assert.equal(result.gatsRuntimeVerified, false);
  assert.equal(result.independentVerification, false);
  assert.equal(result.accountBillingIndependentlyReconciled, false);
});

test("NVIDIA prototype entitlement cannot replace explicit authorization or survive revocation", async () => {
  const grant = { ...attestation, providerId: "nvidia", mode: "developer-program",
    endpointUrl: "https://integrate.api.nvidia.com/v1", modelId: "test-prototype",
    evidenceUrl: "https://docs.api.nvidia.com/nim/docs/product", planName: "NVIDIA Developer Program",
    developerProgramActive: true, nonProduction: true };
  const env = { ALLOW_FREE_INFERENCE: "true", NVIDIA_API_KEY: "unit-test-only",
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([grant]) };
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    env.NVIDIA_AUTHORIZED = "false";
    return Response.json({ data: [{id:grant.modelId}] });
  };
  for (const value of [undefined,"false","1","TRUE"]) {
    env.NVIDIA_AUTHORIZED = value;
    const result = await verifySelectedLiveAiProvider("nvidia", env, {now,fetchImpl});
    assert.equal(result.reason, "nvidia-explicit-authorization-required");
    assert.equal(result.inferenceExecuted, false);
    assert.equal(calls, 0);
  }
  env.NVIDIA_AUTHORIZED = "true";
  const changed = await verifySelectedLiveAiProvider("nvidia", env, {now,fetchImpl});
  assert.equal(calls, 1);
  assert.equal(changed.reason, "local-probe-authorization-changed");
  assert.equal(changed.inferenceExecuted, false);
  assert.match(workflow, /NVIDIA_AUTHORIZED: .*vars\.NVIDIA_AUTHORIZED/);
  assert.match(workflow, /NVIDIA_API_KEY: .*vars\.NVIDIA_AUTHORIZED == 'true' && secrets\.NVIDIA_API_KEY/);
});

test("authorization and quota errors never retry or fall back to another model", async () => {
  const env = { ALLOW_FREE_INFERENCE:"true", OPENAI_API_KEY:"unit-test-only",
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON:JSON.stringify([attestation]) };
  for (const status of [401,402,429]) {
    const methods = [];
    const result = await verifySelectedLiveAiProvider("openai",env,{now,fetchImpl:async (_,init)=>{
      methods.push(init.method);
      if (init.method === "GET") return Response.json({data:[{id:attestation.modelId}]});
      return Response.json({error:{message:"private response"}},{status});
    }});
    assert.equal(result.status,"FAILED");
    assert.equal(result.reason,status === 401 ? "AUTHENTICATION_REJECTED" : "QUOTA_OR_RATE_LIMIT");
    assert.equal(JSON.stringify(result).includes("private response"),false);
    assert.deepEqual(methods,["GET","POST"]);
  }
});
