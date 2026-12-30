import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { initializeAgentRuntimePersistence } from './agent-runtime';
import { servedModelEvidence } from './ai/completion';
import { aiOrchestrator } from './ai/orchestrator';
import { getAlpacaStockQuote } from './asset-provider-adapters';
import { readWorkerAppState } from './app-state-worker';
import { getAutonomousGrowthStatus, runAutonomousGrowthCycle } from './autonomous-growth';
import { getWorkUnitSummary, initializeBusinessModel } from './business-model';
import { listClaimableAssets, recordClaimableEvidence, registerClaimableAsset } from './claimable-assets';
import { buildGLRAIServiceQuote, divideDecimal } from './glr-commerce';
import { readAppState } from './db/app-state';
import { discoverGithubBounties, initializeGithubBountyPipeline, recordVerifiedBountyPayout } from './github-bounty-pipeline';
import { getPostgresPool } from './db/postgres';
import { postgresFixture } from './db/postgres.fixture';
import { createCommercialInvoice, listEconomicOperatingSnapshot, recordPaymentEvidence } from './economic-operating-system';
import { createMarketplaceTransaction, recordMarketplacePaymentEvidence, registerMarketplaceParty } from './marketplace-transactions';
import { createMonetizationOpportunity, getMonetizationSprintSnapshot, listMonetizationSprintOpportunities } from './monetization-sprint';
import { PaymentRefusedError, createPayPalOrder, isPayPalMessage } from './payments/paypal';
import { refusal } from './refusal';
import { createPayoutRequest, getAvailablePayoutBalance, initializePayoutRegistry, reservePayout } from './payouts';
import { buildRevenueControlPlaneSnapshot, listRevenueGovernanceEvents } from './revenue-control-plane';
import { aiRequestsLeft, reserveAiRequest, reserveCustomerAiRequest } from './revenue/ai-credits';
import { getRevenueSummary, initializeRevenueLedger, listRevenueEvents, recordRevenueEvent } from './revenue/engine';
import { GUMROAD_BALANCE, getFundingStatus, importGumroadSales } from './revenue/gumroad';
import { captureCheckout, createCheckout, getSubscription, initializeMonetizationTables, recordPayPalReversal } from './revenue/monetization';
import { calculateGlorifierValuation } from './valuation-engine';
import { recordVerifiedOutcome, verifyOutcome } from './verified-outcomes';
import { getWindsorSocialData } from './windsor-social-gateway';
import test, { type TestContext } from 'node:test';

const now = new Date('2026-10-13T07:00:00.000Z');

test('public ledger reads await the shared cold-start schema barrier', async t => {
  const fixture = postgresFixture(t);
  const statements: string[] = [];
  fixture.rejects = (sql) => { statements.push(sql); return false; };
  const [summary, events] = await Promise.all([getRevenueSummary(), listRevenueEvents()]);
  assert.deepEqual(summary, []);
  assert.deepEqual(events, []);
  const init = statements.findIndex(s => s.includes('CREATE TABLE IF NOT EXISTS revenue_ledger'));
  assert.ok(init >= 0);
  assert.equal(statements.filter(s => s.includes('CREATE TABLE IF NOT EXISTS revenue_ledger')).length, 1);
  assert.ok(statements.findIndex(s => s.includes('FROM revenue_ledger')) > init);
});

test('PostgreSQL fixture preserves affected rows, JSON types and additive migrations', async t => {
  const database = postgresFixture(t);
  const db = getPostgresPool();
  await db.query('CREATE TABLE IF NOT EXISTS fixture_migration(id TEXT PRIMARY KEY)');
  await db.query("INSERT INTO fixture_migration(id) VALUES('existing')");
  await db.query('ALTER TABLE fixture_migration ADD COLUMN IF NOT EXISTS details JSONB, ADD COLUMN IF NOT EXISTS label TEXT;');
  assert.equal((await db.query("UPDATE fixture_migration SET details=$1,label=$2 WHERE id='existing'", ['[]','kept'])).rowCount, 1);
  assert.equal((await db.query("UPDATE fixture_migration SET label='absent' WHERE id='unknown'")).rowCount, 0);
  assert.deepEqual(database.rows('SELECT id,label FROM fixture_migration'), [{id:'existing',label:'kept'}]);
  const types = await db.query("SELECT jsonb_typeof('[]') AS array_type, jsonb_typeof('null') AS null_type, jsonb_typeof('{}') AS object_type");
  assert.deepEqual(types.rows[0], {array_type:'array',null_type:'null',object_type:'object'});
  await assert.rejects(db.query('ALTER TABLE fixture_migration ALTER COLUMN label SET NOT NULL;'), /cannot apply missing PostgreSQL column constraint/);
});

test('refusal preserves a standard Problem Details reason', async () => {
  assert.equal((await refusal(Response.json({title:'Too Many Requests',detail:'Free quota is exhausted'}, {status:429}))).message, 'Free quota is exhausted');
  assert.equal((await refusal(Response.json({error:'Primary refusal',detail:'Other detail'}, {status:400}))).message, 'Primary refusal');
  assert.match((await refusal(new Response(null,{status:503}))).message, /HTTP 503/);
});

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
  // The handler body is indented, so its own closing `});` is the first one at column 0.
  const end = source.indexOf('\n});\n', start);
  assert.ok(start >= 0 && end > start);
  const routeText = stripTypeScriptTypes(source.slice(start, end + '\n});'.length));
  const payer = 'synthetic-payer-a';
  type ResponseFixture = { status(code: number): ResponseFixture; json(result: Record<string, unknown>): void };
  let handle!: (req: { auth: { uid: string }; body: { intentId: string; prompt: string } }, res: ResponseFixture) => Promise<unknown>;
  const rows = new Map<string, Record<string, unknown>>();
  const intents = new Map<string, Record<string, unknown>>();
  let invocations = 0;
  let outcome: 'error' | 'unavailable' | 'unconfirmed' | 'not-dispatched' | 'success' = 'error';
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
    if (sql.includes('DELETE FROM glorifier_glr_service_redemptions')) {
      if (existing.status === 'PROCESSING' && existing.payer_uid === params[1]) rows.delete(id);
      return { rows: [] };
    }
    if (sql.includes("SET status='PROCESSING'") && existing.status === 'FAILED') {
      existing.status = 'PROCESSING';
      return { rows: [{ intent_id: id }] };
    }
    if (sql.includes("SET status='FAILED'")) existing.status = 'FAILED';
    else if (sql.includes("SET status='SUCCEEDED'")) {
      Object.assign(existing, { status: 'SUCCEEDED', response_text: params[1], provider: params[2], model: params[3] });
    } else assert.fail('Unexpected fixture query');
    return { rows: [] };
  } };
  runInNewContext(routeText, {
    app: { post(_path: string, _auth: unknown, handler: typeof handle) { handle = handler; } },
    requireAuthentication: Symbol('authenticated fixture'),
    GLR_AI_SUMMARY_SERVICE: service, createHash, servedModelEvidence,
    getGLRPaymentIntent: async (id: string) => intents.get(id),
    getPostgresPool: () => pool,
    runModelExecution: async () => {
      invocations++;
      if (outcome === 'error') throw new Error('synthetic interrupted response');
      if (outcome === 'success') {
        return { executionStatus: 'success', dispatchOutcome: 'completed', text: 'fixture summary', provider: 'fixture', modelUsed: 'fixture', servedModel: 'reported' };
      }
      // 'unavailable' omits dispatchOutcome to prove a missing outcome fails closed.
      return outcome === 'unavailable'
        ? { executionStatus: 'unavailable', text: '' }
        : { executionStatus: 'unavailable', dispatchOutcome: outcome, text: '' };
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

  for (const mode of ['error', 'unavailable', 'unconfirmed'] as const) {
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

  // A registry-confirmed non-dispatch releases the reservation; the same settled
  // payment and prompt then redeem once a provider is ready, with one execution each.
  payment('released');
  outcome = 'not-dispatched';
  const releasedBaseline = invocations;
  const notDispatched = await request('released');
  assert.equal(notDispatched.status, 503);
  assert.equal(notDispatched.body.retryable, true);
  assert.equal(notDispatched.body.reconciliationRequired, false);
  assert.equal(rows.has('released'), false);
  assert.equal((await request('released', 'synthetic-payer-b')).status, 403);
  outcome = 'success';
  const redeemed = await request('released');
  assert.equal(redeemed.status, 200);
  assert.equal(redeemed.body.output, 'fixture summary');
  assert.deepEqual(
    [redeemed.body.model, redeemed.body.servedModel, redeemed.body.servedModelVerification],
    ['fixture', 'reported', 'differs'],
    'the payer learns which model the provider reported',
  );
  assert.equal((await request('released')).body.cached, true);
  assert.equal(invocations, releasedBaseline + 2);

  payment('success');
  outcome = 'success';
  const baseline = invocations;
  assert.equal((await request('success')).body.output, 'fixture summary');
  assert.equal((await request('success')).body.cached, true);
  assert.equal(invocations, baseline + 1);
  assert.equal((await request('success', 'synthetic-payer-b')).status, 403);
});

const CUSTOMER = 'customer-uid';
const ORDER = 'FIXTUREORDER00001';

function useEnvironment(t: TestContext, values: Record<string, string | undefined>) {
  const apply = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) apply(name, value);
  t.after(() => { for (const [name, value] of previous) apply(name, value); });
}

/** One pending Pro checkout, with PayPal and the database replaced: no request leaves the process. */
function checkoutFixture(t: TestContext, environment: Record<string, string | undefined> = {}) {
  useEnvironment(t, {
    DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test',
    PAYPAL_CLIENT_ID: 'fixture-client',
    PAYPAL_CLIENT_SECRET: 'fixture-secret',
    PAYPAL_ENV: 'live',
    PAYOUT_OWNER_USER_REFERENCE: undefined,
    GLORIFIER_OWNER_UID: 'owner-uid',
    ...environment,
  });

  const paypal = {
    captured: false, declined: false, unavailableStatus: 0, captureStatus: 'COMPLETED', hosts: new Set<string>(), requestIds: [] as string[],
    orderId: ORDER, units: 1, captures: 1, amount: '9.99' as unknown, plan: 'pro',
  };
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    paypal.hosts.add(url.host);
    if (url.pathname === '/v1/oauth2/token') return Response.json({ access_token: 'fixture-token' });
    const refuse = (issue: string) => Response.json({ name: 'UNPROCESSABLE_ENTITY', details: [{ issue }] }, { status: 422 });
    if (init?.method === 'POST') {
      assert.equal(url.pathname, `/v2/checkout/orders/${ORDER}/capture`);
      const headers = new Headers(init.headers);
      assert.equal(headers.get('Prefer'), 'return=representation');
      const requestId = headers.get('PayPal-Request-Id');
      assert.ok(requestId && requestId.length <= 108);
      paypal.requestIds.push(requestId);
      if (paypal.declined) return refuse('INSTRUMENT_DECLINED');
      // Include stale already-captured details: gateway errors must not trigger an automatic lookup.
      if (paypal.unavailableStatus) return Response.json({ details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }, { status: paypal.unavailableStatus });
      if (paypal.captured) return refuse('ORDER_ALREADY_CAPTURED');
      paypal.captured = true;
    } else assert.equal(url.pathname, `/v2/checkout/orders/${ORDER}`);
    return Response.json({
      id: paypal.orderId,
      status: 'COMPLETED',
      purchase_units: Array.from({ length: paypal.units }, () => ({
        custom_id: paypal.plan,
        payments: { captures: Array.from({ length: paypal.captures }, () => ({
          id: 'CAPTURE-1', status: paypal.captureStatus, amount: { currency_code: 'USD', value: paypal.amount },
          seller_receivable_breakdown: { paypal_fee: { currency_code: 'USD', value: '0.84' } },
        })) },
      })),
    });
  });

  type Saved = { status: string; credits: number; ledger: Array<Record<string, unknown>> };
  const database = {
    saved: { status: 'pending', credits: 0, ledger: [] } as Saved,
    ledgerFails: false, ledgerConflict: false, lockedPlan: 'pro',
  };
  const checkout = { plan_id: 'pro', currency: 'USD', amount_minor: '999' };
  const result = (rows: Array<Record<string, unknown>>) => ({ rows, rowCount: rows.length });
  const connection = () => {
    let draft: Saved | null = null;
    let locked: unknown;
    return {
      release() {},
      async query(sql: string, values: unknown[] = []) {
        if (sql === 'BEGIN') draft = structuredClone(database.saved);
        else if (sql === 'COMMIT') database.saved = draft!;
        else if (sql === 'ROLLBACK') draft = null;
        else if (sql.includes('pg_advisory_xact_lock')) locked = values[0];
        else if (sql.includes('UPDATE subscriptions')) {
          assert.equal(locked, CUSTOMER, 'a second payment of this customer must wait, or both cover the same days');
          if (draft!.status !== 'pending') return result([]);
          draft!.status = 'active';
          return result([{ ...checkout, plan_id: database.lockedPlan }]);
        } else if (sql.includes('INSERT INTO usage_credits')) { draft!.credits = Number(values[2]); return result([{ customer_reference: CUSTOMER }]); }
        else if (sql.includes('INSERT INTO revenue_ledger')) {
          if (database.ledgerFails) throw new Error('connection lost');
          if (database.ledgerConflict) return result([]);
          const { feeMinor } = JSON.parse(String(values[9]));
          draft!.ledger.push({ eventId: values[0], payer: values[3], earner: values[4], amountMinor: values[6], status: values[7], feeMinor });
          return result([{ id: 1 }]);
        } else assert.fail(`Unexpected statement: ${sql}`);
        return result([]);
      },
    };
  };
  t.mock.method(getPostgresPool(), 'connect', async () => connection());
  t.mock.method(getPostgresPool(), 'query', async (sql: string) => {
    if (sql.includes('provider_environment IS DISTINCT FROM')) return result([]);
    assert.ok(sql.includes("status='pending'"), 'ownership and plan are checked before PayPal is called');
    return result(database.saved.status === 'pending' ? [checkout] : []);
  });
  return { paypal, database };
}

