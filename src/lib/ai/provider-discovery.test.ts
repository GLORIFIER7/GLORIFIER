import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { discoverGlobalProviders, getGlobalProviderDiscoveryPolicy, getGlobalProviderDiscoverySnapshot, captureProviderInferenceVerification } from './provider-discovery.ts';
import { executeThroughProviderRegistry } from './registry.ts';
import { getAIFactoryOperationsSnapshot } from '../ai-factory-operations.ts';
// Registers the Ollama address tests with this file's existing CI script.
import './ollama-endpoint.test.ts';

const environmentKeys = [
  'QWEN_API_KEY', 'QWEN_BASE_URL', 'META_API_KEY', 'META_BASE_URL', 'META_AUTHORIZED',
  'GEMINI_API_KEY', 'GEMINI_AUTHORIZED', 'NVIDIA_API_KEY', 'NVIDIA_BASE_URL', 'NVIDIA_MODEL',
  'NVIDIA_AUTHORIZED', 'OLLAMA_AUTH_TOKEN', 'OLLAMA_BASE_URL',
] as const;
const originalEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]] as const));
const originalFetch = globalThis.fetch;
const requests: Array<{ url: string; method: string; headers: Headers }> = [];
let nvidiaProbeStatus = 200;
let metaProbeStatus = 400;
let metaProbeErrorMessage = 'temporary provider failure';
let metaProbeThrows = false;
let metaProbeMalformed = false;
let providers: Awaited<ReturnType<typeof discoverGlobalProviders>> = [];

