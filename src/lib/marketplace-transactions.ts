import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createMemoizedAsyncInitializer } from './connection-approval';
import { getPostgresPool } from './db/postgres';
import { governRevenueAction } from './revenue-control-plane';

export const GLORIFIER_MARKETPLACE_VERSION = 'GMP-1.0';

export type MarketplaceTransactionStatus =
  | 'offer'
  | 'accepted'
  | 'governance'
  | 'awaiting_human_approval'
  | 'contracted'
  | 'invoiced'
  | 'payment_pending'
  | 'paid'
  | 'verified'
  | 'disputed'
  | 'cancelled';

const marketplaceInitializers = new WeakMap<Pool, () => Promise<void>>();

// Check catalog state before DDL. A second worker starting against an already
// initialized database must not take schema locks beside normal transactions.
async function marketplaceSchemaReady(db: PoolClient): Promise<boolean> {
  const result = await db.query(`
    SELECT COUNT(*)::int AS count FROM pg_class c
     JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname=current_schema()
       AND ((c.relkind='r' AND c.relname IN (
         'glorifier_marketplace_parties','glorifier_marketplace_transactions',
         'glorifier_marketplace_payment_evidence','glorifier_marketplace_events'))
         OR (c.relkind='i' AND c.relname IN (
         'idx_marketplace_parties_type','idx_marketplace_transactions_status',
         'idx_marketplace_payment_evidence_tx')
         AND EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid=c.oid AND i.indisvalid)))
  `);
  return Number(result.rows[0]?.count) === 7;
}

