import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Pool, PoolClient } from 'pg';

/** Observe actual statements on every acquired client, including pool.query() delegations. */
function observeMarketplaceDdl(t: TestContext, pool: Pool): () => number {
  let count = 0;
  const observed = new WeakSet<PoolClient>();
  pool.on('acquire', (client: PoolClient) => {
    if (observed.has(client)) return;
    observed.add(client);
    const originalQuery = client.query;
    t.mock.method(client, 'query', (...args: unknown[]) => {
      const statement = typeof args[0] === 'string' ? args[0] :
        (args[0] as { text?: unknown } | null | undefined)?.text;
      if (typeof statement === 'string' && /\bCREATE\s+(?:TABLE|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:glorifier_marketplace_|idx_marketplace_)/i.test(statement)) count++;
      return Reflect.apply(originalQuery, client, args);
    });
  });
  return () => count;
}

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
    const sharedDdl = observeMarketplaceDdl(t, pool);
    const secondDdl = observeMarketplaceDdl(t, secondPool);
    const warmDdl = observeMarketplaceDdl(t, warmPool);
    // Real simultaneous cold workers; the positive control proves the observer
    // sees the actual initializer's DDL on the checked-out client.
    await Promise.all([initializeMarketplaceTransactions(), initializeMarketplaceTransactions(), initializeMarketplaceTransactions(secondPool)]);
    assert.equal(sharedDdl() + secondDdl(), 1, 'cold initialization must issue exactly one schema batch');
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
      assert.equal(warmDdl(), 0, 'fresh worker against ready schema must not issue DDL');
    } finally {
      try { await held.query('ROLLBACK'); } finally { held.release(); }
    }
    await recordRevenueEvent({ eventId:'paypal:capture:CAPTURE-1', provider:'paypal', providerTransactionId:'CAPTURE-1',
      customerReference:'different-payer', userReference:'earner', currency:'USD', amountMinor:5000, status:'paid', metadata:{...receipt, feeMinor:200} });
    await recordRevenueEvent({ eventId:'paypal:capture:CAPTURE-2', provider:'paypal', providerTransactionId:'CAPTURE-2',
      userReference:'earner', currency:'USD', amountMinor:1000, status:'paid', metadata:receipt });
    // The same proven observer covers warm concurrent operations through the shared pool.
    const hotDdlBaseline = sharedDdl();
    const pay = (transactionId: string) => recordMarketplacePaymentEvidence({ transactionId, source:'paypal', externalRef:'CAPTURE-1', amount:50, currency:'USD' });
    const results = await Promise.all([pay(one.id),pay(one.id),pay(two.id)]);
    assert.ok(results.every(result => result?.transaction.status === 'payment_pending' && !result.economicTruth.verifiedRevenue));
    const evidence = await pool.query('SELECT COUNT(*)::int AS count FROM glorifier_marketplace_payment_evidence');
    assert.equal(evidence.rows[0].count, 2, 'concurrent retry did not duplicate same transaction claim');
    assert.equal(sharedDdl(), hotDdlBaseline, 'warm marketplace requests must not execute schema DDL');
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

    // Real row-lock concurrency: case-preserving trim variants of one claim are
    // recorded exactly once and never book revenue or move the bounty stage.
    const { initializeGithubBountyPipeline, recordVerifiedBountyPayout } = await import('./github-bounty-pipeline');
    await initializeGithubBountyPipeline();
    await pool.query(`INSERT INTO github_bounty_opportunities(id,source_url,repository,issue_number,title,stage)
      VALUES('bounty-fixture','https://example.test/issue/1','fixture/project',1,'fixture','ACCEPTED')`);
    const claim = { id:'bounty-fixture', userReference:'earner', paymentReference:'BOUNTY-1',
      evidenceUrl:'https://example.test/claim', amount:5, currency:'USD', actor:'fixture' };
    const padded = { ...claim, userReference:' earner ', paymentReference:' BOUNTY-1 ', evidenceUrl:' https://example.test/claim ' };
    const ledgerCount = (await pool.query('SELECT COUNT(*)::int AS count FROM revenue_ledger')).rows[0].count;
    const bountyResults = await Promise.all([recordVerifiedBountyPayout(claim), recordVerifiedBountyPayout(padded)]);
    assert.ok(bountyResults.every(result => result.economicTruth === 'NOT_VERIFIED' && !result.ledgerInserted));
    assert.deepEqual(bountyResults.map(result => [result.userReference,result.paymentReference,result.evidenceUrl]),
      [[claim.userReference,claim.paymentReference,claim.evidenceUrl],[claim.userReference,claim.paymentReference,claim.evidenceUrl]]);
    const retained = (await pool.query("SELECT stage,evidence FROM github_bounty_opportunities WHERE id='bounty-fixture'")).rows[0];
    assert.equal(retained.stage,'ACCEPTED');
    assert.equal(retained.evidence.length,1);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM revenue_ledger')).rows[0].count,ledgerCount);

    // Exercise a preexisting legacy claim with whitespace on the real database.
    // The row's xmin and JSONB text must remain unchanged, proving no UPDATE.
    const legacyClaim = { type:'settlement-claim', userReference:padded.userReference,
      paymentReference:padded.paymentReference, evidenceUrl:padded.evidenceUrl, amount:claim.amount,
      currency:claim.currency, actor:claim.actor, verification:'not-provider-bound' };
    await pool.query(`INSERT INTO github_bounty_opportunities(id,source_url,repository,issue_number,title,stage,evidence)
      VALUES('bounty-historical','https://example.test/issue/2','fixture/project',2,'fixture','ACCEPTED',$1::jsonb)`, [JSON.stringify([legacyClaim])]);
    const readHistorical = async () => (await pool.query(
      "SELECT stage,evidence::text AS evidence,xmin::text AS row_version FROM github_bounty_opportunities WHERE id='bounty-historical'")).rows[0];
    const historicalBefore = await readHistorical();
    const historicalResult = await recordVerifiedBountyPayout({ ...claim, id:'bounty-historical' });
    assert.deepEqual([historicalResult.userReference,historicalResult.paymentReference,historicalResult.evidenceUrl],
      [claim.userReference,claim.paymentReference,claim.evidenceUrl]);
    assert.equal(historicalResult.economicTruth,'NOT_VERIFIED');
    assert.equal(historicalResult.ledgerInserted,false);
    assert.deepEqual(await readHistorical(),historicalBefore,'legacy evidence must be recognized without rewriting its row');
    assert.deepEqual(JSON.parse(historicalBefore.evidence),[legacyClaim]);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM revenue_ledger')).rows[0].count,ledgerCount);

    // Stale automatic payout configuration cannot reserve funds in the real database.
    const growthSettings = { GLORIFIER_OWNER_UID:'fixture-growth', PAYOUT_OWNER_USER_REFERENCE:'fixture-growth',
      GLORIFIER_AUTO_PAYOUT_ENABLED:'true', GLORIFIER_AUTO_PAYOUT_METHOD:'bank',
      GLORIFIER_AUTO_PAYOUT_DESTINATION:'fixture', GLORIFIER_AUTO_PAYOUT_MIN_USD:'1',
      GLORIFIER_AUTO_REINVEST_ENABLED:'true', GLORIFIER_AUTO_REINVEST_RATE_PCT:'20' };
    const previousGrowth = Object.fromEntries(Object.keys(growthSettings).map(name=>[name,process.env[name]]));
    Object.assign(process.env,growthSettings);
    try {
      const { runAutonomousGrowthCycle, getAutonomousGrowthStatus } = await import('./autonomous-growth');
      await recordRevenueEvent({eventId:'fixture-growth-earned', provider:'fixture', providerTransactionId:'GROWTH-1',
        userReference:'fixture-growth',currency:'USD',amountMinor:10000,status:'paid',metadata:{...receipt,feeMinor:0}});
      await Reflect.apply(runAutonomousGrowthCycle, undefined, [{ allowPayoutRequest:true }]);
      const growth = await getAutonomousGrowthStatus('fixture-growth');
      assert.equal(growth.policy.autoPayoutRequest,false);
      assert.equal(growth.setAsideUsd,20);
      assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM payout_requests WHERE user_reference='fixture-growth'")).rows[0].count,0);
      assert.deepEqual(growth.actions.map(action=>action.actionType), ['reinvestment_plan']);
    } finally {
      for (const [name,value] of Object.entries(previousGrowth)) {
        if (value===undefined) delete process.env[name]; else process.env[name]=value;
      }
    }

    // A fresh pool must reject schema drift before attempting any DDL. Only this
    // disposable fixture is altered; production must use separately reviewed repair.
    const driftPool = new Pool({ connectionString });
    t.after(async () => { await driftPool.end(); });
    const driftDdl = observeMarketplaceDdl(t, driftPool);
    await pool.query('ALTER TABLE glorifier_marketplace_transactions DROP COLUMN contract_ref');
    await assert.rejects(initializeMarketplaceTransactions(driftPool), /independently reviewed repair: glorifier_marketplace_transactions/);
    assert.equal(driftDdl(), 0, 'unknown column drift is not repaired by blind DDL');
    await pool.query('ALTER TABLE glorifier_marketplace_transactions ADD COLUMN contract_ref TEXT');
    await pool.query('ALTER TABLE glorifier_marketplace_transactions DROP CONSTRAINT glorifier_marketplace_transactions_buyer_id_fkey');
    await assert.rejects(initializeMarketplaceTransactions(driftPool), /independently reviewed repair: glorifier_marketplace_transactions/);
    await pool.query('ALTER TABLE glorifier_marketplace_transactions ADD FOREIGN KEY (buyer_id) REFERENCES glorifier_marketplace_parties(id)');
    await pool.query('DROP INDEX idx_marketplace_transactions_status');
    await assert.rejects(pool.query('CREATE UNIQUE INDEX CONCURRENTLY idx_marketplace_transactions_status ON glorifier_marketplace_transactions((1))'),
      /could not create unique index/);
    const invalid = await pool.query("SELECT indisvalid FROM pg_index WHERE indexrelid='idx_marketplace_transactions_status'::regclass");
    assert.deepEqual(invalid.rows, [{indisvalid:false}]);
    await assert.rejects(initializeMarketplaceTransactions(driftPool), /independently reviewed repair: idx_marketplace_transactions_status/);
    assert.equal(driftDdl(), 0, 'invalid existing indexes require explicit repair rather than automatic drop');
    await pool.query('DROP INDEX idx_marketplace_transactions_status');
    await pool.query('CREATE INDEX idx_marketplace_transactions_status ON glorifier_marketplace_transactions(status, updated_at DESC)');
    await initializeMarketplaceTransactions(driftPool);
    assert.equal(driftDdl(), 0, 'the readiness barrier recovers once drift is independently repaired');

  } finally {
    await pool.end();
  }
});