before(() => {
  process.env.QWEN_API_KEY = 'test-qwen-key';
  process.env.QWEN_BASE_URL = '';
  process.env.META_API_KEY = 'test-meta-api-key-secret';
  process.env.META_BASE_URL = 'https://meta.example.test/v1';
  process.env.META_AUTHORIZED = 'true';
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GEMINI_AUTHORIZED = 'true';
  process.env.NVIDIA_API_KEY = 'test-nvidia-key';
  process.env.NVIDIA_BASE_URL = 'https://nvidia.example.test/v1';
  process.env.NVIDIA_MODEL = 'nvidia/test-model';
  process.env.NVIDIA_AUTHORIZED = 'true';
  process.env.OLLAMA_AUTH_TOKEN = 'test-ollama-token';
  process.env.OLLAMA_BASE_URL = 'https://ollama.example.test:11434';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method || 'GET').toUpperCase();
    requests.push({ url, method, headers: new Headers(init?.headers) });
    const hostname = new URL(url).hostname;
    if (hostname === 'meta.example.test' && metaProbeThrows) throw new Error(`request failed for ${url}`);
    const payload = hostname === 'generativelanguage.googleapis.com'
      ? { models: [{ name: 'models/gemini-2.5-flash' }] }
      : hostname === 'meta.example.test'
        ? metaProbeMalformed
          ? { error: { message: 'upstream proxy returned an unsupported response' } }
          : metaProbeStatus < 400
            ? { data: [{ id: 'meta/test-model' }] }
            : metaProbeStatus === 400
              ? { error: { message: `invalid api_key: ${process.env.META_API_KEY}` } }
              : { error: { message: metaProbeErrorMessage } }
        : hostname === 'ollama.example.test'
          ? { models: [{ name: 'llama3' }] }
          : nvidiaProbeStatus >= 400
            ? { error: { message: 'NVIDIA credential rejected' } }
            : { data: [{ id: 'nvidia/test-model' }] };
    const status = hostname === 'generativelanguage.googleapis.com' ? 200
      : hostname === 'meta.example.test' ? metaProbeStatus : nvidiaProbeStatus;
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
  for (const key of environmentKeys) {
    const previous = originalEnvironment.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test('provider discovery reports configuration, availability and unique provider IDs', async () => {
  providers = await discoverGlobalProviders('provider-discovery-regression-test', { persistConnections: false });
  const ids = new Set(providers.map((provider) => provider.id));
  assert.equal(ids.has('qwen'), true);
  assert.equal(ids.has('openai'), true);
  assert.equal(ids.has('ollama'), true);
  assert.equal(providers.length, ids.size);
  const qwen = providers.find((provider) => provider.id === 'qwen');
  assert.ok(qwen);
  assert.equal(qwen.configured, false);
  assert.equal(qwen.availability, 'unconfigured');
  assert.match(qwen.reason || '', /QWEN_BASE_URL/);
});

test('provider discovery sanitizes credentials and distinguishes endpoint errors', () => {
  const meta = providers.find((provider) => provider.id === 'meta');
  assert.ok(meta);
  assert.equal(meta.availability, 'error');
  assert.equal(meta.authenticated, false);
  assert.equal(meta.authorization, 'configured');
  assert.equal(meta.endpoint, 'https://meta.example.test/v1');
  assert.equal(meta.reason?.includes('test-meta-api-key-secret'), false);
  assert.equal(meta.reason?.includes('meta-url-secret'), false);
  assert.equal(meta.reason?.includes('[REDACTED]'), true);
});

test('Gemini discovery sends its API key in a header, never in the request URL', () => {
  const request = requests.find((item) => new URL(item.url).hostname === 'generativelanguage.googleapis.com');
  assert.ok(request);
  const url = new URL(request.url);
  assert.equal(url.pathname, '/v1beta/models');
  assert.equal(url.search, '');
  assert.equal(request.headers.get('x-goog-api-key'), process.env.GEMINI_API_KEY);
  assert.equal(request.headers.get('authorization'), null);
});

test('valid Ollama and Meta discovery requests place credentials only in headers', () => {
  const ollamaRequest = requests.find((request) => new URL(request.url).hostname === 'ollama.example.test');
  assert.ok(ollamaRequest);
  const ollamaUrl = new URL(ollamaRequest.url);
  assert.equal(ollamaUrl.pathname, '/api/tags');
  assert.equal(ollamaUrl.username, '');
  assert.equal(ollamaUrl.password, '');
  assert.equal(ollamaUrl.search, '');
  assert.equal(ollamaRequest.headers.get('authorization'), 'Bearer test-ollama-token');
  const metaRequest = requests.find((request) => new URL(request.url).hostname === 'meta.example.test');
  assert.ok(metaRequest);
  const metaUrl = new URL(metaRequest.url);
  assert.equal(metaUrl.pathname, '/v1/models');
  assert.equal(metaUrl.username, '');
  assert.equal(metaUrl.password, '');
  assert.equal(metaUrl.search, '');
  assert.equal(metaRequest.headers.get('authorization'), 'Bearer test-meta-api-key-secret');
});

test('read-only discovery fails closed on unsafe provider profile URLs without issuing a request', async () => {
  const prior = {
    META_BASE_URL: process.env.META_BASE_URL,
    OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
  };
  try {
    for (const endpoint of [
      'http://meta.example.test/v1',
      'https://metadata-user:fixture-secret@meta.example.test/v1',
      'https://meta.example.test/v1?token=fixture-secret',
      'https://meta.example.test/v1#fixture-secret',
      'ftp://localhost/v1',
    ]) {
      process.env.META_BASE_URL = endpoint;
      // The native Ollama URL helper strips query/hash, so validate before calling it.
      process.env.OLLAMA_BASE_URL = 'https://ollama.example.test:11434?token=fixture-secret';
      const start = requests.length;
      const observed = await discoverGlobalProviders('unsafe-profile-regression', { persistConnections: false });
      assert.equal(requests.slice(start).some(request => /Bearer test-meta-api-key-secret|Bearer test-ollama-token/.test(request.headers.get('authorization') || '')), false);
      for (const id of ['meta', 'ollama']) {
        const provider = observed.find(candidate => candidate.id === id)!;
        assert.equal(provider.authenticated, false);
        assert.equal(provider.authorization, 'pending');
        assert.deepEqual(provider.models, []);
        assert.doesNotMatch(JSON.stringify(provider), /fixture-secret|metadata-user|test-meta-api-key-secret|test-ollama-token/);
      }
    }
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('malformed and rate-limited model-list responses do not authenticate Meta', async () => {
  metaProbeStatus = 200;
  metaProbeMalformed = true;
  const malformed = await discoverGlobalProviders('provider-discovery-malformed-success-regression', { persistConnections: false });
  assert.equal(malformed.find((provider) => provider.id === 'meta')?.availability, 'error');
  assert.equal(malformed.find((provider) => provider.id === 'meta')?.authenticated, false);
  metaProbeMalformed = false;
  metaProbeStatus = 429;
  const rateLimited = await discoverGlobalProviders('provider-discovery-rate-limit-auth-regression', { persistConnections: false });
  const meta = rateLimited.find((provider) => provider.id === 'meta');
  assert.equal(meta?.availability, 'rate_limited');
  assert.equal(meta?.authenticated, false);
  assert.equal(meta?.reason?.includes('test-meta-api-key-secret'), false);
});

test('classifies billing responses as quota exhaustion without authenticating Meta', async () => {
  metaProbeStatus = 402;
  const billing = await discoverGlobalProviders('provider-discovery-billing-limit-regression', { persistConnections: false });
  const meta = billing.find((provider) => provider.id === 'meta');
  assert.equal(meta?.availability, 'quota_exhausted');
  assert.equal(meta?.authenticated, false);
  assert.equal(meta?.reason, 'quota_or_billing_limit');
});

test('preserves legacy classification for non-400 4xx billing wording', async () => {
  metaProbeStatus = 404;
  metaProbeErrorMessage = 'upstream quota exceeded';
  const notFound = await discoverGlobalProviders('provider-discovery-404-quota-wording-regression', { persistConnections: false });
  const missingMeta = notFound.find((provider) => provider.id === 'meta');
  assert.equal(missingMeta?.availability, 'error');
  assert.equal(missingMeta?.reason, 'quota_or_billing_limit');

  metaProbeStatus = 429;
  metaProbeErrorMessage = 'provider billing maintenance';
  const billingRateLimit = await discoverGlobalProviders('provider-discovery-429-billing-wording-regression', { persistConnections: false });
  const rateLimitedMeta = billingRateLimit.find((provider) => provider.id === 'meta');
  assert.equal(rateLimitedMeta?.availability, 'rate_limited');
  assert.equal(rateLimitedMeta?.reason, 'quota_or_billing_limit');

  metaProbeStatus = 400;
  metaProbeErrorMessage = 'temporary provider failure';
});

test('does not classify provider 5xx quota wording as a billing-limit reason', async () => {
  metaProbeStatus = 503;
  metaProbeErrorMessage = 'upstream quota exceeded';
  const failure = await discoverGlobalProviders('provider-discovery-5xx-quota-wording-regression', { persistConnections: false });
  const meta = failure.find((provider) => provider.id === 'meta');
  assert.equal(meta?.availability, 'unreachable');
  assert.equal(meta?.reason, 'provider_service_error');
  metaProbeStatus = 429;
  const quotaLimited = await discoverGlobalProviders('provider-discovery-429-quota-reason-regression', { persistConnections: false });
  const limitedMeta = quotaLimited.find((provider) => provider.id === 'meta');
  assert.equal(limitedMeta?.availability, 'quota_exhausted');
  assert.equal(limitedMeta?.reason, 'quota_or_billing_limit');
  metaProbeStatus = 400;
  metaProbeErrorMessage = 'temporary provider failure';
});

test('server and network errors fail closed and redact endpoint credentials', async () => {
  metaProbeStatus = 503;
  const serverError = await discoverGlobalProviders('provider-discovery-server-error-auth-regression', { persistConnections: false });
  const unavailable = serverError.find((provider) => provider.id === 'meta');
  assert.equal(unavailable?.availability, 'unreachable');
  assert.equal(unavailable?.authenticated, false);
  assert.equal(unavailable?.reason?.includes('test-meta-api-key-secret'), false);
  metaProbeStatus = 400;
  metaProbeThrows = true;
  const networkError = await discoverGlobalProviders('provider-discovery-network-error-redaction-regression', { persistConnections: false });
  const meta = networkError.find((provider) => provider.id === 'meta');
  assert.equal(meta?.availability, 'unreachable');
  assert.equal(meta?.reason?.includes('meta-user'), false);
  assert.equal(meta?.reason?.includes('meta-password'), false);
  assert.equal(meta?.reason?.includes('meta-url-secret'), false);
  assert.match(meta?.reason || '', /request failed for https:\/\/meta\.example\.test\/v1\/models/);
  assert.equal(meta?.reason?.includes('[REDACTED]'), false);
  metaProbeThrows = false;
});

test('read-only NVIDIA model discovery does not imply inference authorization', async () => {
  const nvidia = providers.find((provider) => provider.id === 'nvidia');
  assert.ok(nvidia);
  assert.equal(nvidia.availability, 'available');
  assert.equal(nvidia.authenticated, false);
  assert.equal(nvidia.authorization, 'pending');
  assert.match(nvidia.reason || '', /inference verification requires a separately authorized user request/i);
  assert.ok(nvidia.models.includes('nvidia/test-model'));
  const before = getGlobalProviderDiscoverySnapshot().find((provider) => provider.id === 'nvidia');
  assert.equal(before?.authorization, 'pending');
  await captureProviderInferenceVerification('nvidia')?.('nvidia/inference-confirmed-only');
  const afterInference = getGlobalProviderDiscoverySnapshot().find((provider) => provider.id === 'nvidia');
  assert.equal(afterInference?.authenticated, true);
  assert.equal(afterInference?.authorization, 'configured');
  assert.ok(afterInference?.models.includes('nvidia/inference-confirmed-only'));
  const refreshedProviders = await discoverGlobalProviders('provider-discovery-refresh-regression-test', { persistConnections: false });
  const returnedAfterRefresh = refreshedProviders.find((provider) => provider.id === 'nvidia');
  assert.equal(returnedAfterRefresh?.authenticated, true,
    'the refresh result must expose the preserved inference proof, not the raw unauthenticated model-list probe');
  assert.equal(returnedAfterRefresh?.authorization, 'configured');
  assert.ok(returnedAfterRefresh?.models.includes('nvidia/inference-confirmed-only'));
  const afterRefresh = getGlobalProviderDiscoverySnapshot().find((provider) => provider.id === 'nvidia');
  assert.equal(afterRefresh?.authenticated, true);
  assert.equal(afterRefresh?.authorization, 'configured');
  assert.ok(afterRefresh?.models.includes('nvidia/inference-confirmed-only'));
});

test('credential rotation invalidates prior NVIDIA inference proof', async () => {
  process.env.NVIDIA_API_KEY = 'rotated-nvidia-test-key';
  await discoverGlobalProviders('provider-discovery-rotated-key-regression-test', { persistConnections: false });
  const provider = getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === 'nvidia');
  assert.equal(provider?.authenticated, false);
  assert.equal(provider?.authorization, 'pending');
});

test('fresh NVIDIA 401 and 403 responses revoke previous inference proof', async () => {
  await captureProviderInferenceVerification('nvidia')?.('nvidia/inference-confirmed-only');
  nvidiaProbeStatus = 401;
  await discoverGlobalProviders('provider-discovery-nvidia-401-revocation', { persistConnections: false });
  let provider = getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === 'nvidia');
  assert.equal(provider?.availability, 'auth_failure');
  assert.equal(provider?.authenticated, false);
  assert.equal(provider?.authorization, 'pending');
  assert.equal(provider?.models.includes('nvidia/inference-confirmed-only'), false);
  await captureProviderInferenceVerification('nvidia')?.('nvidia/inference-confirmed-only');
  nvidiaProbeStatus = 403;
  await discoverGlobalProviders('provider-discovery-nvidia-403-revocation', { persistConnections: false });
  provider = getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === 'nvidia');
  assert.equal(provider?.availability, 'auth_failure');
  assert.equal(provider?.authenticated, false);
  assert.equal(provider?.authorization, 'pending');
  assert.equal(provider?.models.includes('nvidia/inference-confirmed-only'), false);
});

test('provider discovery uses GET only and never invokes inference endpoints', () => {
  const gemini = providers.find((provider) => provider.id === 'gemini');
  assert.ok(gemini);
  assert.ok(gemini.models.includes('gemini-2.5-flash'));
  assert.equal(requests.some((request) => request.method !== 'GET'), false);
  assert.equal(requests.some((request) => request.url.endsWith('/chat/completions')), false);
});

test('NVIDIA inference verification expires and requires a fresh authorized inference', async () => {
  nvidiaProbeStatus = 200;
  await captureProviderInferenceVerification('nvidia')?.('nvidia/inference-freshness-test');
  const maxAge = getGlobalProviderDiscoveryPolicy().nvidiaInferenceVerificationMaxAgeMs;
  const verified = getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === 'nvidia');
  assert.equal(verified?.authenticated, true);
  assert.equal(verified?.authorization, 'configured');

  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + maxAge + 1;
    const expired = getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === 'nvidia');
    assert.equal(expired?.authenticated, false);
    assert.equal(expired?.authorization, 'pending');
    assert.match(expired?.reason || '', /inference verification expired/i);

    const refreshed = await discoverGlobalProviders('provider-discovery-expired-inference-proof', { persistConnections: false });
    const returned = refreshed.find((entry) => entry.id === 'nvidia');
    assert.equal(returned?.authenticated, false);
    assert.equal(returned?.authorization, 'pending');
  } finally {
    Date.now = originalNow;
  }
});


