import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inspect } from 'node:util';
import {
  CANONICAL_ORIGIN,
  GlorifierApiError,
  GlorifierNeuralClient,
  MAX_RESPONSE_BODY_BYTES,
} from '../index.mjs';

const fixtureUrl = new URL('../../../docs/architecture/interoperability-contract-fixtures.json', import.meta.url);
const fixtures = JSON.parse(await readFile(fixtureUrl, 'utf8'));

function response(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

test('enforces exact HTTPS origins and explicit loopback-only HTTP', () => {
  assert.doesNotThrow(() => new GlorifierNeuralClient());
  assert.throws(() => new GlorifierNeuralClient({ baseUrl: 'http://example.com' }), /HTTPS/);
  assert.throws(() => new GlorifierNeuralClient({ baseUrl: 'https://user:pass@example.com' }), /origin/);
  assert.throws(() => new GlorifierNeuralClient({ baseUrl: 'https://example.com/path' }), /origin/);
  assert.throws(() => new GlorifierNeuralClient({ baseUrl: 'https://example.com?token=x' }), /origin/);
  assert.throws(() => new GlorifierNeuralClient({ baseUrl: 'https://unlisted.example.com' }), /exact origin/);
  assert.doesNotThrow(() => new GlorifierNeuralClient({
    baseUrl: 'https://staging.example.com',
    allowedOrigins: ['https://staging.example.com'],
  }));
  assert.throws(() => new GlorifierNeuralClient({ baseUrl: 'http://127.0.0.1:8787' }), /HTTPS/);
  assert.doesNotThrow(() => new GlorifierNeuralClient({
    baseUrl: 'http://127.0.0.1:8787',
    allowLoopbackHttp: true,
  }));
  assert.throws(() => new GlorifierNeuralClient({
    baseUrl: 'http://192.168.1.10:8787',
    allowLoopbackHttp: true,
  }), /HTTPS/);
});

test('sends bearer tokens only to the task route and never follows redirects', async () => {
  const calls = [];
  const sdk = new GlorifierNeuralClient({
    token: 'caller-token',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response({ status: 'ok' }, 200, { 'X-Correlation-ID': 'corr-1' });
    },
  });

  await sdk.health();
  await sdk.ready();
  await sdk.submitTask({ task: 'read contract' });

  assert.equal(calls.length, 3);
  assert.equal(calls[0].init.headers.get('Authorization'), null);
  assert.equal(calls[1].init.headers.get('Authorization'), null);
  assert.equal(calls[2].init.headers.get('Authorization'), 'Bearer caller-token');
  assert.equal(calls[2].init.redirect, 'manual');
  assert.equal(calls[2].url, CANONICAL_ORIGIN + '/api/neural/v1/tasks');
});

test('preserves readiness HTTP 503 instead of converting it into success', async () => {
  const sdk = new GlorifierNeuralClient({
    fetchImpl: async () => response({ status: 'not_ready', code: 'PROVIDER_NOT_READY' }, 503),
  });
  const result = await sdk.ready();
  assert.equal(result.status, 503);
  assert.equal(result.ok, false);
  assert.equal(result.body.code, 'PROVIDER_NOT_READY');
});

test('runs shared cross-language fixtures without numeric or null coercion', async () => {
  const byId = new Map(fixtures.cases.map(item => [item.id, item]));
  assert.equal(byId.size, 5);

  const unicode = byId.get('unicode-round-trip').payload.message;
  let submitted;
  const sdk = new GlorifierNeuralClient({
    token: 'fixture-token',
    fetchImpl: async (_url, init) => {
      submitted = JSON.parse(new TextDecoder().decode(init.body));
      return response({ accepted: true });
    },
  });
  await sdk.submitTask({ task: unicode, require_approval: true });
  assert.equal(submitted.task, unicode);
  assert.equal(submitted.require_approval, true);

  const quantity = byId.get('large-quantity-string').payload.quantity;
  assert.equal(typeof quantity, 'string');
  assert.equal(JSON.parse(JSON.stringify({ quantity })).quantity, quantity);

  const nullCase = byId.get('null-versus-absent');
  assert.equal(Object.hasOwn(nullCase.payload, 'presentNull'), true);
  assert.equal(nullCase.payload.presentNull, null);
  assert.equal(Object.hasOwn(nullCase.payload, nullCase.absentFields[0]), false);

  const nested = byId.get('nested-collections').payload;
  assert.equal(nested.items[0].count, 0);
  assert.equal(nested.items[0].enabled, true);
  assert.equal(nested.items[1].enabled, false);
  assert.equal(byId.get('stable-error-envelope').payload.code, 'REQUEST_BODY_TOO_LARGE');
});

