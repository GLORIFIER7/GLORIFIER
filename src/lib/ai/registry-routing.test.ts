import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AIOrchestrator } from './orchestrator.ts';
import { executeThroughProviderRegistry, getProviderCircuitStatus } from './registry.ts';
import { discoverGlobalProviders } from './provider-discovery.ts';

const envKeys = [
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL', 'OPENAI_AUTHORIZED',
  'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'META_API_KEY', 'META_BASE_URL', 'META_MODEL', 'META_AUTHORIZED',
  'XAI_API_KEY', 'MISTRAL_API_KEY', 'DEEPSEEK_API_KEY', 'QWEN_API_KEY', 'NVIDIA_API_KEY', 'GROQ_API_KEY',
  'TOGETHER_API_KEY', 'FIREWORKS_API_KEY', 'OPENROUTER_API_KEY', 'HF_TOKEN', 'LLMSRELAY_API_KEY',
  'OLLAMA_AUTH_TOKEN', 'LANGSMITH_TRACING',
] as const;
const originalEnv = new Map(envKeys.map((key) => [key, process.env[key]] as const));
const originalFetch = globalThis.fetch;
const providerRequests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
let metaModelListStatus = 200;
let inferenceFailure: number | Error | 'interrupted' | undefined;
const messages = [{ role: 'user' as const, content: 'test request' }];

