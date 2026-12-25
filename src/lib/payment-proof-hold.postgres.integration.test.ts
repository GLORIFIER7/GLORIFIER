import assert from 'node:assert/strict';
import { test } from 'node:test';

test('isolated PostgreSQL keeps unbound and reused claims pending and excludes unknown fees from net funds', { timeout: 30_000 }, async t => {
  const connectionString = process.env.PAYMENT_PROOF_TEST_DATABASE_URL;
  assert.ok(connectionString, 'explicit disposable database required');
  assert.notEqual(connectionString, process.env.DATABASE_URL);
  const url = new URL(connectionString);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    url.pathname === '/glorifier_payment_proof_test' && !url.search && !url.hash,
    'only a loopback disposable glorifier_payment_proof_test database is allowed');
  process.env.DATABASE_URL = connectionString;
  process.env.NODE_ENV = 'test';
  const { getPostgresPool } = await import('./db/postgres');
  const pool = getPostgresPool();
  try {
    const empty = await pool.query("SELECT COUNT(*)::int AS count FROM pg_tables WHERE schemaname='public'");
    assert.equal(empty.rows[0].count, 0, 'refuse nonempty public schema');
    const { initializeRevenueLedger, recordRevenueEvent, getRevenueSummary } = await import('./revenue/engine');
    const { getAvailablePayoutBalance } = await import('./payouts');
    const { initializeMarketplaceTransactions, registerMarketplaceParty, createMarketplaceTransaction,
      recordMarketplacePaymentEvidence, getMarketplaceTransaction, listMarketplaceTransactions } = await import('./marketplace-transactions');
    const { recordVerifiedOutcome, verifyOutcome } = await import('./verified-outcomes');
    // Reproduce the original schema.sql exactly, including its missing earner column.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS revenue_ledger (
        id BIGSERIAL PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        provider_transaction_id TEXT,
        customer_reference TEXT,
        currency CHAR(3) NOT NULL,
        amount_minor BIGINT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('paid','refunded','disputed','voided')),
        occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb
      );

      CREATE INDEX IF NOT EXISTS revenue_ledger_occurred_at_idx
        ON revenue_ledger (occurred_at DESC);

      CREATE INDEX IF NOT EXISTS revenue_ledger_provider_tx_idx
        ON revenue_ledger (provider, provider_transaction_id);
    `);
    await pool.query(`INSERT INTO revenue_ledger
      (event_id, provider, provider_transaction_id, customer_reference, currency, amount_minor, status, metadata)
      VALUES ('paypal:capture:HISTORIC','paypal','HISTORIC','payer-only','USD',90000,'paid',
              '{"feeMinor":0,"environment":"live","verified":true,"evidence":"paypal-completed-capture"}')`);
    await initializeRevenueLedger();
    await initializeRevenueLedger();
    const legacy = await pool.query("SELECT user_reference, customer_reference FROM revenue_ledger WHERE event_id='paypal:capture:HISTORIC'");
    assert.deepEqual(legacy.rows, [{user_reference: null, customer_reference: 'payer-only'}]);
    assert.deepEqual(await getRevenueSummary(), [], 'never infer an earner from a payer');
    const receipt = { environment: 'live', verified: true, evidence: 'paypal-completed-capture' };
    await recordRevenueEvent({eventId:'paypal:capture:SANDBOX', provider:'paypal', providerTransactionId:'SANDBOX',
      userReference:'earner', currency:'USD', amountMinor:100000, status:'paid',
      metadata:{...receipt, environment:'sandbox', feeMinor:0} });
    const { Pool } = await import('pg');
    const secondPool = new Pool({ connectionString });
    const warmPool = new Pool({ connectionString });
    const retryPool = new Pool({ connectionString });
    t.after(async () => { await secondPool.end(); await warmPool.end(); await retryPool.end(); });
    // Real simultaneous cold workers; one shared DDL transaction, no duplicate locks.
    await Promise.all([initializeMarketplaceTransactions(), initializeMarketplaceTransactions(), initializeMarketplaceTransactions(secondPool)]);
    const failedConnect = t.mock.method(retryPool, 'connect', async () => { throw new Error('fixture connection unavailable'); });
    await assert.rejects(initializeMarketplaceTransactions(retryPool), /fixture connection unavailable/);
    failedConnect.mock.restore();
    await initializeMarketplaceTransactions(retryPool); // failed readiness never poisons the pool cache
    const buyer = await registerMarketplaceParty({ partyType: 'buyer', name: 'Fixture buyer' });
    const seller = await registerMarketplaceParty({ partyType: 'seller', name: 'Fixture seller' });
    const offer = () => createMarketplaceTransaction({ offerId: 'fixture-offer', buyerId: buyer.id, sellerId: seller.id, amount: 50 });
    const [one, two] = await Promise.all([offer(), offer()]);
    await pool.query("UPDATE glorifier_marketplace_transactions SET status='invoiced' WHERE id=ANY($1::text[])", [[one.id,two.id]]);
    // A new worker must detect an initialized schema while another worker has an
    // active write transaction. Reissuing CREATE INDEX would block on that write.
    const held = await pool.connect();
    try {
      await held.query('BEGIN');
      await held.query('UPDATE glorifier_marketplace_transactions SET updated_at=NOW() WHERE id=$1', [one.id]);
      await initializeMarketplaceTransactions(warmPool);
    } finally {
      try { await held.query('ROLLBACK'); } finally { held.release(); }
    }
    await recordRevenueEvent({ eventId:'paypal:capture:CAPTURE-1', provider:'paypal', providerTransactionId:'CAPTURE-1',
      customerReference:'different-payer', userReference:'earner', currency:'USD', amountMinor:5000, status:'paid', metadata:{...receipt, feeMinor:200} });
    await recordRevenueEvent({ eventId:'paypal:capture:CAPTURE-2', provider:'paypal', providerTransactionId:'CAPTURE-2',
      userReference:'earner', currency:'USD', amountMinor:1000, status:'paid', metadata:receipt });
    // Once schema readiness has been established, the operational readback must
    // never issue DDL. Instrument the real pool without changing the concurrency.
    let hotDdl = 0;
    const originalQuery = pool.query.bind(pool);
    const query = t.mock.method(pool, 'query', (...args: unknown[]) => {
      if (typeof args[0] === 'string' && /CREATE (?:TABLE|INDEX) IF NOT EXISTS glorifier_marketplace|CREATE INDEX IF NOT EXISTS idx_marketplace/.test(args[0])) hotDdl++;
      return Reflect.apply(originalQuery, pool, args);
    });
    const pay = (transactionId: string) => recordMarketplacePaymentEvidence({ transactionId, source:'paypal', externalRef:'CAPTURE-1', amount:50, currency:'USD' });
    const results = await Promise.all([pay(one.id),pay(one.id),pay(two.id)]);
    assert.ok(results.every(result => result?.transaction.status === 'payment_pending' && !result.economicTruth.verifiedRevenue));
    const evidence = await pool.query('SELECT COUNT(*)::int AS count FROM glorifier_marketplace_payment_evidence');
    assert.equal(evidence.rows[0].count, 2, 'concurrent retry did not duplicate same transaction claim');
    assert.equal(hotDdl, 0, 'warm marketplace requests must not execute schema DDL');
    query.mock.restore();
    await pool.query("UPDATE glorifier_marketplace_transactions SET status='invoiced' WHERE id=$1",[one.id]);
    await pay(one.id);
    await pay(one.id);
    const transitions = await pool.query("SELECT COUNT(*)::int AS count FROM glorifier_marketplace_events WHERE transaction_id=$1 AND event_type='payment-evidence-recorded'", [one.id]);
    assert.equal(transitions.rows[0].count, 2, 'partial-write status recovery is audited exactly once');
    await pool.query("UPDATE glorifier_marketplace_transactions SET status='verified' WHERE id=$1",[one.id]);
    const historic = await getMarketplaceTransaction(one.id);
    assert.equal(historic?.transaction.status, 'payment_pending');
    assert.equal(historic?.transaction.recorded_status, 'verified');
    assert.equal(historic?.economicTruth.verifiedRevenue, false);
    assert.deepEqual(await listMarketplaceTransactions('verified'), []);
    assert.deepEqual(await listMarketplaceTransactions('paid'), []);
    assert.deepEqual((await listMarketplaceTransactions('payment_pending')).map(row => row.id).sort(), [one.id,two.id].sort());
    const outcome = await recordVerifiedOutcome({ opportunityRef:'fixture-only', observedWhat:{}, opportunityWhat:{}, actionWhat:{},
      evidence:[{source:'paypal',externalRef:'CAPTURE-1'}] });
    assert.equal(outcome.verificationStatus,'evidence_backed');
    await assert.rejects(verifyOutcome(outcome.id,{ evidence:outcome.evidence }), /transaction-bound revenue ledger receipt/);
    // PostgreSQL JSONB preserves a decimal scale, unlike JSON.stringify(200.00).
    await pool.query(`UPDATE revenue_ledger SET metadata=jsonb_set(metadata,'{feeMinor}','200.00'::jsonb)
      WHERE event_id='paypal:capture:CAPTURE-1'`);
    const summary = (await getRevenueSummary())[0];
    assert.equal(summary.paidMinor,6000);
    assert.equal(summary.netMinor,null);
    assert.equal(summary.knownNetLowerBoundMinor,4800);
    const balance = await getAvailablePayoutBalance('earner');
    assert.equal(balance.unknownPaidFeesMinor,1000);
    assert.equal(balance.availableMinor,4800);
    await recordRevenueEvent({ eventId:'fixture-reversal', provider:'paypal', providerTransactionId:'REFUND-1',
      userReference:'earner', currency:'USD', amountMinor:5000, status:'refunded', metadata:{captureId:'CAPTURE-1'} });
    await assert.rejects(verifyOutcome(outcome.id,{ evidence:outcome.evidence }), /transaction-bound revenue ledger receipt/);
    assert.equal((await getAvailablePayoutBalance('earner')).availableMinor,0);
    // The old DDL allowed a signed bigint minimum. Its absolute value exceeds
    // bigint. Debit aggregation must keep NUMERIC precision and withhold funds.
    await pool.query(`INSERT INTO revenue_ledger
      (event_id, provider, user_reference, currency, amount_minor, status)
      VALUES ('extreme-debit','paypal','earner','USD','-9223372036854775808','disputed')`);
    assert.equal((await getAvailablePayoutBalance('earner')).availableMinor, 0);
    assert.ok((await getRevenueSummary())[0].knownNetLowerBoundMinor < 0);
  } finally {
    await pool.end();
  }
});