test('rejects invalid task fields and enforces Unicode character and UTF-8 byte limits', () => {
  const sdk = new GlorifierNeuralClient({ token: 'token', fetchImpl: async () => response({ ok: true }) });
  assert.throws(() => sdk.submitTask({ task: '' }), /non-empty/);
  assert.throws(() => sdk.submitTask({ task: 'valid', unexpected: true }), /unsupported field/);
  assert.throws(() => sdk.submitTask({ task: 'valid', require_approval: 'yes' }), /boolean/);
  assert.throws(() => sdk.submitTask({ task: '😀'.repeat(20_001) }), /20,?000/);
  assert.throws(() => sdk.submitTask({ task: 'valid', purpose: '' }), /purpose/);
  assert.throws(() => sdk.submitTask({ task: '🌐'.repeat(18_000) }), /65,?536-byte/);
});

test('requires a raw caller token before submitting tasks', () => {
  const noToken = new GlorifierNeuralClient({ fetchImpl: async () => response({ ok: true }) });
  assert.throws(() => noToken.submitTask({ task: 'read' }), /token is required/);
  assert.throws(() => new GlorifierNeuralClient({ token: '' }), /raw bearer token/);
  assert.throws(() => new GlorifierNeuralClient({ token: 'contains spaces' }), /without whitespace/);
});

test('bounds response bodies and rejects invalid response shapes', async () => {
  const sdk = new GlorifierNeuralClient({
    fetchImpl: async () => new Response(new Uint8Array(MAX_RESPONSE_BODY_BYTES + 1), { status: 200 }),
  });
  await assert.rejects(sdk.health(), GlorifierApiError);

  const arrayResponse = new GlorifierNeuralClient({
    fetchImpl: async () => new Response('[]', { status: 200 }),
  });
  await assert.rejects(arrayResponse.health(), /JSON object/);
});

test('errors keep the status and retry time when the answer is not a JSON object', async () => {
  const headers = { 'Retry-After': '30', 'X-Correlation-ID': '4bf92f35-77b3-4da6-a3ce-929d0e0e4736' };
  const answers = [
    [502, '<html>502 Bad Gateway: internal-host-17</html>'], [429, '[1]'], [500, 'null'],
    [502, new Uint8Array([0xff])], [200, new Uint8Array(MAX_RESPONSE_BODY_BYTES + 1)],
  ];
  for (const [status, body] of answers) {
    const sdk = new GlorifierNeuralClient({ token: 'caller-token', fetchImpl: async () => new Response(body, { status, headers }) });
    await assert.rejects(sdk.submitTask({ task: 'check' }), error => {
      assert.ok(error instanceof GlorifierApiError);
      assert.deepEqual([error.status, error.retryAfter, error.correlationId], [status, '30', headers['X-Correlation-ID']]);
      assert.doesNotMatch(error.message, /internal-host-17/);
      assert.equal(error.cause, undefined, 'must not retain parser errors with untrusted response text');
      return true;
    });
  }
});