before(() => {
  for (const key of envKeys) delete process.env[key];
  process.env.META_API_KEY = 'test-meta-key';
  process.env.META_BASE_URL = 'https://meta.example.test/v1';
  process.env.META_MODEL = 'meta-default';
  process.env.META_AUTHORIZED = 'true';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    providerRequests.push({ method, url, body });
    if (method === 'GET' && url.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'meta-default' }, { id: 'qwen-dynamic' }] }), {
        status: metaModelListStatus, headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'POST' && url.endsWith('/chat/completions')) {
      if (inferenceFailure instanceof Error) throw inferenceFailure;
      if (inferenceFailure === 'interrupted') {
        return new Response(new ReadableStream({ start(controller) { controller.error(new Error('interrupted')); } }));
      }
      if (typeof inferenceFailure === 'number') {
        return new Response('transient upstream failure', { status: inferenceFailure });
      }
      return new Response(JSON.stringify({
        id: 'mock-response',
        choices: [{ message: { content: 'mocked provider response' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    const previous = originalEnv.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test('discovered models reach the configured provider unchanged', async () => {
  const result = await executeThroughProviderRegistry({ model: 'qwen-dynamic', messages });
  assert.equal(result.provider, 'meta');
  assert.equal(result.response?.model, 'qwen-dynamic');
  assert.ok(providerRequests.some((request) => request.method === 'POST' && request.body?.model === 'qwen-dynamic'));
});

test('provider capability mismatch fails before inference', async () => {
  const beforePosts = providerRequests.filter((request) => request.method === 'POST').length;
  const result = await executeThroughProviderRegistry({
    requiredProvider: 'meta', capability: 'image-generation', model: 'auto', messages,
  });
  assert.equal(result.provider, 'provider-registry-exhausted');
  assert.ok(result.errors.some((error) => error.includes('does not advertise requested capability "image-generation"')));
  assert.equal(providerRequests.filter((request) => request.method === 'POST').length, beforePosts);
});

test('unsupported explicit models are not sent to adapters', async () => {
  const beforePosts = providerRequests.filter((request) => request.method === 'POST').length;
  const result = await executeThroughProviderRegistry({ model: 'not-advertised', messages });
  assert.equal(result.provider, 'provider-registry-exhausted');
  assert.ok(result.errors.some((error) => error.includes('not advertised')));
  assert.equal(providerRequests.filter((request) => request.method === 'POST').length, beforePosts);
});

test('automatic routing selects the configured model, never the auto sentinel', async () => {
  const result = await executeThroughProviderRegistry({ model: 'auto', messages });
  assert.equal(result.provider, 'meta');
  assert.equal(result.response?.model, 'meta-default');
  assert.ok(providerRequests.some((request) => request.method === 'POST' && request.body?.model === 'meta-default'));
  assert.equal(providerRequests.some((request) => request.body?.model === 'auto'), false);
});

test('required unavailable providers fail fast without alternate egress', async () => {
  const beforeRequests = providerRequests.length;
  const result = await executeThroughProviderRegistry({ requiredProvider: 'openai', model: 'auto', messages });
  assert.equal(result.provider, 'provider-registry-exhausted');
  assert.deepEqual(result.attemptedProviders, []);
  assert.ok(result.errors.some((error) => error.toLowerCase().includes('openai') && error.toLowerCase().includes('required provider')));
  assert.equal(result.providerStatuses.openai, 'unavailable');
  assert.equal(providerRequests.length, beforeRequests);
});

test('revoked provider authorization blocks dynamic and required model execution', async () => {
  process.env.META_AUTHORIZED = 'false';
  await discoverGlobalProviders('provider-registry-unauthorized-regression', { persistConnections: false });
  const beforePosts = providerRequests.filter((request) => request.method === 'POST').length;
  const dynamic = await executeThroughProviderRegistry({ model: 'qwen-dynamic', messages });
  assert.equal(dynamic.provider, 'provider-registry-exhausted');
  assert.equal(providerRequests.filter((request) => request.method === 'POST').length, beforePosts);
  const beforeRequests = providerRequests.length;
  const required = await executeThroughProviderRegistry({ requiredProvider: 'meta', model: 'auto', messages });
  assert.equal(required.provider, 'provider-registry-exhausted');
  assert.ok(required.errors.some((error) => error.toLowerCase().includes('meta') && error.toLowerCase().includes('required provider')));
  assert.equal(required.providerStatuses.meta, 'unavailable');
  assert.equal(providerRequests.length, beforeRequests);
});

test('failed model-list discovery status blocks inference despite configured authorization', async () => {
  process.env.META_AUTHORIZED = 'true';
  for (const status of [400, 429, 503]) {
    metaModelListStatus = status;
    await discoverGlobalProviders(`provider-registry-model-list-${status}-regression`, { persistConnections: false });
    const beforePosts = providerRequests.filter((request) => request.method === 'POST').length;
    const result = await executeThroughProviderRegistry({ requiredProvider: 'meta', model: 'auto', messages });
    assert.equal(result.provider, 'provider-registry-exhausted');
    assert.equal(providerRequests.filter((request) => request.method === 'POST').length, beforePosts);
  }
  metaModelListStatus = 200;
});


test('revoking authorization blocks a pinned provider without refreshing discovery', async () => {
  metaModelListStatus = 200;
  process.env.META_AUTHORIZED = 'true';
  await discoverGlobalProviders('provider-registry-cached-authorization', { persistConnections: false });
  const beforePosts = providerRequests.filter(r => r.method === 'POST').length;
  try {
    process.env.META_AUTHORIZED = 'false';
    const result = await executeThroughProviderRegistry({ requiredProvider: 'meta', model: 'meta-default', messages });
    assert.equal(result.provider, 'provider-registry-exhausted');
    assert.equal(providerRequests.filter(r => r.method === 'POST').length, beforePosts);
  } finally { process.env.META_AUTHORIZED = 'true'; }
});

test('ambiguous registry outcomes never trigger another POST, alternate provider or refresh', async (t) => {
  process.env.OPENAI_API_KEY = 'synthetic-openai-key';
  process.env.OPENAI_BASE_URL = 'https://openai.example.test/v1';
  process.env.OPENAI_MODEL = 'meta-default';
  process.env.OPENAI_AUTHORIZED = 'true';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.after(() => {
    inferenceFailure = undefined;
    for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL', 'OPENAI_AUTHORIZED']) delete process.env[key];
  });
  for (const failure of [408, 500, 502, 503, 504, new DOMException('timeout', 'TimeoutError'), 'interrupted'] as const) {
    now += 60_000;
    await discoverGlobalProviders('ambiguous-execution-test', { persistConnections: false });
    inferenceFailure = failure;
    const offset = providerRequests.length;
    const result = await executeThroughProviderRegistry({ preferredProvider: 'meta', model: 'meta-default', messages, policy: { retryTransientFailures: true } });
    assert.equal(result.response, undefined);
    assert.deepEqual(providerRequests.slice(offset).map(x => [x.method, x.url]), [
      ['POST', 'https://meta.example.test/v1/chat/completions'],
    ]);
    assert.equal(result.executionOutcome, 'unconfirmed');
    assert.doesNotMatch(JSON.stringify([result.errors, getProviderCircuitStatus()]), /transient upstream failure/);
  }
});

test('an explicit preference does not send a prompt elsewhere when that provider is ineligible', async (t) => {
  process.env.OPENAI_API_KEY = 'synthetic-openai-key';
  process.env.OPENAI_BASE_URL = 'https://openai.example.test/v1';
  process.env.OPENAI_MODEL = 'meta-default';
  process.env.OPENAI_AUTHORIZED = 'true';
  t.after(() => {
    process.env.META_AUTHORIZED = 'true';
    for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL', 'OPENAI_AUTHORIZED']) delete process.env[key];
  });
  const freshTime = Date.now() + 10 * 60_000;
  t.mock.method(Date, 'now', () => freshTime);
  process.env.META_AUTHORIZED = 'false';
  await discoverGlobalProviders('pre-dispatch-eligibility-test', { persistConnections: false });
  const offset = providerRequests.length;
  const result = await executeThroughProviderRegistry({ preferredProvider: 'meta', model: 'meta-default', messages });
  assert.equal(result.response, undefined);
  assert.equal(providerRequests.slice(offset).filter(x => x.method === 'POST').length, 0);
  assert.equal(result.executionOutcome, 'not-dispatched');
});

test('an already cancelled registry execution does not dispatch or refresh', async () => {
  await discoverGlobalProviders('cancelled-execution-test', { persistConnections: false });
  const offset = providerRequests.length;
  const result = await executeThroughProviderRegistry({ requiredProvider: 'meta', model: 'meta-default', messages, signal: AbortSignal.abort() });
  assert.equal(providerRequests.length, offset);
  assert.equal(result.executionOutcome, 'not-dispatched');
});

test('orchestrator auto selection sends at most one POST after an uncertain response', async (t) => {
  process.env.OPENAI_API_KEY = 'synthetic-openai-key';
  process.env.OPENAI_BASE_URL = 'https://openai.example.test/v1';
  process.env.OPENAI_MODEL = 'gpt-test';
  process.env.OPENAI_AUTHORIZED = 'true';
  await discoverGlobalProviders('orchestrator-replay-test', { persistConnections: false });
  inferenceFailure = 503;
  t.after(() => {
    inferenceFailure = undefined;
    for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL', 'OPENAI_AUTHORIZED']) delete process.env[key];
  });
  const offset = providerRequests.length;
  await assert.rejects(new AIOrchestrator().generate({ provider: 'auto', messages }));
  assert.equal(providerRequests.slice(offset).filter(x => x.method === 'POST').length, 1);
});