const paidPlan = {
  status: 'active',
  credits: 1000,
  ledger: [{ eventId: 'paypal:capture:CAPTURE-1', payer: CUSTOMER, earner: 'owner-uid', amountMinor: 999, status: 'paid', feeMinor: 84 }],
};

test('a captured PayPal payment whose save failed is completed by a retry instead of being lost', async (t) => {
  const { paypal, database } = checkoutFixture(t);
  database.ledgerFails = true;
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), /connection lost/);
  assert.equal(paypal.captured, true, 'the customer has paid');
  assert.deepEqual(database.saved, { status: 'pending', credits: 0, ledger: [] });

  database.ledgerFails = false;
  const retried = await captureCheckout(CUSTOMER, ORDER);
  assert.equal(retried.active, true);
  assert.equal(paypal.requestIds.length, 2);
  assert.equal(paypal.requestIds[0], paypal.requestIds[1], 'both attempts must use one provider operation ID');
  assert.equal(retried.verifiedRevenue, true);
  assert.deepEqual(database.saved, paidPlan);
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), /already processed/);
  assert.deepEqual(database.saved, paidPlan, 'one payment is recorded once');
  assert.deepEqual([...paypal.hosts], ['api-m.paypal.com'], 'PAYPAL_ENV set after import still selects the live API');
});

test('a conflicting capture ledger identity cannot activate subscription or grant credits', async (t) => {
  const { paypal, database } = checkoutFixture(t);
  database.ledgerConflict = true;
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), /Conflicting revenue event/);
  assert.equal(paypal.captured, true);
  assert.deepEqual(database.saved, {status:'pending',credits:0,ledger:[]});
});

test('the completed capture belongs to the exact pending order and one unchanged plan, including on retry', async (t) => {
  const { paypal, database } = checkoutFixture(t);
  const defaults = { ...paypal };
  for (const mismatch of [
    { orderId: 'ANOTHER-ORDER' }, { orderId: '' }, { units: 2 }, { captures: 2 },
    { plan: 'business' }, { amount: ['9.99'] }, { amount: '9.999' }, { amount: '9.98' },
  ]) {
    Object.assign(paypal, defaults, mismatch, { captured: paypal.captured });
    await assert.rejects(captureCheckout(CUSTOMER, ORDER), /capture|amount|order|plan/i);
    assert.deepEqual(database.saved, { status: 'pending', credits: 0, ledger: [] });
  }
  Object.assign(paypal, defaults, { captured: true });
  database.lockedPlan = 'business';
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), /terms changed/);
  assert.deepEqual(database.saved, { status: 'pending', credits: 0, ledger: [] });
  database.lockedPlan = 'pro';
  await captureCheckout(CUSTOMER, ORDER);
  assert.deepEqual(database.saved, paidPlan);
});

test('a declined or unfinished PayPal payment activates nothing, also on retry', async (t) => {
  const { paypal, database } = checkoutFixture(t);
  paypal.declined = true;
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), /PayPal capture failed: 422/);
  paypal.declined = false;
  paypal.captureStatus = 'PENDING';
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), /was not completed/);
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), /was not completed/);
  assert.deepEqual(database.saved, { status: 'pending', credits: 0, ledger: [] });

  paypal.captureStatus = 'COMPLETED';
  await captureCheckout(CUSTOMER, ORDER);
  assert.deepEqual(database.saved, paidPlan);
});

test('a customer can read why a payment was refused, and a failure of this server is no refusal', async (t) => {
  const { paypal, database } = checkoutFixture(t);
  paypal.declined = true;
  for (const attempt of [
    () => createCheckout(CUSTOMER, 'unknown-plan'),
    () => createCheckout(CUSTOMER, 'toString'),
    () => captureCheckout(CUSTOMER, ''),
    () => captureCheckout(CUSTOMER, 'another/order'),
    () => captureCheckout(CUSTOMER, ORDER), // PayPal declines this one.
  ]) await assert.rejects(attempt, PaymentRefusedError);

  paypal.declined = false;
  database.ledgerFails = true;
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), (error) => !(error instanceof PaymentRefusedError));
});

test('PayPal capture 429 and 5xx leave checkout pending and require reconciliation, not refusal or retry', async (t) => {
  const { paypal, database } = checkoutFixture(t);
  for (const status of [429, 500, 502, 503]) {
    paypal.unavailableStatus = status;
    const previous = paypal.requestIds.length;
    await assert.rejects(captureCheckout(CUSTOMER, ORDER), error => error instanceof Error &&
      !(error instanceof PaymentRefusedError) && /outcome requires reconciliation/.test(error.message));
    assert.equal(paypal.requestIds.length, previous + 1, 'one capture request per entry');
    assert.deepEqual(database.saved, { status:'pending', credits:0, ledger:[] });
  }
});

test('a timeout reading a PayPal error body is not proof the buyer was refused', async (t) => {
  const { database } = checkoutFixture(t);
  const answering = globalThis.fetch;
  let captures = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (!new URL(String(input)).pathname.endsWith('/capture')) return answering(input, init);
    captures += 1;
    // An interrupted 422 could have been ORDER_ALREADY_CAPTURED. No receipt was read.
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new DOMException('body timed out', 'TimeoutError')); },
    });
    return new Response(body, { status: 422 });
  });
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), error => error instanceof Error &&
    !(error instanceof PaymentRefusedError) && /outcome requires reconciliation/.test(error.message));
  assert.equal(captures, 1);
  assert.deepEqual(database.saved, { status: 'pending', credits: 0, ledger: [] });
});

/** Every request whose path starts with `silent.from` stays unanswered; its own time limit is all that ends it. */
function silentProviders(t: TestContext) {
  const answering = globalThis.fetch;
  const silent = { from: '/', limits: [] as number[] };
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (limit: number) => { silent.limits.push(limit); return timeout(5); });
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (!new URL(String(input)).pathname.startsWith(silent.from)) return answering(input, init);
    if (!init?.signal) return Promise.reject(new Error('no time limit: ' + input));
    return new Promise<Response>((_, reject) => { init.signal!.addEventListener('abort', () => reject(init.signal!.reason)); });
  });
  const waiting = setInterval(() => undefined, 1_000); // the timer of a time limit does not keep the process alive
  t.after(() => {
    clearInterval(waiting);
    assert.ok(silent.limits.length && silent.limits.every(limit => limit > 0 && limit <= 30_000), String(silent.limits));
  });
  return silent;
}
const gaveUp = { name: 'TimeoutError' };

test('a silent PayPal is given up on, and the checkout stays payable', async (t) => {
  const { database } = checkoutFixture(t, { PAYPAL_WEBHOOK_ID: 'fixture-webhook' });
  const silent = silentProviders(t);
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), gaveUp, 'sign-in');
  silent.from = '/v2/checkout/orders';
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), gaveUp, 'capture');
  await assert.rejects(createPayPalOrder('9.99'), gaveUp, 'order');
  silent.from = '/v1/notifications';
  await assert.rejects(isPayPalMessage({
    'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.paypal.com/v1/notifications/certs/fixture',
    'paypal-transmission-id': 'fixture', 'paypal-transmission-time': '2026-12-25T00:00:00Z', 'paypal-transmission-sig': 'fixture',
  }, '{}'), gaveUp, 'webhook');
  assert.deepEqual(database.saved, { status: 'pending', credits: 0, ledger: [] });
  assert.equal((await captureCheckout(CUSTOMER, ORDER)).active, true, 'the same checkout completes once PayPal answers');
  assert.deepEqual(database.saved, paidPlan);
});

test('silent data providers are given up on', async (t) => {
  useEnvironment(t, { ALPACA_API_KEY: 'fixture', ALPACA_API_SECRET: 'fixture', WINDSOR_API_KEY: 'fixture' });
  postgresFixture(t);
  silentProviders(t);
  await assert.rejects(getAlpacaStockQuote('GLR'), gaveUp);
  await assert.rejects(discoverGithubBounties(), gaveUp);
  await assert.rejects(getWindsorSocialData('linkedin', ['date']), gaveUp);
});

test('a PayPal sandbox payment activates the plan but is never revenue', async (t) => {
  const { paypal, database } = checkoutFixture(t, { PAYPAL_ENV: undefined });
  const result = await captureCheckout(CUSTOMER, ORDER);
  assert.deepEqual([...paypal.hosts], ['api-m.sandbox.paypal.com']);
  assert.equal(result.active, true);
  assert.equal(result.environment, 'sandbox');
  assert.equal(result.verifiedRevenue, false);
  assert.equal(result.revenueEvent, null);
  assert.deepEqual(database.saved, { status: 'active', credits: 1000, ledger: [] });
});