test('cached discovery is invalidated immediately when authorization, key or endpoint changes', async () => {
  metaProbeStatus = 200;
  const changes = [
    ['META_AUTHORIZED', 'false'],
    ['META_API_KEY', 'rotated-test-key'],
    ['META_BASE_URL', 'https://different.example.test/v1'],
  ] as const;
  for (const [key, value] of changes) {
    const old = process.env[key];
    await discoverGlobalProviders('configuration-binding-regression', { persistConnections: false });
    assert.equal(getGlobalProviderDiscoverySnapshot().find(p => p.id === 'meta')?.authenticated, true);
    try {
      process.env[key] = value;
      const stale = getGlobalProviderDiscoverySnapshot().find(p => p.id === 'meta');
      assert.equal(stale?.authenticated, false);
      assert.equal(stale?.authorization, 'pending');
      assert.deepEqual(stale?.models, []);
    } finally {
      if (old === undefined) delete process.env[key]; else process.env[key] = old;
    }
  }
});


test('a delayed NVIDIA discovery probe cannot overwrite newer verification', async () => {
  const originalKey = process.env.NVIDIA_API_KEY;
  const fetcher = globalThis.fetch;
  let resolveOld!: (response: Response) => void;
  const oldResponse = new Promise<Response>((resolve) => { resolveOld = resolve; });
  let requests = 0;
  try {
    process.env.NVIDIA_API_KEY = 'old-key';
    globalThis.fetch = (async (input, init) => {
      if (new URL(String(input)).hostname !== 'nvidia.example.test') return fetcher(input, init);
      requests++;
      return requests === 1 ? oldResponse : Response.json({ data: [{ id: 'nvidia/new-discovered-model' }] });
    }) as typeof fetch;
    const oldProbe = discoverGlobalProviders('old-probe', { persistConnections: false });
    assert.equal(requests, 1);
    process.env.NVIDIA_API_KEY = 'new-key';
    await discoverGlobalProviders('new-probe', { persistConnections: false });
    const verify = captureProviderInferenceVerification('nvidia');
    assert.ok(verify);
    await verify('nvidia/verified-model');
    resolveOld(Response.json({ data: [{ id: 'nvidia/stale-discovered-model' }] }));
    const stale = (await oldProbe).find((entry) => entry.id === 'nvidia');
    const current = getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === 'nvidia');
    assert.equal(current?.authenticated, true);
    assert.deepEqual(current?.models, ['nvidia/new-discovered-model', 'nvidia/verified-model']);
    // The discarded probe reports the newer verified state, not a synthetic outage.
    assert.deepEqual(stale, current, 'a discarded stale probe returns the current configuration view');
    assert.ok(!stale?.models.includes('nvidia/stale-discovered-model'));
  } finally {
    globalThis.fetch = fetcher;
    if (originalKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = originalKey;
  }
});

