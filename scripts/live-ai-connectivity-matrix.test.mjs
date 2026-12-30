import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { evaluateLiveAiEnvironment, verifyLiveAiEnvironment } from "./verify-live-ai-probe-environment.mjs";
import { buildConnectivityMatrix, isValidMcpToolResult, normalizeHttpsOrigin, parseModelIds, probeA2A, probeProvider, probeNvidiaCatalogOnly } from "./live-ai-connectivity-matrix.mjs";

test("normalizes the single approved GLORIFIER Pages origin", () => {
  assert.equal(normalizeHttpsOrigin("https://glorifier.pages.dev/"), "https://glorifier.pages.dev");
});

test("rejects unapproved or unsafe public origins", () => {
  for (const value of ["http://glorifier.pages.dev", "https://example.com", "https://user:pass@glorifier.pages.dev", "https://glorifier.pages.dev/app", "https://glorifier.pages.dev?token=x", "https://glorifier.pages.dev/#x"]) {
    assert.throws(() => normalizeHttpsOrigin(value));
  }
});

test("malformed provider catalogues do not become connected models", () => {
  assert.deepEqual(parseModelIds({ kind: "openai" }, null), []);
  assert.deepEqual(parseModelIds({ kind: "openai" }, { data: [{ name: "not-an-id" }] }), []);
});

test("Gemini model discovery filters embedding-only models", () => {
  const result = parseModelIds({ kind: "gemini" }, { models: [
    { name: "models/gemini-flash", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-embedding", supportedGenerationMethods: ["embedContent"] },
  ] });
  assert.deepEqual(result, ["gemini-flash"]);
});

test("OpenAI-compatible and Anthropic catalogue IDs are parsed", () => {
  const payload = { data: [{ id: "m1" }, { id: 2 }, null, { id: "m2" }] };
  assert.deepEqual(parseModelIds({ kind: "openai" }, payload), ["m1", "m2"]);
  assert.deepEqual(parseModelIds({ kind: "anthropic" }, payload), ["m1", "m2"]);
});

test("MCP 2026-07-28 read-only tool success requires an explicit complete result", () => {
  assert.equal(isValidMcpToolResult({ result: { resultType: "complete", content: [{ type: "text", text: "repository read" }] } }), true);
  assert.equal(isValidMcpToolResult({ result: { resultType: "input_required", content: [{ type: "text", text: "approval required" }] } }), false);
  assert.equal(isValidMcpToolResult({ result: { resultType: "task", content: [{ type: "text", text: "task created" }] } }), false);
  assert.equal(isValidMcpToolResult({ result: { content: [{ type: "text", text: "ambiguous result" }] } }), false);
  assert.equal(isValidMcpToolResult({ result: { resultType: "complete", content: [], isError: false } }), false);
  assert.equal(isValidMcpToolResult({ result: { resultType: "complete", content: [{ type: "text" }], isError: true } }), false);
  assert.equal(isValidMcpToolResult({ error: { code: -32603, message: "failed" } }), false);
});

test("authenticated A2A v1 probe sends the required version header", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || "GET", headers: new Headers(init?.headers || {}) });
    if (String(url).endsWith("/.well-known/agent-card.json")) {
      return new Response(JSON.stringify({ supportedInterfaces: [{ protocolVersion: "1.0" }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: "live-list-tasks", result: { tasks: [] } }), { status: 200 });
  };
  try {
    const result = await probeA2A("https://glorifier.pages.dev", "test-token");
    assert.equal(result.status, "VERIFIED");
    const rpc = calls.find((call) => call.url.endsWith("/api/a2a/v1"));
    assert.ok(rpc);
    assert.equal(rpc.headers.get("a2a-version"), "1.0");
    assert.equal(rpc.headers.get("authorization"), "Bearer test-token");
  } finally { globalThis.fetch = original; }
});