test('production refuses sandbox checkout and capture before PayPal or database operations', async (t) => {
  const { paypal, database } = checkoutFixture(t, { PAYPAL_ENV: 'sandbox', NODE_ENV: 'production' });
  await assert.rejects(createCheckout(CUSTOMER, 'pro'), /explicitly configured live payment environment/);
  await assert.rejects(captureCheckout(CUSTOMER, ORDER), /explicitly configured live payment environment/);
  assert.equal(paypal.hosts.size, 0);
  assert.equal(database.saved.status, 'pending');
});

for (const [name, environment, earner] of [
  ['the payout account', { PAYOUT_OWNER_USER_REFERENCE: 'payout-account' }, 'payout-account'],
  ['the platform when no owner account is configured', { GLORIFIER_OWNER_UID: undefined }, 'glorifier-platform'],
] as const) {
  test(`a plan payment is earned by ${name}, never by the paying customer`, async (t) => {
    const { database } = checkoutFixture(t, environment);
    await captureCheckout(CUSTOMER, ORDER);
    assert.deepEqual(database.saved.ledger.map(({ payer, earner: account }) => ({ payer, account })), [{ payer: CUSTOMER, account: earner }]);
  });
}

test('an abandoned new checkout does not hide the active plan, and an elapsed plan is not active', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.function('NOW', () => '2026-10-13T00:00:00.000Z');
  database.exec(`CREATE TABLE subscriptions (customer_reference TEXT, plan_id TEXT, status TEXT, currency TEXT, provider_environment TEXT,
    amount_minor INTEGER, started_at TEXT, expires_at TEXT, created_at TEXT)`);
  const add = database.prepare("INSERT INTO subscriptions VALUES (?, ?, ?, 'USD', 'sandbox', 999, NULL, ?, ?)");
  useEnvironment(t, { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test', PAYPAL_ENV: 'sandbox', NODE_ENV: 'test' });
  t.mock.method(getPostgresPool(), 'query', async (sql: string, values: string[]) => (
    { rows: database.prepare(sql).all({ $1: values[0], $2: values[1] }) }
  ));

  assert.equal(await getSubscription(CUSTOMER), null);
  add.run(CUSTOMER, 'business', 'active', '2026-09-30T00:00:00.000Z', '2026-08-31T00:00:00.000Z');
  assert.equal((await getSubscription(CUSTOMER)).status, 'expired');
  add.run(CUSTOMER, 'pro', 'active', '2026-11-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z');
  add.run(CUSTOMER, 'business', 'pending', null, '2026-10-12T00:00:00.000Z');
  const current = await getSubscription(CUSTOMER);
  assert.deepEqual([current.plan_id, current.status], ['pro', 'active']);
  add.run('new-customer', 'pro', 'pending', null, '2026-10-12T00:00:00.000Z');
  assert.equal((await getSubscription('new-customer')).status, 'pending');
  add.run(CUSTOMER, 'business', 'active', '2026-12-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
  assert.equal((await getSubscription(CUSTOMER)).plan_id, 'business', 'an older checkout that was paid last holds the latest day');
  database.prepare("INSERT INTO subscriptions VALUES (?, 'pro', 'active', 'USD', NULL, 999, NULL, ?, ?)").run('legacy-customer','2027-01-01T00:00:00.000Z','2026-10-01T00:00:00.000Z');
  const legacy = await getSubscription('legacy-customer');
  assert.deepEqual([legacy.status, legacy.recorded_status, legacy.provider_environment], ['reconciliation_required','active',null]);
  process.env.PAYPAL_ENV = 'live';
  assert.equal((await getSubscription('legacy-customer')).status, 'reconciliation_required');
  assert.equal(await getSubscription(CUSTOMER), null, 'no sandbox record treated as live');
  process.env.PAYPAL_ENV = 'sandbox';
  process.env.NODE_ENV = 'production';
  assert.equal((await getSubscription('legacy-customer')).status, 'reconciliation_required');
  assert.equal(await getSubscription(CUSTOMER), null, 'production sandbox does not display an active plan');
});

test('buying again adds to the days and credits that are left, and an elapsed plan starts anew', async (t) => {
  const database = postgresFixture(t);
  useEnvironment(t, { PAYPAL_CLIENT_ID: 'fixture-client', PAYPAL_CLIENT_SECRET: 'fixture-secret', PAYPAL_ENV: 'sandbox' });
  const orders: unknown[] = [];
  const captureIds = new Set<string>();
  let duplicateOrder = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v1/oauth2/token') return Response.json({ access_token: 'fixture-token' });
    if (pathname === '/v2/checkout/orders') {
      if (!duplicateOrder) orders.push(JSON.parse(String(init?.body)).purchase_units[0].amount);
      return Response.json({ id: `ORDER-${orders.length}`, links: [{ rel: 'approve', href: 'https://www.paypal.com/checkoutnow' }] });
    }
    const order = Number(/^\/v2\/checkout\/orders\/ORDER-(\d+)\/capture$/.exec(pathname)?.[1]);
    const requestId = new Headers(init?.headers).get('PayPal-Request-Id');
    assert.ok(requestId && !captureIds.has(requestId), 'distinct orders need distinct provider operation IDs');
    captureIds.add(requestId);
    const capture = { id: `CAPTURE-${order}`, status: 'COMPLETED', amount: orders[order - 1] };
    return Response.json({ id: `ORDER-${order}`, status: 'COMPLETED', purchase_units: [{ payments: { captures: [capture] } }] });
  });
  await initializeMonetizationTables();
  await initializeBusinessModel();
  const buy = async (planId: string) => captureCheckout(CUSTOMER, (await createCheckout(CUSTOMER, planId)).orderId);
  const plan = async () => {
    const { plan_id: id, status, expires_at: until } = await getSubscription(CUSTOMER);
    const days = (Date.parse(`${until}Z`) - Date.now()) / 86_400_000 - database.daysLater;
    return [id, status, Math.round(days), (await aiRequestsLeft(CUSTOMER)).plan];
  };

  await buy('pro');
  duplicateOrder = true;
  await assert.rejects(createCheckout('another-customer', 'business'), /Conflicting PayPal order/);
  duplicateOrder = false;
  assert.deepEqual(await plan(), ['pro', 'active', 30, 1000]);
  database.exec('UPDATE usage_credits SET used=1');
  database.daysLater = 10;
  await buy('business');
  assert.deepEqual(await plan(), ['business', 'active', 50, 10_999]);
  database.daysLater = 61;
  assert.deepEqual(await plan(), ['business', 'expired', -1, 0]);
  await buy('pro');
  assert.deepEqual(await plan(), ['pro', 'active', 30, 1000]);
});

test('AI dispatch reserves a plan or free credit; ambiguous outcomes never refund', async (t) => {
  const database = postgresFixture(t);
  useEnvironment(t, { GLORIFIER_OWNER_UID: 'owner-uid', PAYPAL_ENV: 'sandbox', GLORIFIER_INTERNAL_SERVICE_TOKEN: 'fixture-token' });
  const warn = t.mock.method(console, 'warn', () => {});
  await initializeMonetizationTables();
  await initializeBusinessModel();
  /** One request through the counter, to a route that answers with `answer`. */
  const ask = async (answer = 200, uid = CUSTOMER, token?: string) => {
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      error: '',
      status(code: number) { response.statusCode = code; return response; },
      json(body: { error: string }) { response.error = body.error; return response; },
    });
    const request = { method: 'POST', auth: uid ? { uid } : undefined, get: () => token };
    const reserved = await reserveAiRequest(
      request as unknown as Parameters<typeof reserveAiRequest>[0],
      response as unknown as Parameters<typeof reserveAiRequest>[1],
    );
    if (reserved) response.statusCode = answer;
    response.emit('close');
    await new Promise((resolve) => setImmediate(resolve));
    return [response.statusCode, response.error];
  };
  database.exec(`
    INSERT INTO subscriptions (provider, provider_order_id, customer_reference, plan_id, status, currency, amount_minor, expires_at, provider_environment)
      VALUES ('paypal','ORDER-1','${CUSTOMER}','pro','active','USD',999,datetime(NOW(), '+30 days'),'sandbox');
    INSERT INTO usage_credits (customer_reference, plan_id, monthly_limit, period_start,provider_environment) VALUES ('${CUSTOMER}','pro',2,date(NOW()),'sandbox');
  `);

  assert.deepEqual(await aiRequestsLeft(CUSTOMER), { plan: 2, free: 100 });
  await ask(503);
  assert.deepEqual(await aiRequestsLeft(CUSTOMER), { plan: 1, free: 100 }, 'failure status does not prove that the provider did not run');
  for (let request = 0; request < 3; request += 1) await ask();
  assert.deepEqual(await aiRequestsLeft(CUSTOMER), { plan: 0, free: 98 });
  for (const unanswered of [202, 400, 429, 503]) await ask(unanswered);
  assert.deepEqual(await aiRequestsLeft(CUSTOMER), { plan: 0, free: 94 });

  for (let request = 0; request < 94; request += 1) assert.deepEqual(await ask(), [200, '']);
  assert.deepEqual(await aiRequestsLeft(CUSTOMER), { plan: 0, free: 0 });
  assert.deepEqual(database.rows("SELECT status, COUNT(*) AS total FROM glorifier_work_units WHERE task_ref='free-ai-request' GROUP BY status"), [{ status: 'reserved', total: 100 }]);
  const [status, reason] = await ask();
  assert.equal(status, 402);
  assert.match(String(reason), /100 per 30 days are free/);

  assert.deepEqual(await ask(200, 'other-customer'), [200, '']);
  assert.deepEqual(await ask(200, ''), [401, 'Authentication required'], 'an absent identity is not an internal service');
  assert.deepEqual(await ask(200, '', 'wrong'), [401, 'Authentication required']);
  assert.deepEqual(await ask(200, '', 'fixture-token'), [200, ''], 'only a verified internal service is exempt');
  await ask(200, 'owner-uid');
  assert.deepEqual(await aiRequestsLeft('owner-uid'), { plan: 0, free: 100 }, 'the owner is not a customer');

  database.daysLater = 31;
  assert.deepEqual(await aiRequestsLeft(CUSTOMER), { plan: 0, free: 100 });
  database.exec('UPDATE usage_credits SET used=0');
  await ask();
  assert.deepEqual(await aiRequestsLeft(CUSTOMER), { plan: 0, free: 99 }, 'credits of an elapsed plan are gone');

  assert.equal(warn.mock.callCount(), 0);
  database.rejects = () => true;
  assert.deepEqual(await ask(), [503, 'AI quota reservation unavailable'], 'a failed quota reservation must not dispatch AI');
  assert.equal(warn.mock.callCount(), 1);
});