async function createMarketplaceSchema(db: PoolClient): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS glorifier_marketplace_parties (
      id TEXT PRIMARY KEY,
      party_type TEXT NOT NULL CHECK (party_type IN ('buyer','seller')),
      tenant_ref TEXT,
      name TEXT NOT NULL,
      external_ref TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      metadata JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_marketplace_parties_type ON glorifier_marketplace_parties(party_type, created_at DESC);

    CREATE TABLE IF NOT EXISTS glorifier_marketplace_transactions (
      id TEXT PRIMARY KEY,
      offer_id TEXT NOT NULL,
      buyer_id TEXT NOT NULL REFERENCES glorifier_marketplace_parties(id),
      seller_id TEXT NOT NULL REFERENCES glorifier_marketplace_parties(id),
      status TEXT NOT NULL DEFAULT 'offer',
      amount NUMERIC,
      currency TEXT NOT NULL DEFAULT 'USD',
      governance_event_id TEXT,
      governance_cycle_id TEXT,
      contract_ref TEXT,
      invoice_ref TEXT,
      payment_ref TEXT,
      evidence_status TEXT NOT NULL DEFAULT 'not_verified',
      human_approval_required BOOLEAN NOT NULL DEFAULT TRUE,
      execution_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      metadata JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_marketplace_transactions_status ON glorifier_marketplace_transactions(status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS glorifier_marketplace_payment_evidence (
      id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL REFERENCES glorifier_marketplace_transactions(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      external_ref TEXT NOT NULL,
      amount NUMERIC,
      currency TEXT,
      observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      evidence_status TEXT NOT NULL DEFAULT 'not_verified',
      payload_hash TEXT,
      details JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_marketplace_payment_evidence_tx ON glorifier_marketplace_payment_evidence(transaction_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS glorifier_marketplace_events (
      id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL REFERENCES glorifier_marketplace_transactions(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      actor TEXT NOT NULL,
      details JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

/** Each pool shares a retryable startup barrier; cooperating cold starts serialize by
 * transaction-scoped advisory lock. No successful warm operation can re-enter DDL. */
export function initializeMarketplaceTransactions(db: Pool = getPostgresPool()): Promise<void> {
  let initialize = marketplaceInitializers.get(db);
  if (!initialize) {
    initialize = createMemoizedAsyncInitializer(async () => {
      const client = await db.connect();
      let discard = false;
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['glorifier:marketplace-schema:v1']);
        if (!(await marketplaceSchemaReady(client))) {
          await createMarketplaceSchema(client);
          if (!(await marketplaceSchemaReady(client))) throw new Error('Marketplace schema is incomplete');
        }
        await client.query('COMMIT');
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { discard = true; }
        throw error;
      } finally {
        client.release(discard);
      }
    });
    marketplaceInitializers.set(db, initialize);
  }
  return initialize();
}

async function event(transactionId:string,eventType:string,fromStatus:string|null,toStatus:string,actor:string,details:Record<string,unknown>={}) {
  await getPostgresPool().query(
    `INSERT INTO glorifier_marketplace_events(id,transaction_id,event_type,from_status,to_status,actor,details)
     VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [`mpe-${crypto.randomUUID()}`,transactionId,eventType,fromStatus,toStatus,actor,JSON.stringify(details)]
  );
}

export async function registerMarketplaceParty(input:{partyType:'buyer'|'seller';name:string;tenantRef?:string|null;externalRef?:string|null;metadata?:Record<string,unknown>}) {
  await initializeMarketplaceTransactions();
  const id=`party-${crypto.randomUUID()}`;
  const r=await getPostgresPool().query(
    `INSERT INTO glorifier_marketplace_parties(id,party_type,tenant_ref,name,external_ref,metadata)
     VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
    [id,input.partyType,input.tenantRef||null,input.name,input.externalRef||null,JSON.stringify(input.metadata||{})]
  );
  return r.rows[0];
}

export async function listMarketplaceParties(partyType?:'buyer'|'seller') {
  await initializeMarketplaceTransactions();
  const r=await getPostgresPool().query(
    `SELECT * FROM glorifier_marketplace_parties ${partyType?'WHERE party_type=$1':''} ORDER BY created_at DESC`,
    partyType?[partyType]:[]
  );
  return r.rows;
}

export async function createMarketplaceTransaction(input:{offerId:string;buyerId:string;sellerId:string;amount?:number|null;currency?:string;actor?:string}) {
  await initializeMarketplaceTransactions();
  const id=`txn-${crypto.randomUUID()}`;
  const r=await getPostgresPool().query(
    `INSERT INTO glorifier_marketplace_transactions(id,offer_id,buyer_id,seller_id,amount,currency)
     VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
    [id,input.offerId,input.buyerId,input.sellerId,input.amount??null,input.currency||'USD']
  );
  await event(id,'transaction-created',null,'offer',input.actor||'human-owner',{economicTruth:'NOT VERIFIED'});
  return r.rows[0];
}

export async function acceptMarketplaceTransaction(transactionId:string, actor='human-owner') {
  await initializeMarketplaceTransactions();
  const r=await getPostgresPool().query('SELECT * FROM glorifier_marketplace_transactions WHERE id=$1',[transactionId]);
  if(!r.rows[0]) throw new Error('Marketplace transaction not found');
  const current=r.rows[0];
  if(current.status!=='offer') throw new Error(`Transaction cannot be accepted from status ${current.status}`);
  await getPostgresPool().query(`UPDATE glorifier_marketplace_transactions SET status='accepted',updated_at=NOW() WHERE id=$1`,[transactionId]);
  await event(transactionId,'buyer-accepted','offer','accepted',actor,{});
  return getMarketplaceTransaction(transactionId);
}

export async function governMarketplaceTransaction(transactionId:string, actor='human-owner') {
  await initializeMarketplaceTransactions();
  const r=await getPostgresPool().query('SELECT * FROM glorifier_marketplace_transactions WHERE id=$1',[transactionId]);
  if(!r.rows[0]) throw new Error('Marketplace transaction not found');
  const tx=r.rows[0];
  if(!['accepted','governance','awaiting_human_approval'].includes(tx.status)) throw new Error(`Transaction cannot enter governance from status ${tx.status}`);
  const result=await governRevenueAction({
    machine:'marketplace',
    actionType:'contract',
    objective:`Govern marketplace transaction ${transactionId}`,
    evidenceRefs:[],
    amount:tx.amount==null?null:Number(tx.amount),
    currency:tx.currency,
    actor
  });
  const status=result.status==='blocked'?'governance':'awaiting_human_approval';
  await getPostgresPool().query(
    `UPDATE glorifier_marketplace_transactions SET status=$2,governance_event_id=$3,governance_cycle_id=$4,updated_at=NOW() WHERE id=$1`,
    [transactionId,status,result.id||null,result.governanceCycleId||null]
  );
  await event(transactionId,'governance',tx.status,status,actor,{governanceStatus:result.status});
  return { transaction:await getMarketplaceTransaction(transactionId), governance:result };
}

export async function recordMarketplaceContract(transactionId:string,contractRef:string,actor='human-owner') {
  return transitionWithRef(transactionId,'awaiting_human_approval','contracted','contract',contractRef,actor);
}

export async function recordMarketplaceInvoice(transactionId:string,invoiceRef:string,actor='human-owner') {
  return transitionWithRef(transactionId,'contracted','invoiced','invoice',invoiceRef,actor);
}

async function transitionWithRef(transactionId:string,from:string,to:string,eventType:string,ref:string,actor:string) {
  await initializeMarketplaceTransactions();
  const r=await getPostgresPool().query('SELECT * FROM glorifier_marketplace_transactions WHERE id=$1',[transactionId]);
  if(!r.rows[0]) throw new Error('Marketplace transaction not found');
  if(r.rows[0].status!==from) throw new Error(`Transaction must be ${from}`);
  const column=eventType==='contract'?'contract_ref':'invoice_ref';
  await getPostgresPool().query(`UPDATE glorifier_marketplace_transactions SET status=$2,${column}=$3,updated_at=NOW() WHERE id=$1`,[transactionId,to,ref]);
  await event(transactionId,eventType,from,to,actor,{externalRef:ref});
  return getMarketplaceTransaction(transactionId);
}

/**
 * A submitted reference is an evidence claim, not a payment receipt. No authenticated
 * provider currently binds a ledger capture to this marketplace transaction and its
 * buyer and seller. Until that bridge exists, even a matching amount is not proof.
 */
export async function recordMarketplacePaymentEvidence(input:{transactionId:string;source:string;externalRef:string;amount?:number|null;currency?:string|null;payloadHash?:string|null;details?:Record<string,unknown>;actor?:string}) {
  await initializeMarketplaceTransactions();
  if(!input.externalRef.trim() || !input.source.trim()) throw new Error('Payment evidence requires source and externalRef');
  const client = await getPostgresPool().connect();
  try {
    await client.query('BEGIN');
    const txr=await client.query('SELECT * FROM glorifier_marketplace_transactions WHERE id=$1 FOR UPDATE',[input.transactionId]);
    if(!txr.rows[0]) throw new Error('Marketplace transaction not found');
    const tx=txr.rows[0];
    if(!['invoiced','payment_pending'].includes(tx.status)) throw new Error(`Transaction cannot accept a payment claim from status ${tx.status}`);
    const amount=tx.amount==null?null:Number(tx.amount);
    if((amount!==null&&input.amount!=null&&Number(input.amount)!==amount)||(input.currency&&input.currency!==tx.currency)) {
      throw new Error('Payment does not match the amount and currency of the transaction');
    }
    const existing=await client.query(
      'SELECT id FROM glorifier_marketplace_payment_evidence WHERE transaction_id=$1 AND source=$2 AND external_ref=$3',
      [input.transactionId,input.source,input.externalRef]);
    if(!existing.rows[0]) {
      await client.query(
        `INSERT INTO glorifier_marketplace_payment_evidence(id,transaction_id,source,external_ref,amount,currency,evidence_status,payload_hash,details)
         VALUES($1,$2,$3,$4,$5,$6,'evidence-backed',$7,$8)`,
        [`mpev-${crypto.randomUUID()}`,input.transactionId,input.source,input.externalRef,input.amount??null,input.currency||tx.currency,input.payloadHash||null,JSON.stringify(input.details||{})]);
    }
    // A pre-upgrade partial write can have evidence without the status transition.
    // Preserve the audit event on recovery, but do not duplicate an already-pending claim.
    if (!existing.rows[0] || tx.status !== 'payment_pending') {
      await client.query(
        `INSERT INTO glorifier_marketplace_events(id,transaction_id,event_type,from_status,to_status,actor,details)
         VALUES($1,$2,'payment-evidence-recorded',$3,'payment_pending',$4,$5)`,
        [`mpe-${crypto.randomUUID()}`,input.transactionId,tx.status,input.actor||'human-owner',JSON.stringify({externalRef:input.externalRef,source:input.source,verification:'not-bound-to-provider-receipt',existingEvidence: Boolean(existing.rows[0])})]);
    }
    await client.query(
      `UPDATE glorifier_marketplace_transactions SET status='payment_pending',evidence_status='evidence-backed',updated_at=NOW() WHERE id=$1`,[input.transactionId]);
    await client.query('COMMIT');
  } catch(error) {
    try { await client.query('ROLLBACK'); } catch { client.release(true); throw error; }
    client.release();
    throw error;
  }
  client.release();
  return getMarketplaceTransaction(input.transactionId);
}

// Historical rows may contain old unbound verification claims. Preserve the stored
// state for audit, but do not present it as a current paid or verified payment.
function marketplaceEvidenceView(row: Record<string, any>) {
  if (!['paid','verified'].includes(row.status)) return row;
  return { ...row, recorded_status: row.status, status: 'payment_pending', evidence_status: 'evidence-backed' };
}

export async function getMarketplaceTransaction(id:string) {
  await initializeMarketplaceTransactions();
  const tx=await getPostgresPool().query('SELECT * FROM glorifier_marketplace_transactions WHERE id=$1',[id]);
  if(!tx.rows[0]) return null;
  const evidence=await getPostgresPool().query('SELECT * FROM glorifier_marketplace_payment_evidence WHERE transaction_id=$1 ORDER BY created_at DESC',[id]);
  const events=await getPostgresPool().query('SELECT * FROM glorifier_marketplace_events WHERE transaction_id=$1 ORDER BY created_at DESC',[id]);
  return {transaction:marketplaceEvidenceView(tx.rows[0]),paymentEvidence:evidence.rows.map(row=>row.evidence_status==='verified'?{...row,recorded_evidence_status:row.evidence_status,evidence_status:'evidence-backed'}:row),events:events.rows,economicTruth:{verifiedRevenue:false,verificationHold:'Provider receipt is not authoritatively bound to this marketplace transaction',paymentRequiresExternalReference:true,estimatedValueIsNotRevenue:true}};
}

export async function listMarketplaceTransactions(status?:MarketplaceTransactionStatus) {
  await initializeMarketplaceTransactions();
  // Match the public effective status, not the legacy stored claim.
  if (status === 'paid' || status === 'verified') return [];
  const where = status === 'payment_pending' ? "WHERE status IN ('payment_pending','paid','verified')" : status ? 'WHERE status=$1' : '';
  const r=await getPostgresPool().query(`SELECT * FROM glorifier_marketplace_transactions ${where} ORDER BY updated_at DESC`,status && status !== 'payment_pending' ? [status] : []);
  return r.rows.map(marketplaceEvidenceView);
}