// Offline stand-in for the connection registry tables: records statements instead of
// reaching a database, and echoes upserted rows back so registerConnection can map them.
function useOfflineRegistry(t: { mock: { method: (...args: any[]) => unknown } }) {
  const transactions: string[][] = [];
  const upserts: Array<{ id: string; status: string; generation: string | undefined }> = [];
  const withdrawals: unknown[][] = [];
  const label = (sql: string) => /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql) ? sql.trim().toUpperCase()
    : /INSERT INTO connection_registry/.test(sql) ? 'UPSERT'
    : /INSERT INTO connection_events/.test(sql) ? 'EVENT'
    : /UPDATE connection_registry/.test(sql) ? 'WITHDRAW'
    : 'OTHER';
  const hooks: { onStatement?: (label: string, values: unknown[]) => void; failWithdrawal?: Error } = {};
  const handle = (sql: string, values: unknown[] = []) => {
    hooks.onStatement?.(label(sql), values);
    if (/INSERT INTO connection_registry/.test(sql)) {
      const metadata = JSON.parse(String(values[11]));
      upserts.push({ id: String(values[0]), status: String(values[4]), generation: metadata.configurationGeneration });
      return { rows: [{ id: values[0], provider: values[1], display_name: values[2], auth_type: values[3], status: values[4], scopes: JSON.parse(String(values[5])), risk: values[6], requires_human_approval: true, metadata }] };
    }
    if (/UPDATE connection_registry/.test(sql)) {
      if (hooks.failWithdrawal) throw hooks.failWithdrawal;
      assert.match(sql, /IS DISTINCT FROM \$2/, 'withdrawal spares only the current generation');
      withdrawals.push(values);
    }
    return { rows: [] };
  };
  t.mock.method(Pool.prototype, 'query', async (sql: string, values?: unknown[]) => handle(sql, values));
  t.mock.method(Pool.prototype, 'connect', async () => {
    const statements: string[] = [];
    transactions.push(statements);
    return {
      query: async (sql: string, values?: unknown[]) => {
        statements.push(label(sql));
        return handle(sql, values);
      },
      release: () => undefined,
    };
  });
  return { transactions, upserts, withdrawals, hooks };
}