test('failed free-credit rollback discards its client and refuses dispatch without replay', async t => {
  useEnvironment(t, { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test', PAYPAL_ENV: 'sandbox' });
  t.mock.method(console, 'warn', () => {});
  const pool = getPostgresPool();
  t.mock.method(pool, 'query', async () => ({ rowCount: 0, rows: [] }));
  const releases: boolean[] = [];
  const statements: string[] = [];
  t.mock.method(pool, 'connect', async () => ({
    async query(sql: string) {
      statements.push(sql);
      if (sql.startsWith('INSERT INTO glorifier_work_units') || sql === 'ROLLBACK') {
        throw new Error('fixture connection failed');
      }
      return { rowCount: 0, rows: [] };
    },
    release(discard?: boolean) { releases.push(Boolean(discard)); },
  }));
  assert.deepEqual(await reserveCustomerAiRequest('offline-customer-fixture'),
    { ok: false, status: 503, error: 'AI quota reservation unavailable' });
  assert.equal(statements.filter(sql => sql.startsWith('INSERT INTO glorifier_work_units')).length, 1);
  assert.equal(statements.at(-1), 'ROLLBACK');
  assert.deepEqual(releases, [true]);
});

test('free-credit BEGIN rejection discards the uncertain client without retry or dispatch', async t => {
  useEnvironment(t, { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test', PAYPAL_ENV: 'sandbox' });
  t.mock.method(console, 'warn', () => {});
  const pool = getPostgresPool();
  t.mock.method(pool, 'query', async () => ({ rowCount: 0, rows: [] }));
  const releases: boolean[] = [];
  const statements: string[] = [];
  t.mock.method(pool, 'connect', async () => ({
    async query(sql: string) {
      statements.push(sql);
      if (sql === 'BEGIN') throw new Error('fixture lost BEGIN acknowledgment');
      return { rowCount: 0, rows: [] };
    },
    release(discard?: boolean) { releases.push(Boolean(discard)); },
  }));
  assert.deepEqual(await reserveCustomerAiRequest('offline-customer-fixture'),
    { ok: false, status: 503, error: 'AI quota reservation unavailable' });
  assert.deepEqual(statements, ['BEGIN'], 'no statements after uncertain BEGIN');
  assert.deepEqual(releases, [true]);
});

test('two payout requests at the same time cannot reserve the same earnings', async (t) => {
  useEnvironment(t, { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test' });
  const requests: Array<{ user: unknown; amountMinor: number }> = [];
  // Like PostgreSQL: the advisory lock is held until its transaction ends, and an
  // insert becomes visible to other connections at COMMIT.
  const locks = new Map<string, Promise<void>>();
  t.mock.method(getPostgresPool(), 'connect', async () => {
    const drafts: typeof requests = [];
    let unlock = () => {};
    return {
      release() {},
      async query(sql: string, values: unknown[] = []) {
        await new Promise((resolve) => setImmediate(resolve));
        if (sql.includes('pg_advisory_xact_lock')) {
          const key = String(values[0]);
          const earlier = locks.get(key);
          locks.set(key, new Promise((resolve) => { unlock = resolve; }));
          await earlier;
        } else if (sql === 'COMMIT') { requests.push(...drafts); unlock(); }
        else if (sql === 'ROLLBACK') unlock();
        else if (sql.includes('FROM revenue_ledger')) return { rows: [{ verified_paid_minor: '1000' }] };
        else if (sql.includes('FROM payout_requests')) {
          const reserved = requests.filter((request) => request.user === values[0]).reduce((total, request) => total + request.amountMinor, 0);
          return { rows: [{ pending_minor: String(reserved) }] };
        } else if (sql.includes('INSERT INTO payout_requests')) drafts.push({ user: values[1], amountMinor: Number(values[2]) });
        else assert.equal(sql, 'BEGIN');
        return { rows: [] };
      },
    };
  });
  const reserve = (userReference: string) => reservePayout({
    userReference, amountMinor: 1000, method: 'fixture', destination: 'fixture', governanceEventId: 'rgev-fixture',
  });

  const outcomes = await Promise.allSettled([reserve('owner-uid'), reserve('owner-uid'), reserve('other-uid')]);
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.match(String((outcomes[1] as PromiseRejectedResult).reason), /Insufficient verified USD earnings\. Available: \$0\.00/);
  assert.deepEqual(requests, [{ user: 'owner-uid', amountMinor: 1000 }, { user: 'other-uid', amountMinor: 1000 }]);
});

test('the reserved ledger-only account cannot create or reserve a payout', async t => {
  postgresFixture(t);
  const query = t.mock.method(getPostgresPool(), 'query', () => { throw new Error('no payout query expected'); });
  const connect = t.mock.method(getPostgresPool(), 'connect', () => { throw new Error('no payout transaction expected'); });
  const input = { userReference: 'glorifier-platform', method: 'fixture', destination: 'fixture' };
  await assert.rejects(createPayoutRequest({ ...input, amountUsd: 1 }), /ownership reconciliation/);
  await assert.rejects(reservePayout({ ...input, amountMinor: 100, governanceEventId: 'fixture' }), /ownership reconciliation/);
  assert.equal(query.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

test('a refund or chargeback that PayPal confirms is booked once, and any other message changes nothing', async (t) => {
  const database = postgresFixture(t);
  useEnvironment(t, {
    PAYPAL_CLIENT_ID: 'fixture-client',
    PAYPAL_CLIENT_SECRET: 'fixture-secret',
    PAYPAL_ENV: 'live',
    PAYPAL_WEBHOOK_ID: 'fixture-webhook',
  });
  const checks: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v1/oauth2/token') return Response.json({ access_token: 'fixture-token' });
    assert.equal(pathname, '/v1/notifications/verify-webhook-signature');
    checks.push(String(init?.body));
    const { transmission_sig: signature, webhook_id: webhook } = JSON.parse(String(init?.body));
    return Response.json({ verification_status: signature === 'genuine' && webhook === 'fixture-webhook' ? 'SUCCESS' : 'FAILURE' });
  });
  await initializeRevenueLedger();
  await initializePayoutRegistry();
  await recordRevenueEvent({
    eventId: 'paypal:capture:CAPTURE-1', provider: 'paypal', providerTransactionId: 'CAPTURE-1', customerReference: CUSTOMER,
    userReference: 'owner-uid', currency: 'USD', amountMinor: 999, status: 'paid',
    metadata: { feeMinor: 84, environment: 'live', verified: true, evidence: 'paypal-completed-capture' },
  });

  const message = (type: string, id: string, value: string, { payment = 'CAPTURE-1', currency = 'USD', fee = '0.00' } = {}) => JSON.stringify({
    event_type: `PAYMENT.CAPTURE.${type}`,
    resource: {
      id,
      amount: { currency_code: currency, value },
      seller_payable_breakdown: { paypal_fee: { currency_code: currency, value: fee } },
      links: [
        { rel: 'self', href: `https://api.paypal.com/v2/payments/refunds/${id}` },
        { rel: 'up', href: `https://api.paypal.com/v2/payments/captures/${payment}` },
      ],
    },
  }, null, 3);
  const receive = (text: string, signature = 'genuine') => recordPayPalReversal({ 'paypal-transmission-sig': signature, 'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.paypal.com/v1/notifications/certs/FIXTURE', 'paypal-transmission-id': 'fixture-transmission', 'paypal-transmission-time': '2026-10-13T07:00:00Z' }, text);
  const balance = async () => (await getAvailablePayoutBalance('owner-uid')).availableUsd;
  const request = (amountMinor: number) => reservePayout({
    userReference: 'owner-uid', amountMinor, method: 'fixture', destination: 'fixture', governanceEventId: 'rgev-fixture',
  });

  const refund = message('REFUNDED', 'REFUND-1', '4.00', { fee: '0.14' });
  await assert.rejects(receive(refund, 'forged'), /did not confirm/);
  assert.equal(await balance(), 9.15, 'PayPal kept 0.84 of the payment');
  assert.deepEqual(await receive(refund), { booked: true });
  assert.ok(checks.every((check) => check.includes(refund)), 'the signature covers the exact text');
  assert.deepEqual(await receive(refund), { booked: false }, 'PayPal may send a message again');
  await assert.rejects(receive(message('REFUNDED', 'REFUND-1', '4.00', { fee: '0.13' })), /Conflicting/);
  assert.equal(await balance(), 5.29, 'PayPal gave back 0.14 of its fee');
  await assert.rejects(request(530), /Available: \$5\.29/);

  assert.deepEqual(await receive(message('REVERSED', 'REFUND-2', '5.00')), { booked: true });
  assert.deepEqual(database.rows('SELECT provider_transaction_id AS id, customer_reference AS payer, user_reference AS earner, amount_minor, status FROM revenue_ledger'), [
    { id: 'CAPTURE-1', payer: CUSTOMER, earner: 'owner-uid', amount_minor: 999, status: 'paid' },
    { id: 'REFUND-1', payer: CUSTOMER, earner: 'owner-uid', amount_minor: 400, status: 'refunded' },
    { id: 'REFUND-2', payer: CUSTOMER, earner: 'owner-uid', amount_minor: 500, status: 'disputed' },
  ]);
  assert.equal(await balance(), 0.29);

  checks.length = 0;
  await assert.rejects(receive(message('REFUNDED', 'REFUND-3', '0.10', { payment: 'CAPTURE-2' })), /No uniquely verified live payment in the ledger/);
  await assert.rejects(receive(message('REFUNDED', 'REFUND-3', '0.10', { currency: 'EUR' })), /No uniquely verified live payment in the ledger/);
  await assert.rejects(receive(message('REFUNDED', 'REFUND-3', '')), /does not name/);
  assert.deepEqual(await receive(message('COMPLETED', 'CAPTURE-1', '9.99')), { booked: false });
  assert.equal(checks.length, 2, 'signature verification precedes the lookup for otherwise well-formed unknown captures');
  checks.length = 0;
  await assert.rejects(recordPayPalReversal({}, refund), /did not confirm/);
  assert.deepEqual(checks, [], 'missing signature headers do not invoke PayPal');
  await assert.rejects(receive(message('REFUNDED', 'EXCESS', '1.00')), /exceeds/);
  await assert.rejects(receive(message('REFUNDED', 'REFUND-1', '3.99')), /Conflicting/);
  await assert.rejects(receive(refund.replaceAll('api.paypal.com', 'api.sandbox.paypal.com')), /sandbox capture/);
  const duplicateParent = JSON.parse(refund);
  duplicateParent.resource.links.push(duplicateParent.resource.links[1]);
  await assert.rejects(receive(JSON.stringify(duplicateParent)), /does not name/);

  // The original 84-cent fee has already returned 14 cents. An additional 71 cents is unproven.
  const excessive = message('REFUNDED', 'HELD-FEE', '0.75', { fee: '0.71' });
  assert.deepEqual(await receive(excessive), { booked: true });
  assert.deepEqual(await receive(excessive), { booked: false });
  await assert.rejects(receive(message('REFUNDED', 'HELD-FEE', '0.75', { fee: '0.70' })), /Conflicting/);
  assert.equal(await balance(), 0, 'the gross debit still applies when the fee credit is held');
  const held = database.rows("SELECT metadata FROM revenue_ledger WHERE provider_transaction_id='HELD-FEE'")[0];
  const metadata = JSON.parse(String(held.metadata));
  assert.equal(metadata.feeMinor, undefined);
  assert.equal(metadata.reportedFeeMinor, 71);
  assert.equal(metadata.feeReconciliationRequired, true);
  const malformed = message('REFUNDED', 'MALFORMED-FEE', '0.10', { fee: '0.009' });
  assert.deepEqual(await receive(malformed), { booked: true });
  const invalid = database.rows("SELECT metadata FROM revenue_ledger WHERE provider_transaction_id='MALFORMED-FEE'")[0];
  assert.equal(JSON.parse(String(invalid.metadata)).invalidFee, true);
  assert.equal(JSON.parse(String(invalid.metadata)).feeMinor, undefined);

  delete process.env.PAYPAL_WEBHOOK_ID;
  await assert.rejects(receive(message('REFUNDED', 'REFUND-3', '0.10')), /PAYPAL_WEBHOOK_ID is not configured/);
  process.env.PAYPAL_WEBHOOK_ID = 'fixture-webhook';
  process.env.PAYPAL_ENV = 'sandbox';
  await assert.rejects(receive(message('REFUNDED', 'REFUND-3', '0.10'), 'forged'), /did not confirm/);
  assert.deepEqual(await receive(message('REFUNDED', 'REFUND-3', '0.10')), { booked: false }, 'test money never enters the ledger');
  assert.equal(await balance(), 0);
});

/**
 * One account with money in three currencies. The money tables are in-memory SQLite, so these
 * tests run the application's own SQL; every other table is empty.
 */
async function ledgerFixture(t: TestContext) {
  useEnvironment(t, { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test' });
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.function('jsonb_typeof', value => value == null ? null : typeof JSON.parse(String(value)));
  database.exec(`
    CREATE TABLE revenue_ledger (id INTEGER PRIMARY KEY, event_id TEXT, provider TEXT, provider_transaction_id TEXT,
      customer_reference TEXT, user_reference TEXT, currency TEXT, amount_minor INTEGER, status TEXT,
      occurred_at TEXT, received_at TEXT, metadata TEXT);
    INSERT INTO revenue_ledger VALUES
      (1,'paypal:capture:CAPTURE-1','paypal','CAPTURE-1','payer-uid','owner-uid','USD',5000,'paid','2026-10-01','2026-10-01','{"orderId":"ORDER-1","feeMinor":200,"environment":"live","verified":true,"evidence":"paypal-completed-capture"}'),
      (2,'paypal:refund:REFUND-1','paypal','REFUND-1','payer-uid','owner-uid','USD',1000,'refunded','2026-10-02','2026-10-02','{"captureId":"CAPTURE-1","environment":"live","verified":true,"evidence":"paypal-confirmed-webhook","feeMinor":50}'),
      (3,'fixture:eur','fixture','EUR-1','payer-uid','owner-uid','EUR',700,'paid','2026-10-03','2026-10-03','{"verified":true,"environment":"live"}'),
      (4,'fixture:jpy','fixture','JPY-1','payer-uid','owner-uid','JPY',100000,'paid','2026-10-04','2026-10-04','{"verified":true,"environment":"live"}'),
      (5,'legacy-unbound-bounty','github-bounty-settlement','unbound-ref','payer-uid','owner-uid','USD',900000,'paid','2026-10-05','2026-10-05','{"feeMinor":0}');
    CREATE TABLE payout_requests (user_reference TEXT, currency TEXT, amount_minor INTEGER, status TEXT);
    INSERT INTO payout_requests VALUES ('owner-uid','USD',500,'pending'), ('owner-uid','EUR',300,'pending');
    CREATE TABLE glorifier_revenue_governance_events (id TEXT, machine TEXT, action_type TEXT, objective TEXT,
      governance_cycle_id TEXT, status TEXT, evidence_status TEXT, evidence_refs TEXT, amount REAL, currency TEXT,
      human_approval_required INTEGER, execution_enabled INTEGER, actor TEXT, created_at TEXT);
    INSERT INTO glorifier_revenue_governance_events VALUES ('rgev-1','other','propose','Request disbursement through bank',
      'cycle-1','approval-required','recorded','["private-reference"]',1234.56,'USD',1,0,'actor-uid','2026-10-05');
  `);
  const query = async (sql: string, values: unknown[] = []) => {
    const table = /\bFROM (?:public\.)?(\w+)/.exec(sql)?.[1] ?? '';
    if (!['revenue_ledger', 'payout_requests', 'glorifier_revenue_governance_events'].includes(table)) {
      return { rows: /\b(?:COUNT|SUM)\(/.test(sql) && !sql.includes('GROUP BY') ? [{}] : [] };
    }
    const parameters = Object.fromEntries(values.map((value, index) => [`$${index + 1}`, value as string]));
    return { rows: database.prepare(sql.replace(/::\w+/g, '').replaceAll('public.', '')).all(parameters) };
  };
  t.mock.method(getPostgresPool(), 'query', query);
  t.mock.method(getPostgresPool(), 'connect', async () => ({
    release() {},
    query: async (sql: string) => ({
      rows: sql.includes('INSERT INTO glorifier_valuation_runs') ? [{ id: 'gvr-fixture', created_at: now }] : [],
    }),
  }));
  return { query, database };
}

test('historical or mismatched PayPal credits cannot increase any revenue or payout view', async (t) => {
  const { query, database } = await ledgerFixture(t);
  const valid = { feeMinor: 0, environment: 'live', verified: true, evidence: 'paypal-completed-capture' };
  const unqualified = [
    { feeMinor: 0 }, { ...valid, environment: 'sandbox' }, { ...valid, verified: 'true' },
    { ...valid, evidence: 'unverified' }, { ...valid, verified: false }, valid, valid, valid,
  ];
  for (const [index, metadata] of unqualified.entries()) {
    const capture = 'OLD-' + index;
    database.prepare(`INSERT INTO revenue_ledger VALUES
      (?,?,'paypal',?,'payer-uid',?,'USD',100000,'paid','2026-10-01','2026-10-01',?)`).run(
      index + 10, 'paypal:capture:' + capture, index === 5 ? 'WRONG' : capture,
        index === 6 ? null : index === 7 ? '  ' : 'owner-uid', JSON.stringify(metadata));
  }
  const usd = (await getRevenueSummary()).find(row => row.currency === 'USD');
  assert.equal(usd?.paidMinor, 5000);
  assert.equal(usd?.knownNetLowerBoundMinor, 3850);
  assert.equal((await listEconomicOperatingSnapshot()).counts.verifiedPayments, 3);
  assert.equal((await listRevenueEvents()).length, 3);
  assert.equal((await getAvailablePayoutBalance('owner-uid')).availableMinor, 3350);
  assert.equal((await readAppState('owner-uid')).stats.totalEarnedUsd, 33.5);
  const worker = await readWorkerAppState(
    { connectionString: 'postgresql://worker:fixture@127.0.0.1:1/test' }, 'owner-uid',
    () => ({ async connect() {}, async end() {}, query }),
  );
  assert.equal(worker.stats.totalEarnedUsd, 33.5);
});

test('negative historical refund and dispute values can only reduce earnings', async (t) => {
  const { database, query } = await ledgerFixture(t);
  database.exec(`INSERT INTO revenue_ledger VALUES
    (10,'bad-refund','paypal','bad-1','payer','owner-uid','USD',-500,'refunded','2026-10-01','2026-10-01','{}'),
    (11,'bad-dispute','paypal','bad-2','payer','owner-uid','USD',-300,'disputed','2026-10-01','2026-10-01','{}')`);
  assert.equal((await getRevenueSummary()).find(row => row.currency === 'USD')?.knownNetLowerBoundMinor, 3050);
  assert.equal((await getAvailablePayoutBalance('owner-uid')).availableMinor, 2550);
  assert.equal((await readAppState('owner-uid')).stats.totalEarnedUsd, 25.5);
  const worker = await readWorkerAppState(
    { connectionString: 'postgresql://worker:fixture@127.0.0.1:1/test' }, 'owner-uid',
    () => ({ async connect() {}, async end() {}, query }),
  );
  assert.equal(worker.stats.totalEarnedUsd, 25.5);
});

test('malformed historical fees withhold the credit without breaking other balances', async (t) => {
  const { database } = await ledgerFixture(t);
  for (const [index, feeMinor] of ['0', -25, 1001, 1.1, null, {}, true].entries()) {
    const capture = 'FEE-' + index;
    database.prepare(`INSERT INTO revenue_ledger VALUES
      (?,?,'paypal',?,'payer-uid','owner-uid','USD',1000,'paid','2026-10-01','2026-10-01',?)`).run(
      index + 20, 'paypal:capture:' + capture, capture, JSON.stringify({
        feeMinor, environment: 'live', verified: true, evidence: 'paypal-completed-capture',
      }));
  }
  const usd = (await getRevenueSummary()).find(row => row.currency === 'USD');
  assert.equal(usd?.netMinor, null);
  assert.equal(usd?.unknownPaidFeesMinor, 7000);
  assert.equal(usd?.knownNetLowerBoundMinor, 3850);
  assert.equal((await getAvailablePayoutBalance('owner-uid')).availableMinor, 3350);
});

const gumroadSale = (id: string, more: Record<string, unknown> = {}) => ({
  id, email: 'buyer@example.invalid', full_name: 'A Buyer', purchase_email: 'buyer@example.invalid', price: 1900, gumroad_fee: 295,
  currency_symbol: '$', created_at: '2026-10-05T10:00:00Z', refunded: false, partially_refunded: false, chargedback: false, ...more,
});
/** Gumroad's sales list, one page per entry. */
function gumroadPages(t: TestContext, pages: Record<string, unknown>[][]) {
  const requests: Array<{ url: URL; init?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (target: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(target));
    requests.push({ url, init });
    const page = Number(url.searchParams.get('page_key') ?? 0);
    return Response.json({ success: true, sales: pages[page], ...(page + 1 < pages.length ? { next_page_key: String(page + 1) } : {}) });
  });
  return requests;
}

test('Gumroad sales reach the ledger once, without the buyer, and only money that stayed counts', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token' });
  const database = postgresFixture(t);
  const sales = [gumroadSale('kept'), gumroadSale('free', { price: 0, gumroad_fee: 0 }), gumroadSale('own-test', { test: true })];
  const later = [gumroadSale('refunded', { refunded: true }), gumroadSale('part', { partially_refunded: true }), gumroadSale('disputed', { chargedback: true }), gumroadSale('last-month', { created_at: '2026-09-30T23:00:00Z' })];
  const requests = gumroadPages(t, [sales, later]);

  assert.deepEqual(await importGumroadSales(), { status: 'imported', sales: 7, recorded: 8 });
  assert.deepEqual(await importGumroadSales(), { status: 'imported', sales: 7, recorded: 0 });
  assert.equal(requests[0].url.origin + requests[0].url.pathname, 'https://api.gumroad.com/v2/sales');
  assert.equal(new Headers(requests[0].init?.headers).get('authorization'), 'Bearer fixture-token');
  assert.equal(requests[0].url.href.includes('fixture-token'), false);
  const after = String(requests[0].url.searchParams.get('after'));
  const days = (Date.now() - Date.parse(after)) / 86_400_000;
  assert.ok(days >= 180 && days < 181, 'each read repeats 180 days, for late refunds');
  assert.deepEqual(requests.map(({ url }) => [url.searchParams.get('after'), url.searchParams.get('page_key')]), [[after, null], [after, '1'], [after, null], [after, '1']]);

  const rows = database.rows('SELECT * FROM revenue_ledger');
  assert.doesNotMatch(JSON.stringify(rows), /buyer/i);
  assert.ok(rows.every(row => row.user_reference === GUMROAD_BALANCE));
  // Two sales were kept: 2 x $19 less $2.95. Three went back in full, and Gumroad kept its fee on each.
  const usd = (await getRevenueSummary()).find(row => row.currency === 'USD');
  assert.deepEqual([usd?.paidMinor, usd?.netMinor], [5 * 1900, 2 * 1900 - 5 * 295]);
  assert.equal((await getAvailablePayoutBalance('owner-uid')).availableMinor, 0);
  await assert.rejects(createPayoutRequest({ userReference: GUMROAD_BALANCE, amountUsd: 1, method: 'paypal', destination: 'x' }), /Gumroad pays this money out itself/);
});

test('a refund that becomes a dispute is subtracted once', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token' });
  postgresFixture(t);
  const sale = gumroadSale('sale', { refunded: true });
  gumroadPages(t, [[sale]]);
  await importGumroadSales();
  Object.assign(sale, { chargedback: true });
  assert.deepEqual(await importGumroadSales(), { status: 'imported', sales: 1, recorded: 0 });
  assert.equal((await getRevenueSummary())[0].netMinor, -295);
});

test('a sale with a later date does not count toward this month before it happens', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token', GLORIFIER_MONTHLY_COST_USD: '16.05' });
  postgresFixture(t);
  gumroadPages(t, [[gumroadSale('next-month', { created_at: '2026-11-02T10:00:00Z' }), gumroadSale('later-this-month', { created_at: '2026-10-20T10:00:00Z' })]]);
  await importGumroadSales();
  const status = async (day: string) => { const { netSalesUsd, salesCoverCost } = await getFundingStatus(new Date(day)); return [netSalesUsd, salesCoverCost]; };
  assert.deepEqual(await status('2026-10-13T07:00:00Z'), [0, false]);
  assert.deepEqual(await status('2026-10-31T23:59:59Z'), [16.05, true]);
  assert.deepEqual(await status('2026-11-01T00:00:00Z'), [0, false]);
  assert.deepEqual(await status('2026-11-30T00:00:00Z'), [16.05, true]);
});

test('a refund comes off the month of the sale, however late it is read', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token', GLORIFIER_MONTHLY_COST_USD: undefined });
  postgresFixture(t);
  const september = { created_at: '2026-09-05T10:00:00Z' };
  const sale = gumroadSale('refunded-later', september);
  gumroadPages(t, [[sale, gumroadSale('refunded-before-the-first-read', { ...september, refunded: true }), gumroadSale('october')]]);
  await importGumroadSales();
  assert.equal((await getRevenueSummary())[0].netMinor, 2 * 1605 - 295);
  Object.assign(sale, { chargedback: true });
  await importGumroadSales();
  assert.equal((await getRevenueSummary())[0].netMinor, 1605 - 2 * 295);
  assert.equal((await getFundingStatus(now)).netSalesUsd, 16.05, 'October keeps what its own sale earned');
});

test('a won dispute gives the sale back, and a refund after it takes the sale off again', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token' });
  postgresFixture(t);
  const sale = gumroadSale('sale', { chargedback: true, disputed: true });
  const wonBefore = gumroadSale('won-before-the-first-read', { disputed: true, dispute_won: true });
  gumroadPages(t, [[sale, wonBefore]]);
  const readTwice = async () => {
    const { recorded } = await importGumroadSales() as { recorded: number };
    assert.deepEqual(await importGumroadSales(), { status: 'imported', sales: 2, recorded: 0 });
    return [recorded, (await getRevenueSummary())[0].netMinor];
  };
  assert.deepEqual(await readTwice(), [3, 1605 - 295]);
  Object.assign(sale, { chargedback: false, dispute_won: true });
  assert.deepEqual(await readTwice(), [1, 2 * 1605]);
  Object.assign(sale, { refunded: true });
  assert.deepEqual(await readTwice(), [1, 1605 - 295]);
});

test('the share of an affiliate is not income, and a refund brings it back', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token' });
  postgresFixture(t);
  const sale = gumroadSale('shared', { affiliate: { email: 'affiliate@example.invalid', amount: '$4.82' } });
  const page = [sale];
  gumroadPages(t, [page]);
  await importGumroadSales();
  assert.equal((await getRevenueSummary())[0].netMinor, 1900 - 295 - 482);
  Object.assign(sale, { refunded: true });
  await importGumroadSales();
  assert.equal((await getRevenueSummary())[0].netMinor, -295);
  page.push(gumroadSale('whole-dollars', { affiliate: { amount: '$5' } }), gumroadSale('odd', { affiliate: { amount: '5 EUR' } }));
  await assert.rejects(importGumroadSales(), /^Error: A Gumroad sale is not counted, because its fee or affiliate share cannot be read$/);
  assert.equal((await getRevenueSummary())[0].netMinor, -295 + 1900 - 295 - 500);
});

test('one unusable Gumroad sale is reported and does not hide the others', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token' });
  postgresFixture(t);
  const late = gumroadSale('late-fee', { gumroad_fee: undefined });
  gumroadPages(t, [[gumroadSale('euro', { currency_symbol: '€' }), gumroadSale(''), gumroadSale('good'), late]]);
  await assert.rejects(importGumroadSales(), /not in US dollars.*without a usable ID.*fee or affiliate share cannot be read/s);
  assert.equal((await getRevenueSummary())[0].netMinor, 1605);
  late.gumroad_fee = 295;
  await assert.rejects(importGumroadSales(), /manual entry; Gumroad returned a sale without a usable ID, price or time$/);
  assert.equal((await getRevenueSummary())[0].netMinor, 2 * 1605, 'a sale is recorded once its fee is known');
});

test('Gumroad refunds and dispute reversals bind to immutable sale amounts and dates', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token' });
  const database = postgresFixture(t);
  const original = { price: 1900, created_at: '2026-09-05T10:00:00Z' };
  const sale = gumroadSale('sale-immutable', original);
  gumroadPages(t, [[sale]]);
  await importGumroadSales();
  assert.equal((await getRevenueSummary())[0].netMinor, 1605);

  // A changed date or amount cannot make the refund smaller or shift its month.
  Object.assign(sale, { price: 100, gumroad_fee: 0, created_at: '2026-10-05T10:00:00Z', chargedback: true });
  let importFailure: unknown;
  try { await importGumroadSales(); } catch (error) { importFailure = error; }
  assert.equal((await getRevenueSummary())[0].netMinor, -295);
  assert.match(String(importFailure), /sale amount or date changed/);
  const debit = database.rows("SELECT amount_minor, occurred_at FROM revenue_ledger WHERE status='disputed'")[0];
  assert.equal(debit.amount_minor, original.price);
  assert.equal(debit.occurred_at, original.created_at);
  await assert.rejects(importGumroadSales(), /sale amount or date changed/);
  assert.equal(database.rows('SELECT * FROM revenue_ledger').length, 2);

  // Conflicting provider data cannot restore income until evidence matches again.
  Object.assign(sale, { chargedback: false, dispute_won: true, price: 9900 });
  await assert.rejects(importGumroadSales(), /sale amount or date changed/);
  assert.equal((await getRevenueSummary())[0].netMinor, -295);
  Object.assign(sale, original);
  await importGumroadSales();
  assert.equal((await getRevenueSummary())[0].netMinor, 1605);
  assert.equal(database.rows('SELECT * FROM revenue_ledger').length, 3);
});

test('a zero-price refund of a previously credited Gumroad sale cannot evade the debit', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token' });
  const database = postgresFixture(t);
  const sale = gumroadSale('zero-price-refund');
  gumroadPages(t, [[sale]]);
  await importGumroadSales();
  Object.assign(sale, { refunded: true, price: 0, gumroad_fee: 0 });
  await assert.rejects(importGumroadSales(), /sale amount or date changed/);
  assert.equal((await getRevenueSummary())[0].netMinor, -295);
  await assert.rejects(importGumroadSales(), /sale amount or date changed/);
  assert.equal(database.rows('SELECT * FROM revenue_ledger').length, 2);
});