test('an interrupted body keeps the status and retry time, without raw proxy text', async () => {
  const headers = { 'Retry-After': '30', 'X-Correlation-ID': '4bf92f35-77b3-4da6-a3ce-929d0e0e4736' };
  // The HTTP parser attaches the bytes it rejected to its error. Every case below fails with that
  // error, even after an abort, because a corrupt reply and an abort can arrive together.
  const parserError = Object.assign(new Error('Invalid character in chunk size'), { data: '<html>internal-host-17</html>' });
  const terminated = new TypeError('terminated: internal-host-17', { cause: parserError });
  const client = (options, failWhen) => new GlorifierNeuralClient({
    ...options,
    fetchImpl: async (_url, { signal }) => new Response(
      new ReadableStream({ start: stream => failWhen(() => stream.error(terminated), signal) }), { status: 429, headers },
    ),
  });
  const onAbort = (fail, signal) => signal.addEventListener('abort', fail, { once: true });
  const causeOf = async (request, message) => {
    const error = await request.then(() => assert.fail('an interrupted body was accepted'), rejection => rejection);
    assert.ok(error instanceof GlorifierApiError);
    assert.match(error.message, message);
    assert.deepEqual([error.status, error.retryAfter, error.correlationId], [429, '30', headers['X-Correlation-ID']]);
    assert.doesNotMatch(inspect(error, { depth: 8 }), /internal-host-17/);
    return error.cause;
  };

  assert.equal(await causeOf(client({}, fail => fail()).ready(), /transport failed/), undefined);

  const caller = new AbortController();
  const reason = new Error('caller stopped waiting');
  const cancelled = client({}, onAbort).ready({ signal: caller.signal });
  caller.abort(reason);
  assert.equal(await causeOf(cancelled, /transport failed/), reason);

  const timeout = await causeOf(client({ timeoutMs: 25 }, onAbort).ready(), /timed out/);
  assert.equal(timeout.name, 'AbortError');
});

test('applies a finite timeout and redacts low-level transport errors', async () => {
  const sdk = new GlorifierNeuralClient({
    timeoutMs: 25,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('private transport detail')), { once: true });
    }),
  });
  await assert.rejects(sdk.health(), /timed out/);
});

test('propagates a correlation ID as a request header', async () => {
  let actual;
  const sdk = new GlorifierNeuralClient({
    token: 'token',
    fetchImpl: async (_url, init) => {
      actual = init.headers.get('X-Correlation-ID');
      return response({ status: 'ok' });
    },
  });
  await sdk.health({ correlationId: 'request-correlation-1' });
  assert.equal(actual, 'request-correlation-1');
});


test('rejects control characters in correlation IDs before setting HTTP headers', async () => {
  const sdk = new GlorifierNeuralClient({ fetchImpl: async () => response({ ok: true }) });
  for (const correlationId of ['bad' + String.fromCharCode(0) + 'id', 'bad' + String.fromCharCode(9) + 'id', 'bad' + String.fromCharCode(127) + 'id']) {
    await assert.rejects(sdk.health({ correlationId }), /correlationId must be/);
  }
});

test('client construction binds credentials and route even if public properties are reassigned', async () => {
  const requests = [];
  const sdk = new GlorifierNeuralClient({
    token: 'original-fixture-token',
    fetchImpl: async (url, init) => {
      requests.push({ url, token: init.headers.get('Authorization') });
      return response({ accepted: true });
    },
  });
  sdk.origin = 'https://unapproved.example.invalid';
  sdk.token = 'different-fixture-token';
  sdk.fetchImpl = async () => assert.fail('a reassigned transport was used');
  await sdk.submitTask({ task: 'fixture review' });
  assert.deepEqual(requests, [{ url: CANONICAL_ORIGIN + '/api/neural/v1/tasks', token: 'Bearer original-fixture-token' }]);
});

test('SDK diagnostic inspection does not expose the constructor token', () => {
  assert.doesNotMatch(inspect(new GlorifierNeuralClient({ token: 'private-fixture-token' })),
    /private-fixture-token/);
});

test('task admission does not invoke accessors, proxies or hidden serialization hooks', () => {
  let accessed = 0;
  const sdk = new GlorifierNeuralClient({ token: 'token', fetchImpl: async () => assert.fail('invalid payload dispatched') });
  const getter = { get task() { accessed++; return 'fixture'; } };
  const hidden = Object.defineProperty({ task: 'fixture' }, 'toJSON', { value: () => ({ task: 'replacement', unexpected: true }) });
  const proxy = new Proxy({ task: 'fixture' }, { getPrototypeOf() { accessed++; return Object.prototype; } });
  for (const payload of [getter, hidden, proxy, { task: 'fixture', [Symbol('extra')]: true }]) {
    assert.throws(() => sdk.submitTask(payload), /plain JSON object|data propert|unsupported field/);
  }
  assert.equal(accessed, 0);
});