function withEnvironment(keys: string[]) {
  const saved = new Map(keys.map((key) => [key, process.env[key]] as const));
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

for (const [served, verification] of [
  ['nvidia/dated-snapshot', 'differs'],
  [undefined, 'unreported'],
  ['nvidia/test-model', 'matches'],
] as const) {
  test(`NVIDIA verification records the served model (${served ?? 'unreported'}) separately from the request`, async (t) => {
    const restore = withEnvironment(['DATABASE_URL', 'NVIDIA_API_KEY']);
    t.after(() => {
      restore();
      getGlobalProviderDiscoverySnapshot(); // Observe restoration so this case's proof cannot leak.
    });
    const registry = useOfflineRegistry(t);
    const model = 'nvidia/test-model';
    const fixtureKey = `test-nvidia-model-evidence-${verification}`;
    process.env.NVIDIA_API_KEY = fixtureKey; // Distinct configuration generation for every case.
    const discovered = await discoverGlobalProviders('nvidia-model-evidence', { persistConnections: false });
    const before = discovered.find((entry) => entry.id === 'nvidia');
    assert.equal(before?.authenticated, false, 'each case must start without a prior inference proof');
    assert.equal(before?.authorization, 'pending');
    assert.deepEqual(before?.models, [model]);
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    const fetcher = globalThis.fetch;
    const responseText = `offline NVIDIA response: ${verification}`;
    const inferenceRequests: Array<{ url: string; model: string; authorization: string | null }> = [];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') return fetcher(input, init);
      const url = input instanceof Request ? input.url : String(input);
      inferenceRequests.push({ url, model: JSON.parse(String(init.body)).model, authorization: new Headers(init.headers).get('authorization') });
      return Response.json({ model: served, choices: [{ message: { content: responseText }, finish_reason: 'stop' }] });
    });
    let metadata: Record<string, unknown> = {};
    let event: Record<string, unknown> = {};
    registry.hooks.onStatement = (statement, values) => {
      if (statement === 'UPSERT' && values[0] === 'provider-nvidia') metadata = JSON.parse(String(values[11]));
      if (statement === 'EVENT' && values[2] === 'provider_inference_verified') event = JSON.parse(String(values[4]));
    };
    const result = await executeThroughProviderRegistry({
      requiredProvider: 'nvidia', model, messages: [{ role: 'user', content: 'offline test' }],
    });
    assert.equal(result.executionOutcome, 'completed');
    assert.deepEqual(result.attemptedProviders, ['nvidia']);
    assert.equal(result.response?.text, responseText);
    assert.deepEqual(inferenceRequests, [{ url: 'https://nvidia.example.test/v1/chat/completions', model, authorization: `Bearer ${fixtureKey}` }]);
    const after = getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === 'nvidia');
    assert.equal(after?.authenticated, true);
    assert.equal(after?.authorization, 'configured');
    assert.deepEqual(after?.models, [model]);
    assert.equal(metadata.lastInferenceModel, served ?? null);
    assert.equal(metadata.lastInferenceRequestedModel, model);
    assert.equal(metadata.lastInferenceModelVerification, verification);
    assert.equal(event.modelId, served ?? null);
    assert.equal(event.requestedModel, model);
    assert.equal(event.servedModel, served ?? null);
    assert.equal(event.servedModelVerification, verification);
    assert.deepEqual(metadata.models, [model], 'a served snapshot is not a new routing candidate');
  });
}

test('NVIDIA verification commits its registry row and event together, only while the configuration is current', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'DATABASE_URL']);
  const registry = useOfflineRegistry(t);
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    process.env.NVIDIA_API_KEY = 'transaction-key-a';
    const current = captureProviderInferenceVerification('nvidia');
    assert.ok(current);
    await current('nvidia/test-model');

    process.env.NVIDIA_API_KEY = 'transaction-key-b';
    const rotated = captureProviderInferenceVerification('nvidia');
    assert.ok(rotated);
    // The credential rotates after the writes are staged but before the commit decision.
    registry.hooks.onStatement = (statement) => {
      if (statement === 'EVENT') process.env.NVIDIA_API_KEY = 'transaction-key-c';
    };
    await rotated('nvidia/test-model');
  } finally {
    registry.hooks.onStatement = undefined;
    restore();
  }
  assert.deepEqual(registry.transactions, [
    ['BEGIN', 'UPSERT', 'EVENT', 'COMMIT'],
    ['BEGIN', 'UPSERT', 'EVENT', 'ROLLBACK'],
  ], 'a superseded configuration publishes neither the authorized row nor its verification event');
});