test('a refund comes off even when the fee can no longer be read, and a sale from tomorrow is refused', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token' });
  postgresFixture(t);
  const sale = gumroadSale('sale');
  const page = [sale];
  gumroadPages(t, [page]);
  await importGumroadSales();
  Object.assign(sale, { refunded: true, gumroad_fee: null, affiliate: { amount: null } });
  assert.deepEqual(await importGumroadSales(), { status: 'imported', sales: 1, recorded: 1 });
  assert.equal((await getRevenueSummary())[0].netMinor, -295);
  page.push(gumroadSale('future', { created_at: new Date(Date.now() + 2 * 86_400_000).toISOString() }));
  await assert.rejects(importGumroadSales(), /without a usable ID, price or time/);
  assert.equal((await getRevenueSummary())[0].netMinor, -295);
});

test('later reads with other or unreadable costs never change what a sale earned', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token' });
  postgresFixture(t);
  const sale = gumroadSale('shared', { affiliate: { amount: '$5' } });
  gumroadPages(t, [[sale]]);
  const net = async (change: Record<string, unknown>) => {
    Object.assign(sale, change);
    await importGumroadSales();
    return (await getRevenueSummary())[0].netMinor;
  };
  assert.equal(await net({}), 1900 - 295 - 500);
  for (const odd of [{ gumroad_fee: null }, { gumroad_fee: 0, affiliate: null }]) {
    assert.equal(await net({ ...odd, chargedback: true, dispute_won: false }), -295);
    assert.equal(await net({ ...odd, chargedback: false, dispute_won: true }), 1900 - 295 - 500);
    assert.equal(await net({ gumroad_fee: 295, affiliate: { amount: '$5' } }), 1900 - 295 - 500);
  }
});