test("secret-bearing live probe is gated to main and a protected environment", () => {
  const workflow = readFileSync(".github/workflows/live-ai-connectivity.yml", "utf8");
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /vars\.LIVE_AI_PROBE_ENABLED == 'true'/);
  assert.match(workflow, /repository-level release switch/);
  assert.match(workflow, /preflight proves the configured reviewer and main-only rules/);
  assert.doesNotMatch(workflow, /environment adds an independent human-approval gate/);
  assert.match(workflow, /environment:\s*live-ai-probe/);
  assert.match(workflow, /ref:\s*\$\{\{\s*github\.sha\s*\}\}/,
    "secret-bearing probes must check out the exact workflow-dispatch SHA");
  assert.match(workflow, /preflight:/);
  assert.match(workflow, /needs:\s*preflight/);
  assert.match(workflow, /verify-live-ai-probe-environment\.mjs/);
  assert.match(workflow, /ref:\s*\$\{\{\s*github\.sha\s*\}\}/);
});

test("authenticated catalogue access is not reported as live inference", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || "GET" });
    return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 });
  };
  try {
    const result = await probeProvider({ id: "openai", key: "OPENAI_API_KEY", model: "OPENAI_MODEL", base: "OPENAI_BASE_URL",
      url: "https://api.openai.com/v1", defaultModel: "gpt-4o", kind: "openai" },
      { OPENAI_API_KEY: "test-secret", OPENAI_MODEL: "gpt-4o" }, false);
    assert.equal(result.status, "AUTHENTICATED_API_ACCESS");
    assert.equal(result.inference, "NOT_RUN");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.equal(JSON.stringify(result).includes("test-secret"), false);
  } finally { globalThis.fetch = original; }
});

test("metered inference stores only a response digest", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || "GET" });
    if ((init?.method || "GET") === "GET") return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 });
    return new Response(JSON.stringify({ model: "gpt-4o", choices: [{ message: { content: "verified response" }, finish_reason: "stop" }] }), { status: 200 });
  };
  try {
    const result = await probeProvider({ id: "openai", key: "OPENAI_API_KEY", model: "OPENAI_MODEL", base: "OPENAI_BASE_URL",
      url: "https://api.openai.com/v1", defaultModel: "gpt-4o", kind: "openai" },
      { OPENAI_API_KEY: "test-secret", OPENAI_MODEL: "gpt-4o" }, true);
    assert.equal(result.status, "VERIFIED");
    assert.equal(result.inference, "VERIFIED");
    assert.equal(result.responseChars, "verified response".length);
    assert.match(result.responseSha256, /^[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(result, "response"), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, "POST");
  } finally { globalThis.fetch = original; }
});

test("Gemini inference runs only on the model the owner configured", async (t) => {
  const generated = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = new URL(String(url));
    // Everything else the matrix probes is unavailable here.
    if (target.hostname !== "generativelanguage.googleapis.com") return new Response("{}", { status: 503 });
    if (init.method === "GET") {
      return new Response(JSON.stringify({ models: ["gemini-2.5-flash", "gemini-paid-flash", "gemini-chosen"]
        .map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })) }), { status: 200 });
    }
    generated.push(target.pathname);
    return new Response(JSON.stringify({ modelVersion: "gemini-chosen", candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }), { status: 200 });
  });
  const probeGemini = async (env) => (await buildConnectivityMatrix({
    ALLOW_METERED_PROBES: "true", GEMINI_API_KEY: "test-secret", ...env,
  })).checks.find((check) => check.id === "gemini");

  const unset = await probeGemini({});
  assert.deepEqual(generated, [], "no model may be picked on the owner's behalf, retired or paid");
  assert.equal(unset.inference, "NOT_RUN");
  assert.match(unset.reason, /GEMINI_MODEL/);

  const notOffered = await probeGemini({ GEMINI_MODEL: "gemini-retired" });
  assert.deepEqual(generated, []);
  assert.equal(notOffered.inference, "NOT_RUN");

  const chosen = await probeGemini({ GEMINI_MODEL: "gemini-chosen" });
  assert.deepEqual(generated, ["/v1beta/models/gemini-chosen:generateContent"]);
  assert.equal(chosen.inference, "VERIFIED");
});