test('a stale NVIDIA probe withdraws authorization outside the current configuration only', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'DATABASE_URL']);
  const registry = useOfflineRegistry(t);
  const fetcher = globalThis.fetch;
  let releaseStale!: (response: Response) => void;
  const staleResponse = new Promise<Response>((resolve) => { releaseStale = resolve; });
  let nvidiaRequests = 0;
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    globalThis.fetch = (async (input, init) => {
      if (new URL(String(input)).hostname !== 'nvidia.example.test') return fetcher(input, init);
      nvidiaRequests++;
      return nvidiaRequests === 1 ? staleResponse : Response.json({ data: [{ id: 'nvidia/test-model' }] });
    }) as typeof fetch;

    process.env.NVIDIA_API_KEY = 'generation-old-key';
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
    const oldGeneration = registry.upserts.at(-1)?.generation;
    assert.ok(oldGeneration, 'the verified row records its configuration generation');

    const staleDiscovery = discoverGlobalProviders('stale-probe-generation-test');
    assert.equal(nvidiaRequests, 1);
    process.env.NVIDIA_API_KEY = 'generation-new-key';
    await discoverGlobalProviders('current-probe-generation-test');
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
    const newGeneration = registry.upserts.at(-1)?.generation;
    assert.ok(newGeneration);
    assert.notEqual(newGeneration, oldGeneration);
    assert.equal(registry.withdrawals.length, 0, 'nothing is withdrawn before the stale probe returns');

    const upsertsBeforeRelease = registry.upserts.length;
    releaseStale(Response.json({ data: [{ id: 'nvidia/stale-model' }] }));
    const stale = (await staleDiscovery).find((entry) => entry.id === 'nvidia');
    const nvidiaUpsertsAfterRelease = registry.upserts.slice(upsertsBeforeRelease).filter((entry) => entry.id === 'provider-nvidia');
    assert.deepEqual(nvidiaUpsertsAfterRelease, [], 'the stale probe does not re-persist the superseded configuration');
    assert.equal(registry.withdrawals.length, 1);
    const [connectionId, generation, patch] = registry.withdrawals[0];
    assert.equal(connectionId, 'provider-nvidia');
    assert.equal(generation, newGeneration, 'the row verified for the current configuration is spared');
    assert.equal(JSON.parse(String(patch)).authorization, 'pending');
    assert.equal(stale?.authenticated, true, 'the stale call reports the current verified configuration');
  } finally {
    globalThis.fetch = fetcher;
    restore();
  }
});

// Starts an NVIDIA discovery whose probe waits until released, then runs `during` before releasing it.
async function runStaleNvidiaDiscovery(during: () => Promise<void> | void) {
  const fetcher = globalThis.fetch;
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  let first = true;
  globalThis.fetch = (async (input, init) => {
    if (new URL(String(input)).hostname !== 'nvidia.example.test') return fetcher(input, init);
    if (first) { first = false; return pending; }
    return Response.json({ data: [{ id: 'nvidia/test-model' }] });
  }) as typeof fetch;
  try {
    const discovery = discoverGlobalProviders('stale-probe');
    await during();
    release(Response.json({ data: [{ id: 'nvidia/stale-model' }] }));
    return await discovery;
  } finally {
    globalThis.fetch = fetcher;
  }
}

test('a stale probe withdraws an older authorization after more than one rotation', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'DATABASE_URL']);
  const registry = useOfflineRegistry(t);
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    process.env.NVIDIA_API_KEY = 'rotation-key-a';
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
    const generationA = registry.upserts.at(-1)?.generation;
    process.env.NVIDIA_API_KEY = 'rotation-key-b';
    // Rotates again to C while the probe for B is still in flight; B never persisted anything.
    await runStaleNvidiaDiscovery(() => { process.env.NVIDIA_API_KEY = 'rotation-key-c'; });
    assert.equal(registry.withdrawals.length, 1, 'the row verified for A is withdrawn');
    const withdrawnOutside = registry.withdrawals[0][1];
    assert.notEqual(withdrawnOutside, generationA);
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
    assert.equal(registry.upserts.at(-1)?.generation, withdrawnOutside, 'only the current configuration C is spared');
  } finally {
    restore();
  }
});

test('evidence captured before a configuration change is rejected after the change is reverted', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'NVIDIA_AUTHORIZED', 'DATABASE_URL']);
  const registry = useOfflineRegistry(t);
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    process.env.NVIDIA_API_KEY = 'restored-key';
    const dispatchedBeforeDisable = captureProviderInferenceVerification('nvidia');
    assert.ok(dispatchedBeforeDisable);
    process.env.NVIDIA_AUTHORIZED = 'false';
    getGlobalProviderDiscoverySnapshot();
    process.env.NVIDIA_AUTHORIZED = 'true';
    await dispatchedBeforeDisable('nvidia/test-model');
    assert.deepEqual(registry.transactions, [], 'the earlier dispatch publishes nothing');
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
    assert.deepEqual(registry.transactions, [['BEGIN', 'UPSERT', 'EVENT', 'COMMIT']], 'a fresh dispatch still verifies');
  } finally {
    restore();
  }
});

test('inference proof does not survive an observed disable and re-enable of the same settings', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'NVIDIA_AUTHORIZED', 'DATABASE_URL']);
  const registry = useOfflineRegistry(t);
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    process.env.NVIDIA_API_KEY = 'reenable-key';
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
    assert.equal(getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === 'nvidia')?.authenticated, true);
    process.env.NVIDIA_AUTHORIZED = 'false';
    getGlobalProviderDiscoverySnapshot();
    process.env.NVIDIA_AUTHORIZED = 'true';
    assert.equal(getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === 'nvidia')?.authenticated, false, 'the snapshot asks for fresh inference');
    const upsertsBefore = registry.upserts.length;
    await discoverGlobalProviders('reenable-refresh');
    const nvidiaRows = registry.upserts.slice(upsertsBefore).filter((entry) => entry.id === 'provider-nvidia');
    assert.ok(nvidiaRows.length > 0 && nvidiaRows.every((entry) => entry.status !== 'authorized'), 'a refresh does not republish the old proof');
  } finally {
    restore();
  }
});

test('a rotation while the verification commit is in flight withdraws the committed row', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'DATABASE_URL']);
  const registry = useOfflineRegistry(t);
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    process.env.NVIDIA_API_KEY = 'commit-race-key-a';
    registry.hooks.onStatement = (statement) => {
      if (statement === 'COMMIT') process.env.NVIDIA_API_KEY = 'commit-race-key-b';
    };
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
  } finally {
    registry.hooks.onStatement = undefined;
    restore();
  }
  assert.deepEqual(registry.transactions, [['BEGIN', 'UPSERT', 'EVENT', 'COMMIT'], ['BEGIN', 'WITHDRAW', 'COMMIT']]);
  assert.equal(registry.withdrawals.length, 1);
  assert.notEqual(registry.withdrawals[0][1], registry.upserts.at(-1)?.generation, 'the committed row is outside the current generation');
});