test('Gumroad is read only with a token, and a failed answer records nothing', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: undefined });
  const database = postgresFixture(t);
  await initializeRevenueLedger();
  const fetched = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 401 }));
  assert.deepEqual(await importGumroadSales(), { status: 'not-enabled' });
  assert.equal(fetched.mock.callCount(), 0);
  process.env.GUMROAD_ACCESS_TOKEN = 'fixture-token';
  await assert.rejects(importGumroadSales(), /Gumroad answered HTTP 401/);
  assert.deepEqual(database.rows('SELECT * FROM revenue_ledger'), []);
});

test('sales are compared with the entered cost, and never show that the money was received', async t => {
  useEnvironment(t, { GUMROAD_ACCESS_TOKEN: 'fixture-token', GLORIFIER_MONTHLY_COST_USD: undefined });
  postgresFixture(t);
  gumroadPages(t, [[gumroadSale('october'), gumroadSale('september', { created_at: '2026-09-30T23:59:59Z' })]]);
  await importGumroadSales();
  const october = { month: '2026-10', netSalesUsd: 16.05, receivedUsd: null, fundsItself: null };
  assert.deepEqual(await getFundingStatus(now), { ...october, costUsd: null, salesCoverCost: null });
  for (const [cost, expected] of [['16.05', true], ['16.06', false], ['0', true]] as const) {
    process.env.GLORIFIER_MONTHLY_COST_USD = cost;
    assert.deepEqual(await getFundingStatus(now), { ...october, costUsd: Number(cost), salesCoverCost: expected });
  }
  for (const wrong of ['-1', 'twenty', ' ']) {
    process.env.GLORIFIER_MONTHLY_COST_USD = wrong;
    assert.equal((await getFundingStatus(now)).salesCoverCost, null);
  }

  // A payment without a known fee is not counted, so it can turn a "no" into "unknown" but never into a "yes".
  await recordRevenueEvent({
    eventId: 'other:1', provider: 'other', providerTransactionId: '1', userReference: 'platform', currency: 'USD',
    amountMinor: 500, status: 'paid', occurredAt: '2026-10-05T00:00:00Z', metadata: { environment: 'live', verified: true },
  });
  for (const [cost, expected] of [['16.05', true], ['16.06', null]] as const) {
    process.env.GLORIFIER_MONTHLY_COST_USD = cost;
    assert.deepEqual(await getFundingStatus(now), { ...october, costUsd: Number(cost), salesCoverCost: expected });
  }
});

