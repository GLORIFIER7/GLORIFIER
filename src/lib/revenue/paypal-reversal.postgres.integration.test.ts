import assert from 'node:assert/strict';
import test, { after } from 'node:test';

/** Disposable PostgreSQL + mocked provider only. Never use a live account or production database. */
const connection = process.env.PAYPAL_REVERSAL_TEST_DATABASE_URL;
assert.ok(connection && connection !== process.env.DATABASE_URL);
const url = new URL(connection);
assert.equal(url.protocol, 'postgresql:');
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.pathname, '/glr_paypal_test');
assert.equal(url.search + url.hash, '');
assert.equal(process.env.NODE_ENV, 'test');
process.env.DATABASE_URL = connection;
process.env.PAYPAL_ENV = 'live';
process.env.PAYPAL_CLIENT_ID = 'fixture-client';
process.env.PAYPAL_CLIENT_SECRET = 'fixture-secret';
process.env.PAYPAL_WEBHOOK_ID = 'fixture-webhook';
const { getPostgresPool } = await import('../db/postgres.ts');
const { initializeRevenueLedger, recordRevenueEvent } = await import('./engine.ts');
const { captureCheckout, getSubscription, initializeMonetizationTables, recordPayPalReversal } = await import('./monetization.ts');
const { getAvailablePayoutBalance, reservePayout } = await import('../payouts.ts');
after(() => getPostgresPool().end());

test('signed reversal acceptance is atomic, idempotent and capped by one verified live capture', { timeout: 30000 }, async t => {
  const db = getPostgresPool();
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM pg_tables WHERE schemaname='public'")).rows[0].count),0);
  const verify = t.mock.method(globalThis,'fetch',async (target: string | URL | Request, init?:RequestInit) => {
    const path = new URL(String(target)).pathname;
    if (path === '/v1/oauth2/token') return Response.json({access_token:'fixture-token'});
    assert.equal(path,'/v1/notifications/verify-webhook-signature');
    const body = JSON.parse(String(init?.body));
    return Response.json({verification_status:body.transmission_sig === 'fixture-valid' ? 'SUCCESS' : 'FAILURE'});
  });
  await initializeRevenueLedger();
  await recordRevenueEvent({
    eventId:'paypal:capture:FIXTURE-CAPTURE', provider:'paypal', providerTransactionId:'FIXTURE-CAPTURE',
    userReference:'fixture-earner', customerReference:'fixture-payer', currency:'USD', amountMinor:1000, status:'paid',
    metadata:{environment:'live', verified:true, evidence:'paypal-completed-capture', feeMinor:50},
  });
  const receive = (id:string, cents:number, signature='fixture-valid', capture='FIXTURE-CAPTURE', fee='0.00') => recordPayPalReversal({
    'paypal-auth-algo':'SHA256withRSA','paypal-cert-url':'https://api.paypal.com/v1/notifications/certs/fixture', 'paypal-transmission-id':'fixture-transmission', 'paypal-transmission-time':'2026-12-25T00:00:00Z','paypal-transmission-sig':signature
  },JSON.stringify({event_type:'PAYMENT.CAPTURE.REFUNDED',resource:{id,amount:{currency_code:'USD',value:(cents/100).toFixed(2)},links:[{rel:'up',href:`https://api.paypal.com/v2/payments/captures/${capture}`}],seller_payable_breakdown:{paypal_fee:{currency_code:'USD',value:fee}}}}));
  await assert.rejects(receive('forged',100,'invalid'),/did not confirm/);
  const duplicates=await Promise.all(Array.from({length:5},()=>receive('duplicate',400)));
  assert.equal(duplicates.filter(x=>x.booked).length,1);
  const attempts=await Promise.allSettled([receive('competing-1',400),receive('competing-2',400)]);
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(attempts.filter(x=>x.status==='rejected').length,1);
  await assert.rejects(receive('duplicate',399),/Conflicting/);
  await assert.rejects(receive('unknown',100,'fixture-valid','unknown-capture'),/No uniquely verified live payment/);
  const rows=(await db.query("SELECT count(*)::int AS count, SUM(amount_minor)::int AS total FROM revenue_ledger WHERE status='refunded'")).rows[0];
  assert.deepEqual(rows,{count:2,total:800});
  // Both gross refunds are owed, but together they cannot return more than 50 cents of fees.
  const feeRefund = (id: string, fee: string) => receive(id, 100, 'fixture-valid', 'FIXTURE-CAPTURE', fee);
  const concurrent = await Promise.all([feeRefund('fee-A','0.30'), feeRefund('fee-B','0.30')]);
  assert.deepEqual(concurrent, [{ booked:true }, { booked:true }]);
  assert.deepEqual(await feeRefund('fee-A','0.30'), { booked:false });
  await assert.rejects(feeRefund('fee-A','0.01'), /Conflicting/);
  const totals = await db.query(`SELECT SUM(amount_minor)::int AS gross,
      SUM((metadata->>'feeMinor')::int)::int AS credited,
      COUNT(*) FILTER (WHERE metadata->'feeReconciliationRequired'='true'::jsonb)::int AS held
    FROM revenue_ledger WHERE status='refunded'`);
  assert.deepEqual(totals.rows[0], { gross:1000, credited:30, held:1 });
  assert.ok(verify.mock.callCount() > 0);
});

