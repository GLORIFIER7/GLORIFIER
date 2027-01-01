import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { startIsolatedServer } from './isolated-server.mjs';

const internalToken = randomBytes(32).toString('hex');
const unavailable = 'A service this request needs is unavailable. Try again shortly.';

test('with its database down, the server says so and never blames the request', { timeout: 90_000 }, async (t) => {
  // Nothing listens on port 1, so every connection is refused.
  const { baseUrl, output } = await startIsolatedServer(t, {
    DATABASE_URL: 'postgresql://postgres@127.0.0.1:1/postgres',
    GLORIFIER_INTERNAL_SERVICE_TOKEN: internalToken,
    GLORIFIER_A2A_SIGNING_SECRET: randomBytes(32).toString('hex'),
  }, { healthStatus: 503 });

  const ask = async (path, init = {}) => {
    const response = await fetch(baseUrl + path, {
      ...init,
      headers: { 'x-glorifier-internal-token': internalToken, ...(init.body ? { 'content-type': 'application/json' } : {}) },
      signal: AbortSignal.timeout(15_000),
    });
    assert.match(String(response.headers.get('content-type')), /^application\/json/, `${path} must not answer with a web page`);
    const text = await response.text();
    assert.doesNotMatch(text, /ECONNREFUSED|127\.0\.0\.1/, `${path} must not describe our network`);
    return [response.status, JSON.parse(text)];
  };
  const post = (path, body) => ask(path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
  const failed = (error) => [503, { ok: false, error }];

  await t.test('a write is not refused as if its content were wrong', async () => {
    assert.deepEqual(await post('/api/governance/provenance/events', { type: 'evidence', payload: { a: 1 } }), failed(unavailable));
    assert.deepEqual(await post('/api/collaboration/gemini/event', { action: 'ping' }), failed(unavailable));
    assert.deepEqual(await post('/api/economy/glr/intents/x/settlement-evidence', {}), failed(unavailable));
    assert.match(output(), /\[API\] Unable to append provenance event: .*ECONNREFUSED/s, 'the log names the cause');
  });

  await t.test('an agent request that could not be stored is not accepted', async () => {
    assert.deepEqual(await post('/api/a2a/tasks', { capability: 'research', objective: 'x' }), failed('The request could not be stored'));
  });

  await t.test('a failure that a route does not expect is answered as JSON', async () => {
    assert.deepEqual(await ask('/api/intelligence/status'), failed('The request could not be completed.'));
    assert.deepEqual(await post('/api/agents/tasks', { capability: 'research', objective: 'x', connectionId: 'c' }), failed('The request could not be completed.'));
  });

  await t.test('a request that is itself wrong is still told so', async () => {
    const unreadable = [400, { ok: false, error: 'The request could not be read.' }];
    assert.deepEqual(await post('/api/a2a/tasks', '{"capability":'), unreadable);
    assert.deepEqual(await ask('/api/agents/tasks/%E0%A4%A'), unreadable);
    const refused = async (path, error, body) => assert.deepEqual(await ask(path, { method: body === undefined ? 'GET' : 'POST', body: body && JSON.stringify(body) }), [400, { ok: false, error }]);
    await refused('/api/ai/evaluate-offer', 'offer is required', null);
    await refused('/api/ai/collaborate', 'Each message needs text content', { messages: [null], providerIds: ['openai'] });
    await refused('/api/governance/geas/reconciliation/run', 'Unsupported GEAS architecture manifest schema', { manifest: { schemaVersion: 'x' } });
    await refused('/api/governance/geas/reconciliation/telemetry', 'contextId is required', {});
    await refused('/api/assets/providers/binance-public/quote/a', 'Invalid Binance symbol');
  });
});