test('a quota reservation is never counted as completed work', async (t) => {
  const database = postgresFixture(t);
  await initializeBusinessModel();
  database.exec(`INSERT INTO glorifier_work_units (id, tenant_id, kind, units, task_ref) VALUES
    ('reserved','example','other',1,'free-ai-request'),
    ('completed','example','other',4,NULL),
    ('completed-2','another','other',3,'job-2')`);
  const platform = await getWorkUnitSummary();
  const tenant = await getWorkUnitSummary('example');
  assert.deepEqual([platform.executions, platform.units, tenant.executions, tenant.units], [2, 7, 1, 4]);
});

test('every verified revenue figure is the net USD of the revenue ledger', async (t) => {
  await ledgerFixture(t);
  assert.deepEqual((await getRevenueSummary()).map((row) => [row.currency, row.netMinor]), [['EUR', null], ['JPY', null], ['USD', 3850]]);
  assert.equal((await buildRevenueControlPlaneSnapshot()).economicTruth.verifiedRevenue, 38.5);
  const economy = await listEconomicOperatingSnapshot();
  assert.deepEqual([economy.verifiedRevenue.usd, economy.verifiedRevenue.amount, economy.verifiedRevenue.currency], [38.5, 38.5, 'USD']);
  assert.equal(economy.counts.verifiedPayments, 3, 'the count covers the payments in the same ledger');
  assert.equal((await calculateGlorifierValuation()).observedInputs.verifiedRevenue, 38.5);
});

test('a balance in USD leaves other currencies and PayPal fees out, in the server, the Worker and payouts alike', async (t) => {
  const { query } = await ledgerFixture(t);
  assert.equal((await getAvailablePayoutBalance('owner-uid')).availableUsd, 33.5);
  assert.equal((await readAppState('owner-uid')).stats.totalEarnedUsd, 33.5);
  const worker = await readWorkerAppState(
    { connectionString: 'postgresql://worker:fixture@127.0.0.1:1/test' },
    'owner-uid',
    () => ({ async connect() {}, async end() {}, query }),
  );
  assert.equal(worker.stats.totalEarnedUsd, 33.5);
});

test('the public payment and governance lists name no payer, transaction, requester or payout amount', async (t) => {
  await ledgerFixture(t);
  const payments = await listRevenueEvents();
  const events = await listRevenueGovernanceEvents();
  assert.deepEqual(payments.map((payment) => [payment.id, payment.provider, payment.currency, payment.amount_minor, payment.status]), [
    [4, 'fixture', 'JPY', 100000, 'paid'], [3, 'fixture', 'EUR', 700, 'paid'], [1, 'paypal', 'USD', 5000, 'paid'],
  ]);
  assert.deepEqual(events.map((event) => [event.id, event.actionType, event.status, event.humanApprovalRequired]), [
    ['rgev-1', 'propose', 'approval-required', true],
  ]);
  const published = JSON.stringify({ payments, events });
  for (const withheld of ['payer-uid', 'owner-uid', 'CAPTURE-1', 'ORDER-1', 'actor-uid', 'disbursement', 'cycle-1', 'private-reference', '1234.56']) {
    assert.ok(!published.includes(withheld), `an anonymous reader must not see ${withheld}`);
  }
});

test('the public opportunity list withholds references whose public visibility is not verified', async (t) => {
  const database = postgresFixture(t);
  const source = 'https://github.com/example/project/issues/1';
  await createMonetizationOpportunity({
    title: 'Audit', scientistId: 'data-scientist', buyerReference: 'buyer-uid', evidenceRefs: [source, 'contract-1', 'https://user:synthetic-password@internal.example/receipt?token=synthetic-token'],
  });
  database.exec("UPDATE monetization_opportunities SET revenue_event_ref='paypal:capture:1', settlement_ref='settlement-1'");
  const [listed] = await listMonetizationSprintOpportunities();
  assert.deepEqual([listed.title, listed.stage, listed.evidenceRefs], ['Audit', 'observed', []]);
  assert.deepEqual([listed.buyerReference, listed.revenueEventRef, listed.settlementRef], [null, null, null]);
});

test('the sprint totals count every opportunity, not only the listed ones, and the pipeline only open ones', async (t) => {
  const database = postgresFixture(t);
  for (const title of ['Audit', 'Dataset', 'Report']) {
    await createMonetizationOpportunity({ title, scientistId: 'data-scientist', estimatedAmountUsd: 100 });
  }
  database.exec("UPDATE monetization_opportunities SET stage='blocked', status='rejected' WHERE title='Report'");
  const sprint = await getMonetizationSprintSnapshot(1);
  assert.equal(sprint.opportunities.length, 1);
  assert.equal((await getMonetizationSprintSnapshot(Number.NaN)).opportunities.length, 3);
  assert.equal((await getMonetizationSprintSnapshot(1.9)).opportunities.length, 1);
  assert.deepEqual([sprint.counts, sprint.estimatedPipelineUsd], [{ observed: 2, blocked: 1 }, 200]);
});

/** An empty database, with every specialist review answered offline and counted. */
async function reviewedDatabase(t: TestContext) {
  const inheritedDatabaseUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try { await initializeAgentRuntimePersistence(); } finally {
    if (inheritedDatabaseUrl !== undefined) process.env.DATABASE_URL = inheritedDatabaseUrl;
  }
  const database = postgresFixture(t);
  const council = t.mock.method(aiOrchestrator, 'generateWithAttribution', async () => ({
    response: { provider: 'fixture', model: 'fixture', text: 'Reviewed.' }, providerId: 'fixture', modelId: 'fixture',
  }));
  return { database, reviews: () => council.mock.callCount() };
}

test('invoice evidence cannot become a verified payment without an authoritative receipt binding', async (t) => {
  const { database, reviews } = await reviewedDatabase(t);
  const { invoice } = await createCommercialInvoice({ amount: 100 });
  const pay = (payment: Partial<Parameters<typeof recordPaymentEvidence>[0]> = {}) => recordPaymentEvidence({
    invoiceId: String(invoice.id), amount: 100, externalRef: 'PAYMENT-1', source: 'bank', ...payment,
  });
  const recorded = () => ['glorifier_payment_evidence', 'glorifier_verified_revenue']
    .map((table) => database.rows(`SELECT id FROM ${table}`).length);

  const before = reviews();
  await assert.rejects(pay({ amount: 1 }), /does not match/);
  await assert.rejects(pay({ currency: 'EUR' }), /does not match/);
  await assert.rejects(pay({ currency: ' ' }), /ISO 4217/);
  await assert.rejects(pay({ currency: 'ZZZ' }), /ISO 4217/);
  for (const status of ['paid','cancelled','closed','voided','unknown']) {
    database.exec(`UPDATE glorifier_invoices SET status='${status}'`);
    await assert.rejects(pay(), /Invoice is not open/);
  }
  database.exec("UPDATE glorifier_invoices SET status='draft',currency='USD '");
  await assert.rejects(pay({ invoiceId: 'invoice-unknown' }), /not found/);
  assert.equal(reviews(), before, 'a payment that cannot be recorded asks for no review');

  database.rejects = (sql) => sql.includes('INSERT INTO glorifier_economic_events');
  await assert.rejects(pay(), /connection lost/);
  database.rejects = () => false;
  assert.deepEqual(recorded(), [0, 0]);

  assert.equal((await pay({currency:' usd '})).verified, false);
  assert.equal((await pay({ externalRef: 'PAYMENT-2' })).verified, false);
  assert.deepEqual(recorded(), [2, 0]);
  assert.deepEqual(database.rows('SELECT status, evidence_status FROM glorifier_invoices'), [{ status: 'draft', evidence_status: 'not_verified' }]);
});

test('a matching ledger amount cannot verify unrelated marketplace claims', async (t) => {
  const database = postgresFixture(t);
  await initializeRevenueLedger();
  const buyer = await registerMarketplaceParty({ partyType: 'buyer', name: 'Buyer' });
  const seller = await registerMarketplaceParty({ partyType: 'seller', name: 'Seller' });
  const offer = async () => String((await createMarketplaceTransaction({
    offerId: 'offer-1', buyerId: String(buyer.id), sellerId: String(seller.id), amount: 50,
  })).id);
  const pay = async (transactionId: string, payment: { amount?: number; currency?: string } = {}) => {
    const claim = { transactionId, source: 'paypal', externalRef: 'CAPTURE-1', qualifiesForVerification: true, ...payment };
    const { transaction } = (await recordMarketplacePaymentEvidence(claim))!;
    return [transaction.status, transaction.evidence_status];
  };
  const [first, second] = [await offer(), await offer()];
  await assert.rejects(pay(first), /cannot accept a payment claim from status offer/);
  database.exec("UPDATE glorifier_marketplace_transactions SET status='invoiced'");
  await assert.rejects(pay(first, { amount: 1 }), /does not match/);
  await assert.rejects(pay(first, { currency: 'EUR' }), /does not match/);
  assert.deepEqual(await pay(first), ['payment_pending', 'evidence-backed']);

  await recordRevenueEvent({
    eventId: 'paypal:capture:CAPTURE-1', provider: 'paypal', providerTransactionId: 'CAPTURE-1',
    userReference: 'owner-uid', currency: 'USD', amountMinor: 5000, status: 'paid',
  });
  assert.deepEqual(await pay(first), ['payment_pending', 'evidence-backed']);
  assert.deepEqual(await pay(second), ['payment_pending', 'evidence-backed']);
  assert.equal(database.rows('SELECT id FROM glorifier_marketplace_payment_evidence').length, 2, 'repeat evidence is idempotent per claim');
});

test('unbound and reversed ledger references cannot verify outcomes', async (t) => {
  postgresFixture(t);
  await initializeRevenueLedger();
  const claim = {
    opportunityRef: 'opportunity-1', observedWhat: {}, opportunityWhat: {}, actionWhat: {},
    evidence: [{ source: 'paypal', externalRef: 'CAPTURE-1', qualifiesForVerification: true }],
  };
  const claimed = await recordVerifiedOutcome(claim);
  assert.equal(claimed.verificationStatus, 'evidence_backed');
  await assert.rejects(verifyOutcome(claimed.id, claim), /revenue ledger/);

  await recordRevenueEvent({
    eventId: 'paypal:capture:CAPTURE-1', provider: 'paypal', providerTransactionId: 'CAPTURE-1',
    userReference: 'owner-uid', currency: 'USD', amountMinor: 999, status: 'paid',
  });
  await assert.rejects(verifyOutcome(claimed.id, claim), /revenue ledger/);
  assert.equal((await recordVerifiedOutcome(claim)).verificationStatus, 'evidence_backed');
  await recordRevenueEvent({ eventId: 'paypal:refund:REFUND-1', provider: 'paypal', providerTransactionId: 'REFUND-1', userReference: 'owner-uid', currency: 'USD', amountMinor: 999, status: 'refunded', metadata: { captureId: 'CAPTURE-1' } });
  await assert.rejects(verifyOutcome(claimed.id, claim), /revenue ledger/);
  assert.equal((await recordVerifiedOutcome({ ...claim, evidence: [] })).verificationStatus, 'not_verified');
});