test('a rotation while discovery writes an authorized NVIDIA row withdraws it', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'DATABASE_URL']);
  const registry = useOfflineRegistry(t);
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    process.env.NVIDIA_API_KEY = 'discovery-race-key-a';
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
    registry.hooks.onStatement = (statement, values) => {
      if (statement === 'UPSERT' && values[0] === 'provider-nvidia' && values[4] === 'authorized') process.env.NVIDIA_API_KEY = 'discovery-race-key-b';
    };
    const results = await discoverGlobalProviders('discovery-write-race');
    assert.equal(registry.upserts.filter((entry) => entry.id === 'provider-nvidia').at(-1)?.status, 'authorized', 'the authorized row was written');
    assert.equal(registry.withdrawals.length, 1, 'and then withdrawn');
    assert.equal(results.find((entry) => entry.id === 'nvidia')?.authenticated, false, 'the result reports the current configuration');
  } finally {
    registry.hooks.onStatement = undefined;
    restore();
  }
});

test('a withdrawal rolls back when the configuration changes again, then retries for the newer one', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'DATABASE_URL']);
  const registry = useOfflineRegistry(t);
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    process.env.NVIDIA_API_KEY = 'withdraw-race-key-a';
    let rotated = false;
    registry.hooks.onStatement = (statement) => {
      // C becomes current (and could verify) while the withdrawal computed for B is pending.
      if (statement === 'WITHDRAW' && !rotated) { rotated = true; process.env.NVIDIA_API_KEY = 'withdraw-race-key-c'; }
    };
    await runStaleNvidiaDiscovery(() => { process.env.NVIDIA_API_KEY = 'withdraw-race-key-b'; });
  } finally {
    registry.hooks.onStatement = undefined;
    restore();
  }
  assert.deepEqual(registry.transactions.filter((statements) => statements.includes('WITHDRAW')),
    [['BEGIN', 'WITHDRAW', 'ROLLBACK'], ['BEGIN', 'WITHDRAW', 'COMMIT']],
    'the withdrawal for B never commits; it is retried and committed for C');
  assert.notEqual(registry.withdrawals[0][1], registry.withdrawals[1][1], 'the retry spares the newer generation instead');
});

test('a failed stale withdrawal is logged and discovery still completes', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'DATABASE_URL']);
  const registry = useOfflineRegistry(t);
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
  try {
    process.env.DATABASE_URL = 'postgresql://registry:withdraw-secret@db.internal.test/glorifier';
    process.env.NVIDIA_API_KEY = 'withdraw-failure-key-a';
    registry.hooks.failWithdrawal = new Error(`update failed on ${process.env.DATABASE_URL}`);
    const upsertsBefore = registry.upserts.length;
    const results = await runStaleNvidiaDiscovery(() => { process.env.NVIDIA_API_KEY = 'withdraw-failure-key-b'; });
    assert.ok(results.some((entry) => entry.id === 'nvidia'), 'discovery returns the NVIDIA view');
    assert.ok(registry.upserts.slice(upsertsBefore).some((entry) => entry.id === 'provider-ollama'), 'providers after NVIDIA are still persisted');
    const line = warnings.find((entry) => entry.includes('Could not withdraw superseded NVIDIA authorization'));
    assert.ok(line, 'the cleanup failure is reported');
    assert.ok(!line.includes('withdraw-secret'), 'without credentials');
  } finally {
    registry.hooks.failWithdrawal = undefined;
    restore();
  }
});

test('a failed NVIDIA verification write is logged with its cause but without credentials', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'DATABASE_URL']);
  const databaseUrl = 'postgresql://registry-user:registry-password@db.internal.test:5432/glorifier';
  t.mock.method(Pool.prototype, 'query', async () => ({ rows: [] }));
  t.mock.method(Pool.prototype, 'connect', async () => {
    throw new Error(`connect ECONNREFUSED while using ${databaseUrl} and postgres://other:other-secret@replica.test/db redis://cache:slash/secret@cache.test:6379`);
  });
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
  try {
    process.env.DATABASE_URL = databaseUrl;
    process.env.NVIDIA_API_KEY = 'diagnostic-key';
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
  } finally {
    restore();
  }
  const line = warnings.find((entry) => entry.includes('Could not persist NVIDIA inference verification'));
  assert.ok(line, 'the registry failure is reported');
  assert.match(line, /ECONNREFUSED/, 'the cause stays diagnosable');
  for (const secret of ['registry-password', 'other-secret', 'slash/secret', databaseUrl]) assert.ok(!line.includes(secret), `no ${secret} in the log`);
});

test('registry failure redaction stays linear on adversarial error text', async (t) => {
  const restore = withEnvironment(['NVIDIA_API_KEY', 'DATABASE_URL']);
  // A long scheme-like run, then a long run with no "@", "/" or whitespace: every start position in the
  // first run rescans both runs under a backtracking `scheme://userinfo@` regex.
  const adversarial = 'a'.repeat(30000) + '://' + 'b'.repeat(30000) + ' postgres://user:linear-secret@host.test/db';
  t.mock.method(Pool.prototype, 'query', async () => ({ rows: [] }));
  t.mock.method(Pool.prototype, 'connect', async () => { throw new Error(adversarial); });
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
  const started = performance.now();
  try {
    process.env.DATABASE_URL = 'postgresql://test:test@database.invalid/offline';
    process.env.NVIDIA_API_KEY = 'linear-redaction-key';
    await captureProviderInferenceVerification('nvidia')!('nvidia/test-model');
  } finally {
    restore();
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `redaction took ${Math.round(elapsed)} ms`);
  const line = warnings.find((entry) => entry.includes('Could not persist NVIDIA inference verification'));
  assert.ok(line);
  assert.ok(!line.includes('linear-secret'));
});