test("a live probe reports which model answered, apart from the model it asked for", async (t) => {
  let reply = {};
  t.mock.method(globalThis, "fetch", async (_url, init) => new Response(JSON.stringify(init.method === "GET"
    ? { data: [{ id: "asked" }], models: [{ name: "models/asked" }] }
    : { choices: [{ message: { content: "ok" }, finish_reason: "stop" }], content: [{ text: "ok" }], stop_reason: "end_turn", candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }], ...reply }), { status: 200 }));
  const probe = (kind) => probeProvider({ id: kind, key: "KEY", model: "MODEL", url: "https://provider.example/v1", kind },
    { KEY: "test-secret", MODEL: "asked" }, true);

  for (const [kind, field] of [["gemini", "modelVersion"], ["anthropic", "model"], ["openai", "model"]]) {
    for (const [reported, servedModel, servedModelVerification] of [
      ["another", null, "differs"],
      ["asked", "asked", "matches"],
      [undefined, null, "unreported"],
      ["   ", null, "unreported"],
      [{ id: "asked" }, null, "unreported"],
    ]) {
      reply = { [field]: reported };
      const result = await probe(kind);
      assert.equal(result.status, servedModelVerification === "matches" ? "VERIFIED" : "PARTIALLY_VERIFIED");
      assert.deepEqual([result.modelId, result.servedModel, result.servedModelVerification],
        ["asked", servedModel, servedModelVerification], `${kind}: ${JSON.stringify(reported)}`);
    }
  }
});

test("live AI environment preflight requires explicit independent protection", () => {
  const validEnvironment = {
    name: "live-ai-probe",
    can_admins_bypass: false,
    protection_rules: [{
      type: "required_reviewers",
      prevent_self_review: true,
      reviewers: [{ type: "User", reviewer: { id: 123 } }],
    }],
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  };
  const validPolicies = { total_count: 1, branch_policies: [{ id: 1, name: "main" }] };
  const valid = evaluateLiveAiEnvironment(validEnvironment, validPolicies);
  assert.equal(valid.ok, true);
  assert.equal(valid.reviewerCount, 1);
  assert.deepEqual(valid.branchAllowlist, ["main"]);

  assert.equal(evaluateLiveAiEnvironment(null, validPolicies).ok, false,
    "missing environments must fail closed instead of being auto-created");
  assert.equal(evaluateLiveAiEnvironment({
    ...validEnvironment,
    protection_rules: [],
  }, validPolicies).ok, false, "a reviewer gate is mandatory");
  assert.equal(evaluateLiveAiEnvironment({
    ...validEnvironment,
    protection_rules: [{ ...validEnvironment.protection_rules[0], reviewers: [] }],
  }, validPolicies).ok, false, "at least one independent reviewer is mandatory");
  assert.equal(evaluateLiveAiEnvironment({
    ...validEnvironment,
    protection_rules: [{ ...validEnvironment.protection_rules[0], prevent_self_review: false }],
  }, validPolicies).ok, false, "the requester must not approve their own run");
  assert.equal(evaluateLiveAiEnvironment({
    ...validEnvironment,
    can_admins_bypass: true,
  }, validPolicies).ok, false, "administrators must not bypass the environment reviewer gate");
  assert.equal(evaluateLiveAiEnvironment({
    ...validEnvironment,
    deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
  }, validPolicies).ok, false, "the policy must explicitly restrict deployment branches");
  assert.equal(evaluateLiveAiEnvironment(validEnvironment, {
    total_count: 2,
    branch_policies: [{ id: 1, name: "main" }, { id: 2, name: "release/*" }],
  }).ok, false, "only main may deploy to the live probe environment");
  assert.equal(evaluateLiveAiEnvironment(validEnvironment, {
    total_count: 101,
    branch_policies: [{ id: 1, name: "main" }],
  }).ok, false, "an incomplete paginated branch-policy response must fail closed");
});
test("live AI environment preflight encodes owner and repository path segments", async () => {
  const original = globalThis.fetch;
  const requests = [];
  const validEnvironment = {
    name: "live-ai-probe",
    can_admins_bypass: false,
    protection_rules: [{
      type: "required_reviewers",
      prevent_self_review: true,
      reviewers: [{ type: "User", reviewer: { id: 123 } }],
    }],
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  };
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url));
    requests.push(parsed.pathname);
    const payload = parsed.pathname.endsWith("/deployment-branch-policies")
      ? { total_count: 1, branch_policies: [{ id: 1, name: "main" }] }
      : validEnvironment;
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const result = await verifyLiveAiEnvironment({
      token: "test-token",
      repository: "owner#unsafe/repo?name",
      apiUrl: "https://api.github.com",
    });
    assert.equal(result.ok, true);
    assert.ok(requests.includes("/repos/owner%23unsafe/repo%3Fname/environments/live-ai-probe"));
    assert.ok(requests.includes("/repos/owner%23unsafe/repo%3Fname/environments/live-ai-probe/deployment-branch-policies"));
  } finally {
    globalThis.fetch = original;
  }
});

