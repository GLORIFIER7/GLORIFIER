import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import express, { type Response } from 'express';
import type { AddressInfo } from 'node:net';
import { answerUnhandledError, apiError, boundedInteger, callerError, defaultApiBody, requireObject, unexpectedError } from './api-failure';

type Answer = { status: number; body: Record<string, unknown> };

/** Runs `answer` against a response that only records, in production mode, and returns what was logged. */
function record(t: TestContext, answer: (res: Response) => unknown, mode = 'production'): Answer & { logged: unknown[][] } {
  const previous = process.env.NODE_ENV;
  const logged: unknown[][] = [];
  const log = t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args); });
  const seen: Answer = { status: 200, body: {} };
  const res = {
    status(code: number) { seen.status = code; return res; },
    json(body: Record<string, unknown>) { seen.body = body; return res; },
  };
  process.env.NODE_ENV = mode;
  try {
    answer(res as unknown as Response);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
    log.mock.restore();
  }
  return { ...seen, logged };
}

const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });
const refused = withCode('connect ECONNREFUSED 10.0.0.7:5432', 'ECONNREFUSED');

test('an outage is never answered as the caller\'s fault and keeps its details out of the answer', (t) => {
  const outages: unknown[] = [
    refused,
    new AggregateError([refused], ''),
    new AggregateError([new Error('no address answered'), refused], ''),
    new AggregateError([new Error('no address answered')], '', { cause: refused }),
    new TypeError('fetch failed', { cause: refused }),
    new Error('Connection terminated unexpectedly'),
    new Error('timeout exceeded when trying to connect'),
    new Error('DATABASE_URL is not configured'),
    withCode('the database system is shutting down', '57P03'),
    withCode('sorry, too many clients already', '53300'),
    withCode('relation "payout_requests" does not exist', '42P01'),
    Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
  ];
  for (const cause of outages) {
    for (const status of [400, 403, 409]) {
      const answer = record(t, res => apiError(res, status, 'GLR authorization denied', cause));
      assert.equal(answer.status, 503, String(cause));
      assert.deepEqual(answer.body, { ok: false, error: 'A service this request needs is unavailable. Try again shortly.' });
      assert.equal(answer.logged.length, 1, 'the cause is in the log');
      assert.ok(answer.logged[0].includes(cause));
    }
  }
});

test('a refusal keeps its status, and only a server failure is logged', (t) => {
  const refusal = record(t, res => apiError(res, 409, 'GLR commitment rejected', new Error('Intent is not authorized')));
  assert.deepEqual([refusal.status, refusal.body, refusal.logged.length], [409, { ok: false, error: 'GLR commitment rejected' }, 0]);
  const conflict = record(t, res => apiError(res, 409, 'Rejected', withCode('duplicate key value', '23505')));
  assert.equal(conflict.status, 409);

  const cause = new Error('boom');
  const failure = record(t, res => apiError(res, 503, 'Business model unavailable', cause));
  assert.deepEqual([failure.status, failure.body], [503, { ok: false, error: 'Business model unavailable' }]);
  assert.deepEqual(failure.logged, [['[API] %s:', 'Business model unavailable', cause]]);
  assert.equal(record(t, res => apiError(res, 503, 'No model is open')).logged.length, 0, 'an answer without a cause needs no log line');
});

test('details reach the client outside production only, and never for an unexpected failure', (t) => {
  const cause = new Error('why');
  assert.equal(record(t, res => apiError(res, 400, 'Invalid', cause), 'development').body.details, 'why');
  assert.deepEqual(record(t, res => apiError(res, 400, 'Invalid', { field: 'a' }), 'development').body.details, { field: 'a' });
  assert.deepEqual(record(t, res => unexpectedError(res, 500, 'Failed', cause), 'development').body, { ok: false, error: 'Failed' });
  assert.equal(record(t, res => unexpectedError(res, 500, 'Failed', cause), 'development').logged.length, 1);
});

test('a value that PostgreSQL cannot store is the caller\'s to correct', (t) => {
  for (const code of ['22021', '22P05', '22P02', '22007', '22003', '22001']) {
    for (const answer of [apiError, unexpectedError]) {
      const result = record(t, res => answer(res, 503, 'Store unavailable', withCode('invalid input', code)));
      assert.deepEqual([result.status, result.body], [400, { ok: false, error: 'The request holds a value that cannot be stored.' }], code);
      assert.equal(result.logged.length, 1, 'the log keeps the cause, in case the value was ours');
    }
  }
  const refusal = record(t, res => apiError(res, 400, 'Invalid date', withCode('invalid input', '22007')));
  assert.deepEqual([refusal.status, refusal.logged.length], [400, 0]);
});