/** PayPal as its API answers: an order is captured once, and a second capture is refused. */
const mockPayPal = (t: { mock: typeof import('node:test').mock }) => {
  const captured = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (target: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(target)).pathname;
    if (path === '/v1/oauth2/token') return Response.json({ access_token: 'fixture-token' });
    const [, id, capture] = /^\/v2\/checkout\/orders\/([\w-]+)(\/capture)?$/.exec(path) ?? [];
    assert.ok(id, `unexpected PayPal call: ${init?.method} ${path}`);
    if (capture && captured.has(id)) return Response.json({ details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }, { status: 422 });
    captured.add(id);
    return Response.json({ id, status: 'COMPLETED', purchase_units: [{ custom_id: 'pro', payments: { captures: [{
      id: 'CAPTURE-' + id, status: 'COMPLETED', final_capture: true, amount: { currency_code: 'USD', value: '9.99' },
      seller_receivable_breakdown: { paypal_fee: { currency_code: 'USD', value: '0.84' } },
    }] } }] });
  });
  return captured;
};
const checkout = (customer: string, order: string) => getPostgresPool().query(
  `INSERT INTO subscriptions (provider, provider_order_id, customer_reference, plan_id, status, currency, amount_minor, provider_environment)
   VALUES ('paypal',$1,$2,'pro','pending','USD',999,'live')`, [order, customer]);
const booked = async (customer: string) => (await getPostgresPool().query(
  `SELECT (SELECT COUNT(*)::int FROM revenue_ledger WHERE customer_reference=$1 AND status='paid') AS payments,
     (SELECT COUNT(*)::int FROM subscriptions WHERE customer_reference=$1 AND status='active') AS active,
     (SELECT ROUND(EXTRACT(EPOCH FROM MAX(expires_at) - NOW()) / 86400)::int FROM subscriptions WHERE customer_reference=$1) AS days,
     (SELECT monthly_limit - used FROM usage_credits WHERE customer_reference=$1) AS credits`, [customer])).rows[0];

test('one payment is booked once, however often and however simultaneously it is reported', { timeout: 30_000 }, async t => {
  mockPayPal(t);
  await initializeMonetizationTables();
  await checkout('repeat-payer', 'ORDER-REPEATED');
  const reports = await Promise.allSettled(Array.from({ length: 6 }, () => captureCheckout('repeat-payer', 'ORDER-REPEATED')));
  assert.equal(reports.filter(report => report.status === 'fulfilled').length, 1);
  assert.deepEqual(await booked('repeat-payer'), { payments: 1, active: 1, days: 30, credits: 1000 });

  await checkout('double-payer', 'ORDER-FIRST');
  await checkout('double-payer', 'ORDER-SECOND');
  await Promise.all([captureCheckout('double-payer', 'ORDER-FIRST'), captureCheckout('double-payer', 'ORDER-SECOND')]);
  assert.deepEqual(await booked('double-payer'), { payments: 2, active: 2, days: 60, credits: 2000 }, 'two payments add up');
});

