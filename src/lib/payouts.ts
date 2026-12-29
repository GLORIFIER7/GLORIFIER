import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { governRevenueAction } from './revenue-control-plane';
import { initializeRevenueLedger } from './revenue/engine';
import { GUMROAD_BALANCE } from './revenue/gumroad';
import { ACCOUNTED_LEDGER_ENTRY, DEBIT_MINOR, LEDGER_FEES_MINOR, UNKNOWN_PAID_FEES_MINOR } from './revenue/ledger-fees';

export type PayoutRequest = {
  userReference: string;
  amountUsd: number;
  method: string;
  destination: string;
  actor?: string;
};

function safeUser(value: string | undefined) {
  return String(value || 'anonymous').slice(0, 200);
}

/** The unassigned ledger fallback is evidence only, not a payout principal. */
function assertPayoutPrincipal(userReference: string) {
  if (userReference === 'glorifier-platform') {
    throw new Error('Ledger-only funds require ownership reconciliation before payout.');
  }
  if (userReference === GUMROAD_BALANCE) throw new Error('Gumroad pays this money out itself.');
}

export async function initializePayoutRegistry() {
  await applySchema(getPostgresPool(), `
    CREATE TABLE IF NOT EXISTS payout_requests (
      id TEXT PRIMARY KEY,
      user_reference TEXT NOT NULL,
      amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
      currency CHAR(3) NOT NULL DEFAULT 'USD',
      method TEXT NOT NULL,
      destination TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','processing','paid','failed','cancelled')),
      governance_event_id TEXT,
      external_reference TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS payout_requests_user_created_idx
      ON payout_requests(user_reference, created_at DESC);
  `);
}

async function assertAvailable(db: Pool | PoolClient, userReference: string, amountMinor: number) {
  const { availableMinor } = await readPayoutBalance(db, userReference);
  if (amountMinor > availableMinor) {
    throw new Error(`Insufficient verified USD earnings. Available: $${(availableMinor / 100).toFixed(2)}.`);
  }
}

/** Runs `work` in one transaction, one per account at a time, so two of them cannot use the same earnings. */
export async function withEarningsLock<T>(userReference: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPostgresPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`glorifier:payout:${userReference}`]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

/** Records the request only while the verified balance still covers it. No money is transferred. */
export async function reservePayout(input: {
  userReference: string;
  amountMinor: number;
  method: string;
  destination: string;
  governanceEventId: string;
}): Promise<string> {
  assertPayoutPrincipal(input.userReference);
  const id = `payout-${crypto.randomUUID()}`;
  await withEarningsLock(input.userReference, async (client) => {
    await assertAvailable(client, input.userReference, input.amountMinor);
    await client.query(
      `INSERT INTO payout_requests
        (id,user_reference,amount_minor,currency,method,destination,status,governance_event_id)
       VALUES ($1,$2,$3,'USD',$4,$5,'pending',$6)`,
      [id, input.userReference, input.amountMinor, input.method, input.destination, input.governanceEventId]
    );
  });
  return id;
}

export async function createPayoutRequest(input: PayoutRequest) {
  const userReference = safeUser(input.userReference);
  assertPayoutPrincipal(userReference);
  const amountMinor = Math.round(Number(input.amountUsd) * 100);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('Payout amount must be greater than zero.');
  if (!input.method || !input.destination) throw new Error('Payout method and destination are required.');

  await initializePayoutRegistry();
  await assertAvailable(getPostgresPool(), userReference, amountMinor);

  const autonomous = input.actor === 'ai-ceo-autonomous';
  const governance = await governRevenueAction({
    machine: 'other',
    actionType: 'propose',
    objective: `Request disbursement of verified USD earnings through ${input.method}.`,
    capability: 'move.funds',
    evidenceRefs: ['neon:verified-revenue-ledger', 'neon:verified-available-balance'],
    reversible: false,
    amount: amountMinor / 100,
    currency: 'USD',
    actor: input.actor || 'human-owner'
  });

  if (governance.status === 'blocked') throw new Error('Payout request was blocked by governance; no funds were reserved.');

  const id = await reservePayout({
    userReference,
    amountMinor,
    method: input.method,
    destination: input.destination,
    governanceEventId: governance.id,
  });

  return {
    payoutRequestId: id,
    status: 'pending',
    amountUsd: amountMinor / 100,
    currency: 'USD',
    method: input.method,
    governanceEventId: governance.id,
    humanApprovalRequired: true,
    executionEnabled: false,
    autonomousRequest: autonomous,
    verifiedRevenue: true,
    economicTruth: 'REQUESTED — NOT SETTLED',
    note: 'Request recorded and funds reserved. No external transfer was executed; human approval and provider settlement evidence are required.'
  };
}



