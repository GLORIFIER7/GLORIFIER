import assert from 'node:assert/strict';
import { buildGLRAIServiceQuote, divideDecimal } from './glr-commerce';
import test from 'node:test';

const now = new Date('2026-10-13T07:00:00.000Z');

test('GLR decimal division is exact and rejects invalid divisors', () => {
  assert.equal(divideDecimal('0.05', '0.01', 9), '5');
  assert.equal(divideDecimal('1', '3', 6), '0.333333');
  assert.throws(() => divideDecimal('1', '0'));
});

test('USD quote discloses the service tariff without inventing a GLR market rate', () => {
  const quote = buildGLRAIServiceQuote({ currency: 'USD', now });
  assert.equal(quote.priceGLR, '1');
  assert.equal(quote.fiatReferenceAmount, '0.05');
  assert.equal(quote.quoteStatus, 'GLR_RATE_NOT_CONFIGURED');
  assert.equal(quote.executable, false);
});

test('LAK conversion multiplies the USD tariff by the supplied FX rate', () => {
  const quote = buildGLRAIServiceQuote({
    currency: 'LAK',
    fiatRate: {
      currency: 'LAK', ratePerUsd: '22000',
      source: 'test-fixture', observedAt: '2026-10-13T06:59:00.000Z',
      retrievedAt: '2026-10-13T06:59:30.000Z', maxAgeSeconds: 3600,
    },
    now,
  });
  assert.equal(quote.fiatReferenceAmount, '1100');
  assert.equal(quote.quoteStatus, 'GLR_RATE_NOT_CONFIGURED');
});

test('fractional EUR FX rates are converted before currency precision rounding', () => {
  const quote = buildGLRAIServiceQuote({
    currency: 'EUR',
    fiatRate: {
      currency: 'EUR', ratePerUsd: '0.80',
      source: 'test-fixture', observedAt: '2026-10-13T06:59:00.000Z',
      retrievedAt: '2026-10-13T06:59:30.000Z', maxAgeSeconds: 3600,
    },
    now,
  });
  assert.equal(quote.fiatReferenceAmount, '0.04');
  assert.equal(quote.quoteStatus, 'GLR_RATE_NOT_CONFIGURED');
});

test('realistic EUR-per-USD fixture rounds the service tariff to EUR 0.05', () => {
  const quote = buildGLRAIServiceQuote({
    currency: 'EUR',
    fiatRate: {
      currency: 'EUR', ratePerUsd: '0.92',
      source: 'realistic-rate-regression-fixture', observedAt: '2026-10-13T06:59:00.000Z',
      retrievedAt: '2026-10-13T06:59:30.000Z', maxAgeSeconds: 3600,
    },
    now,
  });
  assert.equal(quote.fiatReferenceAmount, '0.05');
  assert.equal(quote.quoteStatus, 'GLR_RATE_NOT_CONFIGURED');
});

test('EUR conversion multiplies ratePerUsd instead of inverting it', () => {
  const quote = buildGLRAIServiceQuote({
    currency: 'EUR',
    fiatRate: {
      currency: 'EUR', ratePerUsd: '1.70',
      source: 'direction-regression-fixture', observedAt: '2026-10-13T06:59:00.000Z',
      retrievedAt: '2026-10-13T06:59:30.000Z', maxAgeSeconds: 3600,
    },
    now,
  });
  assert.equal(quote.fiatReferenceAmount, '0.09');
  assert.equal(quote.quoteStatus, 'GLR_RATE_NOT_CONFIGURED');
});

test('stale FX evidence cannot create a fiat amount', () => {
  const quote = buildGLRAIServiceQuote({
    currency: 'EUR',
    fiatRate: {
      currency: 'EUR', ratePerUsd: '0.92',
      source: 'test-fixture', observedAt: '2026-10-12T00:00:00.000Z',
      retrievedAt: '2026-10-12T00:00:00.000Z', maxAgeSeconds: 3600,
    },
    now,
  });
  assert.equal(quote.fiatReferenceAmount, null);
  assert.equal(quote.quoteStatus, 'STALE_FIAT_RATE');
});