test("NVIDIA catalogue-only probes cannot confuse a public catalogue with authentication", async (t) => {
  const model = "nvidia/nemotron-3.5-super-vl-120b-a12b";
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url: String(url), method: init.method, auth: new Headers(init.headers).get("authorization"), redirect: init.redirect });
    return new Response(JSON.stringify({ data: [{ id: model }] }), { status: 200 });
  });
  const result = await probeNvidiaCatalogOnly({ NVIDIA_API_KEY: "fake-secret", NVIDIA_BASE_URL: "https://untrusted.invalid" });
  assert.equal(result.status, "CATALOG_REACHABLE_AUTH_UNVERIFIED");
  assert.equal(result.inference, "NOT_RUN");
  assert.equal(result.modelPresent, true);
  assert.deepEqual(calls, [
    { url: "https://integrate.api.nvidia.com/v1/models", method: "GET", auth: null, redirect: "error" },
    { url: "https://integrate.api.nvidia.com/v1/models", method: "GET", auth: "Bearer fake-secret", redirect: "error" },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /fake-secret/);
});

test("the broader no-inference NVIDIA probe retains the anonymous control", async (t) => {
  const mocked = t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ data: [{ id: "nvidia/nemotron-3.5-super-vl-120b-a12b" }] }), { status: 200 }));
  const result = await probeProvider({ id: "nvidia-nemotron" }, { NVIDIA_API_KEY: "fake-secret" }, false);
  assert.equal(result.status, "CATALOG_REACHABLE_AUTH_UNVERIFIED");
  assert.equal(mocked.mock.callCount(), 2);
});

test("NVIDIA catalog-only requires a meaningful unauthenticated control", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (!new Headers(init.headers).has("authorization")) return new Response(null, { status: 401 });
    return new Response(JSON.stringify({ data: [{ id: "another-model" }] }), { status: 200 });
  });
  const result = await probeNvidiaCatalogOnly({ NVIDIA_API_KEY: "fake-secret" });
  assert.equal(result.status, "AUTHENTICATED_API_ACCESS");
  assert.equal(result.modelPresent, false);
  assert.equal(result.inference, "NOT_RUN");
});

test("NVIDIA catalog-only rejects a failed credential without exposing errors", async (t) => {
  const mocked = t.mock.method(globalThis, "fetch", async () => new Response("sensitive body", { status: 401 }));
  assert.equal((await probeNvidiaCatalogOnly({})).status, "NOT_CONFIGURED");
  assert.equal(mocked.mock.callCount(), 0);
  const result = await probeNvidiaCatalogOnly({ NVIDIA_API_KEY: "fake-secret" });
  assert.equal(result.status, "FAILED");
  assert.equal(result.reason, "AUTHENTICATION_REJECTED");
  assert.doesNotMatch(JSON.stringify(result), /fake-secret|sensitive body/);
  assert.equal(mocked.mock.callCount(), 2);
});

test("NVIDIA catalogue-only dispatch is mutually exclusive with the generation-capable workflow", () => {
  const workflow = readFileSync(".github/workflows/live-ai-connectivity.yml", "utf8");
  const catalog = workflow.slice(workflow.indexOf("  nvidia-catalog:"));
  const broad = workflow.slice(workflow.indexOf("  live-probe:"), workflow.indexOf("  nvidia-catalog:"));
  assert.match(broad, /!inputs\.nvidia_catalog_only/);
  for (const gate of ["needs.preflight.result == 'success'", "!inputs.allow_metered_probes", "github.actor_id == '32674233'",
    "github.run_attempt == 1", "vars.NVIDIA_CATALOG_PROBE_ENABLED == 'true'", "environment: live-ai-probe"]) {
    assert.ok(catalog.includes(gate), gate);
  }
  assert.match(catalog, /NVIDIA_CATALOG_ONLY: 'true'/);
  assert.doesNotMatch(catalog, /vars\.LIVE_AI_PROBE_ENABLED|secrets\.(?!NVIDIA_API_KEY)/);
});