export type PayoutBalance = {
  userReference: string;
  currency: 'USD';
  verifiedPaidMinor: number;
  refundsMinor: number;
  disputesMinor: number;
  feesMinor: number;
  unknownPaidFeesMinor: number;
  pendingPayoutMinor: number;
  processingPayoutMinor: number;
  paidPayoutMinor: number;
  availableMinor: number;
  availableUsd: number;
  economicTruth: 'VERIFIED AVAILABLE' | 'NO VERIFIED FUNDS AVAILABLE';
};

export async function getAvailablePayoutBalance(userReference?: string): Promise<PayoutBalance> {
  await initializeRevenueLedger();
  await initializePayoutRegistry();
  return readPayoutBalance(getPostgresPool(), safeUser(userReference));
}

export async function readPayoutBalance(db: Pool | PoolClient, userReference: string): Promise<PayoutBalance> {
  const revenue = await db.query(
    `SELECT
      COALESCE(SUM(CASE WHEN status='paid' THEN amount_minor ELSE 0 END),0)::bigint AS verified_paid_minor,
      COALESCE(SUM(CASE WHEN status='refunded' THEN ${DEBIT_MINOR} ELSE 0 END),0) AS refunds_minor,
      COALESCE(SUM(CASE WHEN status='disputed' THEN ${DEBIT_MINOR} ELSE 0 END),0) AS disputes_minor,
      ${LEDGER_FEES_MINOR} AS fees_minor, ${UNKNOWN_PAID_FEES_MINOR} AS unknown_paid_fees_minor
     FROM revenue_ledger
     WHERE user_reference=$1 AND currency='USD' AND ${ACCOUNTED_LEDGER_ENTRY}`,
    [userReference]
  );
  const payouts = await db.query(
    `SELECT
      COALESCE(SUM(CASE WHEN status='pending' THEN amount_minor ELSE 0 END),0)::bigint AS pending_minor,
      COALESCE(SUM(CASE WHEN status='processing' THEN amount_minor ELSE 0 END),0)::bigint AS processing_minor,
      COALESCE(SUM(CASE WHEN status='paid' THEN amount_minor ELSE 0 END),0)::bigint AS paid_payout_minor
     FROM payout_requests
     WHERE user_reference=$1 AND currency='USD'`,
    [userReference]
  );

  const verifiedPaidMinor = Number(revenue.rows[0]?.verified_paid_minor || 0);
  const refundsMinor = Number(revenue.rows[0]?.refunds_minor || 0);
  const disputesMinor = Number(revenue.rows[0]?.disputes_minor || 0);
  const feesMinor = Number(revenue.rows[0]?.fees_minor || 0);
  const pendingPayoutMinor = Number(payouts.rows[0]?.pending_minor || 0);
  const processingPayoutMinor = Number(payouts.rows[0]?.processing_minor || 0);
  const paidPayoutMinor = Number(payouts.rows[0]?.paid_payout_minor || 0);
  const unknownPaidFeesMinor = Number(revenue.rows[0]?.unknown_paid_fees_minor || 0);
  const availableMinor = Math.max(0, verifiedPaidMinor - unknownPaidFeesMinor - refundsMinor - disputesMinor - feesMinor - pendingPayoutMinor - processingPayoutMinor - paidPayoutMinor);

  return {
    userReference,
    currency: 'USD',
    verifiedPaidMinor,
    refundsMinor,
    disputesMinor,
    feesMinor,
    unknownPaidFeesMinor,
    pendingPayoutMinor,
    processingPayoutMinor,
    paidPayoutMinor,
    availableMinor,
    availableUsd: availableMinor / 100,
    economicTruth: availableMinor > 0 ? 'VERIFIED AVAILABLE' : 'NO VERIFIED FUNDS AVAILABLE'
  };
}

export async function listPayoutRequests(userReference?: string) {
  await initializePayoutRegistry();
  const result = await getPostgresPool().query(
    'SELECT id,amount_minor,currency,method,destination,status,governance_event_id,external_reference,created_at,updated_at FROM payout_requests WHERE user_reference=$1 ORDER BY created_at DESC LIMIT 100',
    [safeUser(userReference)]
  );
  return result.rows.map((row: any) => ({
    payoutRequestId: row.id,
    amountUsd: Number(row.amount_minor) / 100,
    currency: row.currency,
    method: row.method,
    destination: row.destination,
    status: row.status,
    governanceEventId: row.governance_event_id,
    externalReference: row.external_reference,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }));
}