test('a caller reads the reason the code gave, never the text of a broken program or a service', (t) => {
  const answer = (cause: unknown) => record(t, res => callerError(res, 400, 'Unable to create payout request', cause));
  assert.equal(answer(new Error('Minimum payout is $5')).body.error, 'Minimum payout is $5');
  assert.equal(answer(new TypeError('x is not a function')).body.error, 'Unable to create payout request');
  assert.equal(answer(withCode('duplicate key value', '23505')).body.error, 'Unable to create payout request');
  assert.equal(answer('text').body.error, 'Unable to create payout request');
  const outage = answer(refused);
  assert.deepEqual([outage.status, JSON.stringify(outage.body).includes('10.0.0.7')], [503, false]);
});

test('a limit is always a whole number that the database accepts', () => {
  const cases: Array<[unknown, number]> = [
    [undefined, 100], [null, 100], ['', 100], ['abc', 100], [Number.NaN, 100], [Infinity, 100], [{}, 100], [[], 100],
    ['7', 7], [7.9, 7], ['1.5', 1], [0, 1], [-3, 1], [900, 500], ['500', 500],
  ];
  for (const [value, expected] of cases) assert.equal(boundedInteger(value, 100, 500), expected, JSON.stringify(value));
});

test('no request to the API is answered with a web page', async (t) => {
  const app = express();
  app.use(express.json({ limit: '1kb' }));
  app.use('/api', defaultApiBody);
  app.post('/api/echo', (req, res) => { const { role } = req.body; res.json({ ok: true, role: role ?? null }); });
  app.post('/api/offer', requireObject('offer'), (_req, res) => { res.json({ ok: true }); });
  app.get('/api/broken', () => Promise.reject(new Error('secret host 10.0.0.7')));
  app.get('/api/down', () => Promise.reject(refused));
  app.get('/api/provider', () => Promise.reject(Object.assign(new Error('quota exceeded'), { status: 429 })));
  app.get('/api/items/:id', (_req, res) => { res.json({ ok: true }); });
  app.get('/api/started', (_req, res) => { res.write('{'); throw new Error('too late to answer'); });
  app.use('/api', answerUnhandledError);
  const logged = t.mock.method(console, 'error', () => undefined);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = async (path: string, init?: RequestInit) => {
    const response = await fetch(base + path, init);
    assert.match(String(response.headers.get('content-type')), /application\/json/, path);
    return { status: response.status, body: await response.json() };
  };
  const post = (body: string, type = 'application/json') => ({ method: 'POST', body, headers: { 'content-type': type } });

  assert.deepEqual(await ask('/api/echo', { method: 'POST' }), { status: 200, body: { ok: true, role: null } });
  assert.deepEqual(await ask('/api/echo', post('{"role":"ceo"}')), { status: 200, body: { ok: true, role: 'ceo' } });
  assert.deepEqual(await ask('/api/offer', post('{"offer":{}}')), { status: 200, body: { ok: true } });
  for (const body of ['{}', '{"offer":null}', '{"offer":"text"}', '{"offer":[]}', '{"offer":[{}]}']) {
    assert.deepEqual(await ask('/api/offer', post(body)), { status: 400, body: { ok: false, error: 'offer is required' } }, body);
  }
  const unreadable = { ok: false, error: 'The request could not be read.' };
  assert.deepEqual(await ask('/api/echo', post('{"role":')), { status: 400, body: unreadable });
  assert.deepEqual(await ask('/api/items/%E0%A4%A'), { status: 400, body: unreadable });
  assert.deepEqual(await ask('/api/echo', post(JSON.stringify({ a: 'x'.repeat(2_000) }))), { status: 413, body: { ok: false, error: 'The request is too large.' } });
  assert.equal(logged.mock.callCount(), 0, 'a request that cannot be read is not a server failure');

  assert.deepEqual(await ask('/api/broken'), { status: 500, body: { ok: false, error: 'The request could not be completed.' } });
  assert.deepEqual(await ask('/api/down'), { status: 503, body: { ok: false, error: 'The request could not be completed.' } });
  assert.equal((await ask('/api/provider')).status, 500, 'a provider that refuses us says nothing about the request');
  assert.equal(logged.mock.callCount(), 3);
  await assert.rejects(async () => (await fetch(`${base}/api/started`)).text(), 'an answer that has begun is cut off, not finished as if it were whole');
});
