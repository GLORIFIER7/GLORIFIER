import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createMemoizedAsyncInitializer } from '../connection-approval';
import { getPostgresPool } from '../db/postgres';
import { applySchema } from '../db/schema-setup';
import { ACCOUNTED_LEDGER_ENTRY, DEBIT_MINOR, LEDGER_FEES_MINOR, UNKNOWN_PAID_FEES_MINOR } from './ledger-fees';

export type RevenueEvent = {
  eventId: string;
  provider: string;
  providerTransactionId?: string;
  customerReference?: string;
  userReference: string;
  currency: string;
  amountMinor: number;
  status: 'paid' | 'refunded' | 'disputed' | 'voided';
  occurredAt?: string;
  metadata?: Record<string, unknown>;
};

// Existing installations may have the original schema.sql without an earner.
// Never backfill ownership from customer_reference. Run DDL once per process,
// retrying on failure, so balance reads do not continually take schema locks.
export const initializeRevenueLedger = createMemoizedAsyncInitializer(async () => {
  await applySchema(getPostgresPool(), `
    CREATE TABLE IF NOT EXISTS revenue_ledger (
      id BIGSERIAL PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      provider_transaction_id TEXT,
      customer_reference TEXT,
      user_reference TEXT NOT NULL,
      currency CHAR(3) NOT NULL,
      amount_minor BIGINT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('paid','refunded','disputed','voided')),
      occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb
    );
    ALTER TABLE revenue_ledger ADD COLUMN IF NOT EXISTS user_reference TEXT;
    CREATE INDEX IF NOT EXISTS revenue_ledger_occurred_at_idx ON revenue_ledger (occurred_at DESC);
    CREATE INDEX IF NOT EXISTS revenue_ledger_provider_tx_idx ON revenue_ledger (provider, provider_transaction_id);
  `);
});

export async function recordRevenueEvent(event: RevenueEvent, db: Pool | PoolClient = getPostgresPool()): Promise<{ inserted: boolean; id?: number }> {
  if (!event.eventId || !event.provider || typeof event.userReference !== 'string' || !event.userReference.trim() || !event.currency || !Number.isSafeInteger(event.amountMinor)) {
    throw new Error('Invalid revenue event');
  }
  if (event.amountMinor < 0) throw new Error('Revenue amount cannot be negative');
  if (!/^[A-Z]{3}$/.test(event.currency)) throw new Error('Currency must be an ISO 4217 uppercase code');

  const fee = event.metadata?.feeMinor;
  if (fee != null && (typeof fee !== 'number' || !Number.isSafeInteger(fee) || fee < 0 || fee > event.amountMinor)) {
    throw new Error('Invalid provider fee evidence');
  }

  const result = await db.query(
    `INSERT INTO revenue_ledger
      (event_id, provider, provider_transaction_id, customer_reference, user_reference, currency, amount_minor, status, occurred_at, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9,NOW()),$10)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING id`,
    [
      event.eventId,
      event.provider,
      event.providerTransactionId ?? null,
      event.customerReference ?? null,
      event.userReference,
      event.currency,
      event.amountMinor,
      event.status,
      event.occurredAt ?? null,
      JSON.stringify(event.metadata ?? {}),
    ],
  );
  return { inserted: result.rowCount === 1, id: result.rows[0]?.id };
}

/** Totals of the entries that count (see `ACCOUNTED_LEDGER_ENTRY`), from `since` up to and including `until`. */
export async function getRevenueSummary(since: string | null = null, until: string | null = null) {
  await initializeRevenueLedger();
  const result = await getPostgresPool().query(`
    SELECT currency,
      COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_minor ELSE 0 END), 0)::bigint AS paid_minor,
      COALESCE(SUM(CASE WHEN status = 'refunded' THEN ${DEBIT_MINOR} ELSE 0 END), 0) AS refunded_minor,
      COALESCE(SUM(CASE WHEN status = 'disputed' THEN ${DEBIT_MINOR} ELSE 0 END), 0) AS disputed_minor,
      ${LEDGER_FEES_MINOR} AS fees_minor,
      ${UNKNOWN_PAID_FEES_MINOR} AS unknown_paid_fees_minor,
      COUNT(*)::bigint AS event_count
    FROM revenue_ledger WHERE ${ACCOUNTED_LEDGER_ENTRY} AND ($1::timestamptz IS NULL OR occurred_at >= $1)
      AND ($2::timestamptz IS NULL OR occurred_at <= $2)
    GROUP BY currency ORDER BY currency
  `, [since, until]);
  return result.rows.map((row) => ({
    currency: row.currency,
    paidMinor: Number(row.paid_minor),
    refundedMinor: Number(row.refunded_minor),
    disputedMinor: Number(row.disputed_minor),
    feesMinor: Number(row.fees_minor),
    unknownPaidFeesMinor: Number(row.unknown_paid_fees_minor),
    netMinor: Number(row.unknown_paid_fees_minor) > 0 ? null :
      Number(row.paid_minor) - Number(row.refunded_minor) - Number(row.disputed_minor) - Number(row.fees_minor),
    knownNetLowerBoundMinor: Number(row.paid_minor) - Number(row.unknown_paid_fees_minor)
      - Number(row.refunded_minor) - Number(row.disputed_minor) - Number(row.fees_minor),
    eventCount: Number(row.event_count),
  }));
}

/** Conservative known net USD, excluding receipts with unknown fee evidence. No FX mixing. */
export async function getVerifiedRevenueUsd(): Promise<number> {
  await initializeRevenueLedger();
  const usd = (await getRevenueSummary()).find((row) => row.currency === 'USD');
  return Math.max(0, usd?.knownNetLowerBoundMinor ?? 0) / 100;
}

/**
 * Payments for the public revenue list. It leaves out the payer, the earning account, the provider
 * transaction and the metadata; the entry number finds the full record in the ledger.
 */
export async function listRevenueEvents(limit = 100) {
  await initializeRevenueLedger();
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const result = await getPostgresPool().query(
    `SELECT id, provider, currency, amount_minor, status, occurred_at, received_at
       FROM revenue_ledger
      WHERE status = 'paid' AND ${ACCOUNTED_LEDGER_ENTRY}
      ORDER BY occurred_at DESC
      LIMIT $1`,
    [safeLimit],
  );
  return result.rows.map((row) => ({
    id: row.id, provider: row.provider, currency: row.currency,
    amount_minor: Number(row.amount_minor), status: row.status,
    created_at: row.occurred_at, received_at: row.received_at,
  }));
}

export function verifyRevenueWebhook(rawBody: string, signature: string | undefined): boolean {
  const secret = process.env.REVENUE_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const supplied = signature.replace(/^sha256=/, '');
  return supplied.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}
