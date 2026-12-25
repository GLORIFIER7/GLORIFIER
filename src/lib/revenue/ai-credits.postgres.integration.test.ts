import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

// Run only with an independently created disposable PostgreSQL database.
const connection = process.env.GLR_CANDIDATE_TEST_DATABASE_URL;
assert.ok(connection && connection !== process.env.DATABASE_URL);
const url = new URL(connection);
assert.equal(url.protocol, 'postgresql:');
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.pathname, '/glr_candidate_test');
assert.equal(url.search + url.hash, '');
assert.equal(process.env.NODE_ENV, 'test');
process.env.DATABASE_URL = url.toString();
process.env.PAYPAL_ENV = 'sandbox';
const { getPostgresPool } = await import('../db/postgres.ts');
const { initializeMonetizationTables, createCheckout } = await import('./monetization.ts');
const { initializeBusinessModel, getWorkUnitSummary } = await import('../business-model.ts');
const { reserveAiRequest, aiRequestsLeft } = await import('./ai-credits.ts');
const pool = getPostgresPool();
const customer = 'fixture-quota-customer';
const request = { method: 'POST', auth: { uid: customer } } as Parameters<typeof reserveAiRequest>[0];
function response() {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    status(code: number) { this.statusCode = code; return this; },
    json(_body: unknown) { return this; },
  });
}

test('real PostgreSQL atomically caps parallel AI reservations; ambiguous responses cannot refund', { timeout: 30000 }, async t => {
  t.after(async () => { await pool.end(); });
  assert.equal(Number((await pool.query("SELECT COUNT(*) FROM pg_tables WHERE schemaname='public'")).rows[0].count),0, 'refuse nonempty public schema');
  // Exact pre-migration schema from the signed baseline, with synthetic legacy state.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id BIGSERIAL PRIMARY KEY,
      provider TEXT NOT NULL,
      provider_order_id TEXT NOT NULL UNIQUE,
      customer_reference TEXT NOT NULL,
      plan_id TEXT NOT NULL CHECK (plan_id IN ('pro','business')),
      status TEXT NOT NULL CHECK (status IN ('pending','active','cancelled','expired','payment_failed')),
      currency CHAR(3) NOT NULL,
      amount_minor BIGINT NOT NULL,
      started_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS subscriptions_customer_idx ON subscriptions(customer_reference);
    CREATE INDEX IF NOT EXISTS subscriptions_status_idx ON subscriptions(status);

    CREATE TABLE IF NOT EXISTS usage_credits (
      customer_reference TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL CHECK (plan_id IN ('pro','business')),
      monthly_limit INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      period_start DATE NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query("INSERT INTO subscriptions(provider,provider_order_id,customer_reference,plan_id,status,currency,amount_minor,expires_at) VALUES('fixture','legacy-order','fixture-legacy','pro','active','USD',999,NOW()+INTERVAL '30 days')");
  await pool.query("INSERT INTO usage_credits(customer_reference,plan_id,monthly_limit,used,period_start) VALUES('fixture-legacy','pro',100,17,CURRENT_DATE)");
  await initializeMonetizationTables();
  await initializeBusinessModel();
  await pool.query("INSERT INTO subscriptions(provider,provider_order_id,customer_reference,plan_id,status,currency,amount_minor,expires_at,provider_environment) VALUES('fixture','fixture-order',$1,'pro','active','USD',999,NOW()+INTERVAL '30 days','sandbox')", [customer]);
  await pool.query("INSERT INTO usage_credits(customer_reference,plan_id,monthly_limit,period_start,provider_environment) VALUES($1,'pro',2,CURRENT_DATE,'sandbox')", [customer]);
  let dispatched = 0;
  const responses = await Promise.all(Array.from({ length: 103 }, async () => {
    const res = response();
    if (await reserveAiRequest(request, res as unknown as Parameters<typeof reserveAiRequest>[1])) {
      dispatched++;
      res.statusCode = 503;
    }
    res.emit('close');
    return res.statusCode;
  }));
  assert.equal(dispatched, 102);
  assert.equal((await getWorkUnitSummary(customer)).executions, 0, 'reservations are not completed work');
  assert.equal(responses.filter(code => code === 402).length, 1);
  assert.deepEqual(await aiRequestsLeft(customer), { plan: 0, free: 0 });
  assert.equal(Number((await pool.query("SELECT COUNT(*) FROM glorifier_work_units WHERE tenant_id=$1 AND task_ref='free-ai-request' AND status='reserved'", [customer])).rows[0].count), 100);
  await pool.query("INSERT INTO subscriptions(provider,provider_order_id,customer_reference,plan_id,status,currency,amount_minor,expires_at,provider_environment) VALUES('fixture','sandbox-order','fixture-sandbox','pro','active','USD',999,NOW()+INTERVAL '30 days','sandbox')");
  await pool.query("INSERT INTO usage_credits(customer_reference,plan_id,monthly_limit,period_start,provider_environment) VALUES('fixture-sandbox','pro',100,CURRENT_DATE,'sandbox')");
  assert.deepEqual((await pool.query("SELECT monthly_limit,used,provider_environment FROM usage_credits WHERE customer_reference='fixture-legacy'")).rows, [{monthly_limit:100,used:17,provider_environment:null}]);
  assert.deepEqual((await pool.query("SELECT status,provider_environment FROM subscriptions WHERE customer_reference='fixture-legacy'")).rows, [{status:'active',provider_environment:null}]);
  await assert.rejects(createCheckout('fixture-legacy','pro'), /environment reconciliation/);
  assert.deepEqual(await aiRequestsLeft('fixture-legacy'), { plan:0, free:100 }, 'unclassified historical credits never authorize inference');
  assert.equal((await aiRequestsLeft('fixture-sandbox')).plan,100);
  process.env.NODE_ENV='production';
  try { assert.equal((await aiRequestsLeft('fixture-sandbox')).plan,0, 'sandbox entitlements cannot authorize production plan requests'); }
  finally { process.env.NODE_ENV='test'; }
  const query = t.mock.method(pool, 'query', async () => { throw new Error('offline fixture outage'); });
  const unavailable = response();
  assert.equal(await reserveAiRequest(request, unavailable as unknown as Parameters<typeof reserveAiRequest>[1]), false);
  assert.equal(unavailable.statusCode, 503);
  assert.equal(query.mock.callCount(), 1);
});