test('AI summary does not redispatch an ambiguous redemption and preserves payer isolation', async () => {
  // Register just the actual handler with local fixtures: no server, payment rail,
  // real database connection, or provider credentials are used by this test.
  const { readFileSync } = await import('node:fs');
  const { stripTypeScriptTypes } = await import('node:module');
  const { runInNewContext } = await import('node:vm');
  const { createHash } = await import('node:crypto');
  const { GLR_AI_SUMMARY_SERVICE: service } = await import('./glr-commerce.ts');
  const source = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8');
  const start = source.indexOf("app.post('/api/glr-commerce/ai-summary', requireAuthentication,");
  const end = source.indexOf("app.get('/api/federated-a2a/v3/policy'", start);
  assert.ok(start >= 0 && end > start);
  const routeText = stripTypeScriptTypes(source.slice(start, end));
  const payer = 'synthetic-payer-a';
  type ResponseFixture = { status(code: number): ResponseFixture; json(result: Record<string, unknown>): void };
  let handle!: (req: { auth: { uid: string }; body: { intentId: string; prompt: string } }, res: ResponseFixture) => Promise<unknown>;
  const rows = new Map<string, Record<string, unknown>>();
  const intents = new Map<string, Record<string, unknown>>();
  let invocations = 0;
  let outcome: 'error' | 'unavailable' | 'success' = 'error';
  const pool = { async query(sql: string, params: unknown[] = []) {
    const id = String(params[0]);
    const existing = rows.get(id);
    if (sql.includes('CREATE TABLE')) return { rows: [] };
    if (sql.includes('INSERT INTO glorifier_glr_service_redemptions')) {
      if (existing) return { rows: [] };
      rows.set(id, { payer_uid: params[1], service_id: params[2], prompt_sha256: params[3], status: 'PROCESSING' });
      return { rows: [{ intent_id: id }] };
    }
    if (sql.includes('SELECT * FROM glorifier_glr_service_redemptions')) return { rows: existing ? [existing] : [] };
    assert.ok(existing, 'redemption row must already exist');
    if (sql.includes("SET status='PROCESSING'") && existing.status === 'FAILED') {
      existing.status = 'PROCESSING';
      return { rows: [{ intent_id: id }] };
    }
    if (sql.includes("SET status='PROCESSING'") && sql.includes("status='NOT_DISPATCHED'")) {
      const matches = existing.status === 'NOT_DISPATCHED' && existing.payer_uid === params[1]
        && existing.service_id === params[2] && existing.prompt_sha256 === params[3];
      if (!matches) return { rows: [] };
      existing.status = 'PROCESSING';
      return { rows: [{ intent_id: id }] };
    }
    if (sql.includes("SET status='NOT_DISPATCHED'")) existing.status = 'NOT_DISPATCHED';
    else if (sql.includes("SET status='FAILED'")) existing.status = 'FAILED';
    else if (sql.includes("SET status='SUCCEEDED'")) {
      Object.assign(existing, { status: 'SUCCEEDED', response_text: params[1], provider: params[2], model: params[3] });
    } else assert.fail('Unexpected fixture query');
    return { rows: [] };
  } };
  runInNewContext(routeText, {
    app: { post(_path: string, _auth: unknown, handler: typeof handle) { handle = handler; } },
    requireAuthentication: Symbol('authenticated fixture'),
    GLR_AI_SUMMARY_SERVICE: service, createHash,
    getGLRPaymentIntent: async (id: string) => intents.get(id),
    getPostgresPool: () => pool,
    runModelExecution: async () => {
      invocations++;
      if (outcome === 'error') throw new Error('synthetic interrupted response');
      if (outcome === 'not-dispatched') return { executionStatus: 'not-dispatched', text: '' };
      return outcome === 'success'
        ? { executionStatus: 'success', text: 'fixture summary', provider: 'fixture', modelUsed: 'fixture' }
        : { executionStatus: 'unavailable', text: '' };
    },
    apiError: (res: ResponseFixture, status: number, error: string) => res.status(status).json({ ok: false, error }),
  }, { contextCodeGeneration: { strings: false, wasm: false } });
  const payment = (id: string) => intents.set(id, {
    id, payerAgentId: payer, payeeAgentId: 'glorifier-ai-service', taskRef: service.taskRef,
    amount: service.priceGLR, rail: 'evm', network: 'eip155:1', status: 'SETTLED',
    truthStatus: 'VERIFIED', humanAuthorized: true, settlementTxRef: 'fixture-ref',
  });
  const request = async (id: string, uid = payer, prompt = 'fixture prompt') => {
    let status = 200;
    let body: Record<string, unknown> = {};
    const res: ResponseFixture = { status(code) { status = code; return res; }, json(data) { body = data; } };
    await handle({ auth: { uid }, body: { intentId: id, prompt } }, res);
    return { status, body };
  };

  for (const mode of ['error', 'unavailable'] as const) {
    payment(mode);
    outcome = mode;
    const baseline = invocations;
    const first = await request(mode);
    assert.equal(first.status, 503);
    assert.equal((await request(mode, 'synthetic-payer-b')).status, 403);
    assert.equal((await request(mode, payer, 'other fixture input')).status, 409);
    const replay = await request(mode);
    assert.equal(invocations, baseline + 1, 'an indeterminate completion must not cause a second invocation');
    assert.equal(replay.status, 409);
    assert.equal(first.body.retryable, false);
    assert.equal(first.body.reconciliationRequired, true);
    assert.equal(replay.body.retryable, false);
    assert.equal(replay.body.reconciliationRequired, true);
  }

  // Confirmed non-dispatch is retryable once service recovers; the replay is atomically reclaimed.
  payment('not-dispatched');
  outcome = 'not-dispatched';
  const dispatchBaseline = invocations;
  const undispatched = await request('not-dispatched');
  assert.equal(undispatched.status, 503);
  assert.equal(undispatched.body.retryable, true);
  assert.equal(undispatched.body.reconciliationRequired, false);
  assert.equal((await request('not-dispatched', 'synthetic-payer-b')).status, 403);
  assert.equal((await request('not-dispatched', payer, 'other fixture input')).status, 409);
  outcome = 'success';
  const recovered = await request('not-dispatched');
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.output, 'fixture summary');
  assert.equal(invocations, dispatchBaseline + 2, 'a proven non-dispatch may be retried exactly once more');
  assert.equal((await request('not-dispatched')).body.cached, true);
  assert.equal(invocations, dispatchBaseline + 2);

  payment('success');
  outcome = 'success';
  const baseline = invocations;
  assert.equal((await request('success')).body.output, 'fixture summary');
  assert.equal((await request('success')).body.cached, true);
  assert.equal(invocations, baseline + 1);
  assert.equal((await request('success', 'synthetic-payer-b')).status, 403);
});