test("NVIDIA inference remains blocked until explicit provider authorization", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || "GET" });
    return new Response(JSON.stringify({ data: [{ id: "nvidia/nemotron-3.5-super-vl-120b-a12b" }] }), { status: 200 });
  };
  try {
    const provider = {
      id: "nvidia-nemotron", key: "NVIDIA_API_KEY", model: "NVIDIA_MODEL",
      base: "NVIDIA_BASE_URL", url: "https://integrate.api.nvidia.com/v1",
      defaultModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      kind: "openai", authorize: "NVIDIA_AUTHORIZED",
    };
    const result = await probeProvider(provider, {
      NVIDIA_API_KEY: "test-secret",
      NVIDIA_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    }, true);
    assert.equal(result.status, "BLOCKED_BY_POLICY");
    assert.equal(result.inference, "BLOCKED_BY_POLICY");
    assert.equal(result.stage, "authenticated-model-catalog");
    assert.equal(calls.length, 1, "only the model catalogue may be queried before NVIDIA authorization");
    assert.equal(calls[0].method, "GET", "no generation request may be sent");
  } finally { globalThis.fetch = original; }
});

test("legacy transport probe cannot verify unfinished or misidentified inference", async (t) => {
  const provider = { id: "openai", key: "KEY", model: "MODEL", url: "https://api.openai.com/v1", kind: "openai" };
  const env = { KEY: "fixture-private-key", MODEL: "asked" };
  const cases = [
    { model: "asked", finish: "length", status: "FAILED" },
    { model: "asked", finish: undefined, status: "FAILED" },
    { model: "models/asked", finish: "stop", status: "PARTIALLY_VERIFIED" },
    { model: env.KEY, finish: "stop", status: "PARTIALLY_VERIFIED" },
    { model: undefined, finish: "stop", status: "PARTIALLY_VERIFIED" },
    { model: "asked", finish: "stop", status: "VERIFIED" },
  ];
  for (const entry of cases) {
    await t.test(String(entry.model) + "/" + String(entry.finish), async (sub) => {
      const calls = [];
      sub.mock.method(globalThis, "fetch", async (_url, init) => {
        calls.push(init.method);
        return Response.json(init.method === "GET" ? { data: [{ id: "asked" }] } : {
          model: entry.model, choices: [{ message: { content: "fixture-private-content" }, finish_reason: entry.finish }],
        }, { headers: { "x-request-id": env.KEY } });
      });
      const result = await probeProvider(provider, env, true);
      assert.deepEqual(calls, ["GET", "POST"]);
      assert.equal(result.status, entry.status);
      assert.equal(result.inference, entry.status);
      assert.equal(Boolean(result.responseSha256), entry.status === "VERIFIED");
      assert.ok(!JSON.stringify(result).includes(env.KEY));
      assert.ok(!JSON.stringify(result).includes("fixture-private-content"));
    });
  }
});

test("malformed provider content fails closed without an unclassified exception", async (t) => {
  const cases = [
    { id: "gemini", kind: "gemini", url: "https://generativelanguage.googleapis.com/v1beta",
      catalog: { models: [{ name: "models/asked" }] },
      output: { modelVersion: "asked", candidates: [{ content: { parts: { text: "fixture" } }, finishReason: "STOP" }] } },
    { id: "anthropic", kind: "anthropic", url: "https://api.anthropic.com/v1",
      catalog: { data: [{ id: "asked" }] }, output: { model: "asked", content: [null], stop_reason: "end_turn" } },
  ];
  for (const fixture of cases) {
    await t.test(fixture.id, async (sub) => {
      sub.mock.method(globalThis, "fetch", async (_url, init) => Response.json(init.method === "GET" ? fixture.catalog : fixture.output));
      const result = await probeProvider({ ...fixture, key: "KEY", model: "MODEL" }, { KEY: "fixture-key", MODEL: "asked" }, true);
      assert.equal(result.status, "FAILED");
      assert.equal(result.reason, "EMPTY_MODEL_RESPONSE");
      assert.equal(result.responseSha256, undefined);
    });
  }
});