test('evidence for a claimable asset is kept, but its caller cannot declare it verified', async (t) => {
  const database = postgresFixture(t);
  const { id } = await registerClaimableAsset({ provider: 'fixture', title: 'Voucher', estimatedValue: 100, currency: 'USD' });
  const recorded = await recordClaimableEvidence(id, { source: 'caller', qualifiesForVerification: true });
  assert.equal(recorded.verificationStatus, 'not_verified');
  assert.deepEqual(database.rows('SELECT claimable_asset_id, source FROM claimable_asset_evidence'), [{ claimable_asset_id: id, source: 'caller' }]);
  const [asset] = await listClaimableAssets();
  assert.deepEqual([asset.status, asset.verificationStatus], ['discovered', 'not_verified']);
});

test('bounty settlement claims normalize whitespace, deduplicate, and preserve historical evidence', async t => {
  const database = postgresFixture(t);
  await initializeGithubBountyPipeline();
  await initializeRevenueLedger();
  const db = getPostgresPool();
  const claim = { id: 'bounty-current', userReference: 'earner', paymentReference: 'PAYMENT-1',
    evidenceUrl: 'https://example.test/proof', amount: 5, currency: 'USD', actor: 'fixture' };
  const padded = { ...claim, userReference: ' earner ', paymentReference: '\tPAYMENT-1 ',
    evidenceUrl: ' https://example.test/proof\n' };
  const canonicalEvidence = { type: 'settlement-claim', userReference: claim.userReference,
    paymentReference: claim.paymentReference, evidenceUrl: claim.evidenceUrl, amount: claim.amount,
    currency: claim.currency, actor: claim.actor, verification: 'not-provider-bound' };
  const historicalEvidence = [{ ...canonicalEvidence, userReference: padded.userReference,
    paymentReference: padded.paymentReference, evidenceUrl: padded.evidenceUrl }];
  const insert = (id: string, evidence: unknown[]) => db.query(
    'INSERT INTO github_bounty_opportunities(id,source_url,repository,issue_number,title,stage,evidence) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',
    [id, 'https://example.test/issue/' + id, 'fixture/project', 1, 'fixture', 'ACCEPTED', JSON.stringify(evidence)]);
  await insert(claim.id, []);
  await insert('bounty-historical', historicalEvidence);
  const historicalBefore = database.rows("SELECT stage,evidence FROM github_bounty_opportunities WHERE id='bounty-historical'");
  const results = [];
  results.push(await recordVerifiedBountyPayout(padded));
  results.push(await recordVerifiedBountyPayout(claim));
  // A historical whitespace claim must be recognized without issuing a write.
  database.rejects = sql => /^UPDATE github_bounty_opportunities SET evidence=/.test(sql);
  results.push(await recordVerifiedBountyPayout({ ...claim, id: 'bounty-historical' }));
  for (const result of results) {
    assert.deepEqual([result.userReference, result.paymentReference, result.evidenceUrl],
      [claim.userReference, claim.paymentReference, claim.evidenceUrl]);
    assert.equal(result.economicTruth, 'NOT_VERIFIED');
    assert.equal(result.ledgerInserted, false);
  }
  const current = database.rows("SELECT stage,evidence FROM github_bounty_opportunities WHERE id='bounty-current'");
  assert.equal(current[0].stage, 'ACCEPTED');
  assert.deepEqual(JSON.parse(String(current[0].evidence)), [canonicalEvidence]);
  assert.deepEqual(database.rows("SELECT stage,evidence FROM github_bounty_opportunities WHERE id='bounty-historical'"), historicalBefore);
  assert.deepEqual(database.rows('SELECT event_id FROM revenue_ledger'), []);
});

/** The growth settings of a server where only the owner is configured, and ledger entries for that account. */
async function growthFixture(t: TestContext, settings: Record<string, string> = {}) {
  useEnvironment(t, {
    PAYOUT_OWNER_USER_REFERENCE: undefined,
    GLORIFIER_OWNER_UID: 'owner-uid',
    GLORIFIER_AUTO_REINVEST_ENABLED: undefined,
    GLORIFIER_AUTO_REINVEST_RATE_PCT: undefined,
    GLORIFIER_AUTO_PAYOUT_ENABLED: undefined,
    GLORIFIER_AUTO_PAYOUT_MIN_USD: undefined,
    GLORIFIER_AUTO_PAYOUT_METHOD: undefined,
    GLORIFIER_AUTO_PAYOUT_DESTINATION: undefined,
    ...settings,
  });
  await initializeRevenueLedger();
  await initializePayoutRegistry();
  let entries = 0;
  return (amountMinor: number, status: 'paid' | 'refunded' = 'paid') => {
    entries += 1;
    return recordRevenueEvent({
      eventId: `fixture:${entries}`, provider: 'fixture', providerTransactionId: `ENTRY-${entries}`,
      userReference: 'owner-uid', currency: 'USD', amountMinor, status, metadata: { feeMinor: 0, environment: 'live', verified: true },
    });
  };
}

test('a fifth of each new earning is set aside once, and nothing from money that is gone', async (t) => {
  const database = postgresFixture(t);
  const book = await growthFixture(t);
  const setAside = async () => {
    await runAutonomousGrowthCycle();
    return (await getAutonomousGrowthStatus('owner-uid')).setAsideUsd;
  };

  assert.equal(await setAside(), 0);
  await book(10_000);
  assert.equal(await setAside(), 20);
  database.daysLater = 1;
  assert.equal(await setAside(), 20, 'the same earnings are not counted again');

  await book(5_000, 'refunded');
  assert.equal(await setAside(), 20);
  await book(5_000);
  assert.equal(await setAside(), 20, 'this payment only makes up for the refund');
  await book(5_000);
  assert.equal(await setAside(), 30);

  await book(10_000);
  assert.deepEqual(database.rows('SELECT id FROM payout_requests'), [], 'only the owner asks for a payout by default');
  await reservePayout({
    userReference: 'owner-uid', amountMinor: 20_000, method: 'fixture', destination: 'fixture', governanceEventId: 'rgev-fixture',
  });
  assert.equal(await setAside(), 34, 'of the $50 that are left, $30 are set aside already');
});

test('obsolete automatic payout variables never enable an automatic request', async t => {
  const { database, reviews } = await reviewedDatabase(t);
  const book = await growthFixture(t, {
    GLORIFIER_AUTO_PAYOUT_ENABLED: 'true', GLORIFIER_AUTO_PAYOUT_METHOD: 'bank',
    GLORIFIER_AUTO_PAYOUT_DESTINATION: 'fixture', GLORIFIER_AUTO_PAYOUT_MIN_USD: '1',
  });
  await book(10_000);
  const before = reviews();
  // Also model a stale JavaScript caller still supplying the old option.
  await Reflect.apply(runAutonomousGrowthCycle, undefined, [{ allowPayoutRequest: true }]);
  const snapshot = await getAutonomousGrowthStatus('owner-uid');
  assert.equal(snapshot.policy.autoPayoutRequest, false);
  assert.equal(snapshot.setAsideUsd, 20);
  assert.deepEqual(database.rows('SELECT id FROM payout_requests'), []);
  assert.equal(reviews(), before);
});

test('historical payout attempts remain unchanged and are not automatically repeated', async t => {
  const { database, reviews } = await reviewedDatabase(t);
  const book = await growthFixture(t, { GLORIFIER_AUTO_PAYOUT_ENABLED: 'true',
    GLORIFIER_AUTO_PAYOUT_METHOD: 'bank', GLORIFIER_AUTO_PAYOUT_DESTINATION: 'fixture' });
  await book(10_000);
  // A manual proposal fixture reserves verified earnings; growth must not touch it
  // or relabel any historical autonomous attempts as settled.
  await reservePayout({ userReference: 'owner-uid', amountMinor: 1000, method:'fixture',
    destination:'fixture', governanceEventId:'fixture' });
  await runAutonomousGrowthCycle();
  database.exec("INSERT INTO glorifier_growth_actions(id,action_type,status,user_reference,amount_minor,currency,external_reference) VALUES('old-request','payout_request','requested','owner-uid',1000,'USD',NULL),('old-created','payout_request','created','owner-uid',1000,'USD','fixture-reference'),('old-hold','payout_request','reconciliation_required','owner-uid',1000,'USD',NULL)");
  const before = database.rows("SELECT id,status,external_reference FROM glorifier_growth_actions WHERE action_type='payout_request' ORDER BY id");
  const reviewCount = reviews();
  database.daysLater=4;
  await book(10_000);
  await runAutonomousGrowthCycle();
  assert.deepEqual(database.rows("SELECT id,status,external_reference FROM glorifier_growth_actions WHERE action_type='payout_request' ORDER BY id"), before);
  assert.equal(database.rows('SELECT id FROM payout_requests').length,1);
  const held = (await getAutonomousGrowthStatus('owner-uid')).actions.filter(a => a.actionType === 'payout_request');
  assert.equal(held.length,3);
  assert.ok(held.every(a => a.status === 'reconciliation_required'));
  assert.deepEqual(held.map(a => a.recordedStatus).sort(), ['created','reconciliation_required','requested']);
  assert.equal(reviews(), reviewCount);
});

test('unknown fees cannot raise the reinvestment watermark or consume known balance as new earnings', async (t) => {
  postgresFixture(t);
  const book = await growthFixture(t);
  await book(10000);
  await runAutonomousGrowthCycle();
  assert.equal((await getAutonomousGrowthStatus('owner-uid')).setAsideUsd, 20);
  await recordRevenueEvent({eventId:'fixture-unknown-fee-growth',provider:'fixture',providerTransactionId:'unknown-fee',
    userReference:'owner-uid',currency:'USD',amountMinor:10000,status:'paid',metadata:{environment:'live',verified:true}});
  await runAutonomousGrowthCycle();
  assert.equal((await getAutonomousGrowthStatus('owner-uid')).setAsideUsd,20);
  await book(1000);
  await runAutonomousGrowthCycle();
  assert.equal((await getAutonomousGrowthStatus('owner-uid')).setAsideUsd,22);
});


test('disabling reinvestment leaves no growth actions even with obsolete payout settings', async t => {
  const database = postgresFixture(t);
  const book = await growthFixture(t, { GLORIFIER_AUTO_PAYOUT_ENABLED:'true', GLORIFIER_AUTO_REINVEST_ENABLED:'false',
    GLORIFIER_AUTO_PAYOUT_METHOD:'bank', GLORIFIER_AUTO_PAYOUT_DESTINATION:'fixture' });
  await book(10000);
  await runAutonomousGrowthCycle();
  assert.deepEqual(database.rows('SELECT id FROM glorifier_growth_actions'),[]);
  assert.deepEqual(database.rows('SELECT id FROM payout_requests'),[]);
});


test('a routine autonomous payout proposal never grants execution or removes human approval', async (t) => {
  await reviewedDatabase(t);
  const { governRevenueAction } = await import('./revenue-control-plane');
  const result = await governRevenueAction({
    machine: 'other', actionType: 'propose', objective: 'Fixture proposal only',
    capability: 'move.funds', evidenceRefs: ['neon:verified-revenue-ledger', 'neon:verified-available-balance'],
    amount: 10, currency: 'USD', actor: 'ai-ceo-autonomous',
  });
  assert.equal(result.status, 'approval-required');
  assert.equal(result.humanApprovalRequired, true);
  assert.equal(result.executionEnabled, false);
  assert.equal(result.cycle.action.executionEnabled, false);
  assert.equal(result.verifiedRevenue, false);
});