test('a payment whose booking is cut off stays payable, and its retry books it once', { timeout: 30_000 }, async t => {
  const captured = mockPayPal(t);
  const db = getPostgresPool();
  db.on('acquire', client => { if (client.listenerCount('error') < 2) client.on('error', () => undefined); });
  await checkout('interrupted-payer', 'ORDER-INTERRUPTED');

  // PayPal has the money; the database connection ends while the booking waits for its turn.
  const holder = await db.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['interrupted-payer']);
  const interrupted = assert.rejects(captureCheckout('interrupted-payer', 'ORDER-INTERRUPTED'), /terminat|connection/i);
  for (let ended = 0, attempt = 0; !ended && attempt < 200; attempt += 1) {
    ended = (await db.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'")).rowCount ?? 0;
    if (!ended) await new Promise(resolve => setTimeout(resolve, 25));
  }
  await interrupted;
  await holder.query('COMMIT');
  holder.release();
  assert.ok(captured.has('ORDER-INTERRUPTED'));
  assert.equal((await getSubscription('interrupted-payer'))?.status, 'pending');
  assert.deepEqual(await booked('interrupted-payer'), { payments: 0, active: 0, days: null, credits: null });

  assert.equal((await captureCheckout('interrupted-payer', 'ORDER-INTERRUPTED')).active, true);
  assert.deepEqual(await booked('interrupted-payer'), { payments: 1, active: 1, days: 30, credits: 1000 });

  // The booking is committed and the connection is lost before the answer arrives.
  await checkout('unheard-payer', 'ORDER-UNHEARD');
  const connect = db.connect.bind(db) as (callback?: unknown) => Promise<import('pg').PoolClient>;
  const unheard = t.mock.method(db, 'connect', async (callback?: unknown) => {
    if (callback) return connect(callback); // the pool's own query()
    const client = await connect();
    const query = client.query.bind(client) as (...input: unknown[]) => Promise<unknown>;
    const release = client.release.bind(client);
    client.query = (async (...input: unknown[]) => {
      const result = await query(...input);
      if (input[0] === 'COMMIT') throw new Error('Connection terminated unexpectedly');
      return result;
    }) as unknown as typeof client.query;
    client.release = () => release(true);
    return client;
  });
  await assert.rejects(captureCheckout('unheard-payer', 'ORDER-UNHEARD'), /terminated unexpectedly/);
  unheard.mock.restore();
  await assert.rejects(captureCheckout('unheard-payer', 'ORDER-UNHEARD'), /already processed/);
  assert.equal((await getSubscription('unheard-payer'))?.status, 'active', 'the customer has what was paid for');
  assert.deepEqual(await booked('unheard-payer'), { payments: 1, active: 1, days: 30, credits: 1000 });
});

test('simultaneous payout requests never reserve more than the verified earnings', { timeout: 30_000 }, async () => {
  await recordRevenueEvent({
    eventId: 'paypal:capture:PAYOUT-FUNDS', provider: 'paypal', providerTransactionId: 'PAYOUT-FUNDS',
    userReference: 'payout-owner', customerReference: 'payout-payer', currency: 'USD', amountMinor: 1050, status: 'paid',
    metadata: { environment: 'live', verified: true, evidence: 'paypal-completed-capture', feeMinor: 50 },
  });
  assert.equal((await getAvailablePayoutBalance('payout-owner')).availableMinor, 1000);
  const requests = await Promise.allSettled(Array.from({ length: 8 }, () => reservePayout({
    userReference: 'payout-owner', amountMinor: 300, method: 'fixture', destination: 'fixture', governanceEventId: 'fixture',
  })));
  assert.equal(requests.filter(request => request.status === 'fulfilled').length, 3);
  assert.ok(requests.every(request => request.status === 'fulfilled' || /Insufficient verified USD earnings/.test(String(request.reason))));
  const balance = await getAvailablePayoutBalance('payout-owner');
  assert.deepEqual([balance.pendingPayoutMinor, balance.availableMinor], [900, 100]);
});
