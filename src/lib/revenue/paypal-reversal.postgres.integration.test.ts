import assert from 'node:assert/strict';
import test from 'node:test';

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
const { recordPayPalReversal } = await import('./monetization.ts');

test('signed reversal acceptance is atomic, idempotent and capped by one verified live capture', { timeout: 30000 }, async t => {
  const db = getPostgresPool();
  t.after(() => db.end());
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