test('the factory status names the model that a request would reach, not the first one in a catalog', async (t) => {
  const settings = ['GEMINI_API_KEY', 'GEMINI_MODEL', 'GEMINI_AUTHORIZED', 'NVIDIA_AUTHORIZED'] as const;
  const previous = settings.map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  let nvidiaAnswers = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.includes(':generateContent')) return Response.json({ error: { code: 503, message: 'overloaded' } }, { status: 503 });
    return url.hostname === 'generativelanguage.googleapis.com'
      ? Response.json({ models: [{ name: 'models/gemini-2.5-flash-preview-tts' }, { name: 'models/gemini-3.1-flash-lite' }] })
      : nvidiaAnswers && url.hostname === 'nvidia.example.test'
        ? Response.json({ data: [{ id: 'nvidia/test-model' }] })
        : Response.json({ error: 'rejected' }, { status: 401 });
  });
  const agentRuntime = async () => {
    await discoverGlobalProviders('factory-status-test', { persistConnections: false });
    return getAIFactoryOperationsSnapshot().agentRuntime;
  };
  process.env.GEMINI_API_KEY = 'test-factory-key';
  process.env.GEMINI_MODEL = 'gemini-3.1-flash-lite';
  delete process.env.GEMINI_AUTHORIZED;
  delete process.env.NVIDIA_AUTHORIZED;
  // An accepted key is not the owner's permission to use it.
  assert.deepEqual(await agentRuntime(), { provider: null, model: null, status: 'unavailable' });
  process.env.GEMINI_AUTHORIZED = 'true';
  assert.deepEqual(await agentRuntime(), { provider: 'Google Gemini', model: 'gemini-3.1-flash-lite', status: 'available' });

  // NVIDIA comes later in the registry, so a request would still go to Gemini. After a failure Gemini is skipped for a while.
  process.env.NVIDIA_AUTHORIZED = 'true';
  nvidiaAnswers = true;
  assert.equal((await agentRuntime()).provider, 'Google Gemini');
  const failed = await executeThroughProviderRegistry({ messages: [{ role: 'user', content: 'x' }], requiredProvider: 'gemini' });
  assert.deepEqual([failed.response, failed.executionOutcome], [undefined, 'unconfirmed']);
  assert.equal((await agentRuntime()).provider, 'NVIDIA NIM / Nemotron');
});

test('credential-bearing provider discovery refuses redirects and oversized catalogues', async () => {
  const original = globalThis.fetch;
  try {
    for (const fixture of ['redirect', 'declared-oversize', 'streamed-oversize']) {
      let targetCalls = 0;
      let cancelled = false;
      globalThis.fetch = (async (input, init) => {
        const url = new URL(String(input));
        if (url.hostname !== 'generativelanguage.googleapis.com') return original(input, init);
        targetCalls++;
        assert.equal(init?.redirect, 'error');
        assert.equal(new Headers(init?.headers).get('x-goog-api-key'), process.env.GEMINI_API_KEY);
        if (fixture === 'redirect') throw new TypeError('fetch failed: redirect mode is error');
        if (fixture === 'declared-oversize') return new Response('ignored', { headers: { 'content-length': '2097153' } });
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new Uint8Array(2097153)); },
          cancel() { cancelled = true; },
        }));
      }) as typeof fetch;
      const result = await discoverGlobalProviders('provider-catalog-boundary-fixture', { persistConnections: false });
      const gemini = result.find((provider) => provider.id === 'gemini');
      assert.equal(targetCalls, 1);
      assert.equal(gemini?.authenticated, false);
      assert.equal(gemini?.availability, 'unreachable');
      assert.deepEqual(gemini?.models, []);
      if (fixture === 'streamed-oversize') assert.equal(cancelled, true);
    }
  } finally { globalThis.fetch = original; }
});

test('invalid UTF-8 catalog bodies preserve HTTP failure classification and cannot authenticate', async () => {
  const original = globalThis.fetch;
  try {
    for (const [status, availability, reason] of [
      [401, 'auth_failure', 'invalid_or_expired_api_key'],
      [403, 'auth_failure', 'api_key_forbidden_or_access_denied'],
      [402, 'quota_exhausted', 'quota_or_billing_limit'],
      [429, 'rate_limited', 'rate_limited'],
      [503, 'unreachable', 'provider_service_error'],
      [200, 'error', 'invalid_model_list_response'],
    ] as const) {
      globalThis.fetch = (async (input, init) => {
        if (new URL(String(input)).hostname !== 'generativelanguage.googleapis.com') return original(input, init);
        return new Response(new Uint8Array([0xff, 0xfe, 0x61]), { status });
      }) as typeof fetch;
      const result = await discoverGlobalProviders('invalid-utf8-catalog-fixture', { persistConnections: false });
      const gemini = result.find((provider) => provider.id === 'gemini');
      assert.equal(gemini?.availability, availability, String(status));
      assert.equal(gemini?.reason, reason, String(status));
      assert.equal(gemini?.authenticated, false);
      assert.deepEqual(gemini?.models, []);
    }
  } finally { globalThis.fetch = original; }
});
