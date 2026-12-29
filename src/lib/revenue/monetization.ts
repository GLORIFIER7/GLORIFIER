import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { capturePayPalOrder, createPayPalOrder, isPayPalMessage, PaymentRefusedError, paypalEnvironment, paypalMinorUnits } from '../payments/paypal';
import { getPostgresPool } from '../db/postgres';
import { applySchema } from '../db/schema-setup';
import { DEBIT_MINOR, LIVE_PAYPAL_CAPTURE, VALID_FEE_MINOR } from './ledger-fees';
import { recordRevenueEvent } from './engine';

export type PlanId = 'pro' | 'business';

export const MONETIZATION_PLANS = {
  pro: { id: 'pro' as const, name: 'GLORIFIER Pro', price: '9.99', currency: 'USD', monthlyAiCredits: 1000 },
  business: { id: 'business' as const, name: 'GLORIFIER Business', price: '49.00', currency: 'USD', monthlyAiCredits: 10000 },
};

export async function initializeMonetizationTables() {
  await applySchema(getPostgresPool(), `
    CREATE TABLE IF NOT EXISTS subscriptions (
      id BIGSERIAL PRIMARY KEY,
      provider TEXT NOT NULL,
      provider_order_id TEXT NOT NULL UNIQUE,
      provider_environment TEXT CHECK (provider_environment IN ('live','sandbox')),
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
      provider_environment TEXT CHECK (provider_environment IN ('live','sandbox')),
      plan_id TEXT NOT NULL CHECK (plan_id IN ('pro','business')),
      monthly_limit INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      period_start DATE NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS provider_environment TEXT CHECK (provider_environment IN ('live','sandbox'));
    ALTER TABLE usage_credits ADD COLUMN IF NOT EXISTS provider_environment TEXT CHECK (provider_environment IN ('live','sandbox'));
  `);
}

export function getPlan(planId: string) {
  if (!Object.hasOwn(MONETIZATION_PLANS, planId)) throw new PaymentRefusedError('Unknown plan');
  return MONETIZATION_PLANS[planId as PlanId];
}

/** Historical rows with unknown payment environment must be reconciled before new payment. */
async function requireCheckoutEnvironment(customerReference: string) {
  const environment = paypalEnvironment();
  if (process.env.NODE_ENV === 'production' && environment !== 'live') {
    throw new PaymentRefusedError('Production checkout requires an explicitly configured live payment environment');
  }
  const incompatible = await getPostgresPool().query(
    'SELECT customer_reference FROM usage_credits WHERE customer_reference=$1 AND provider_environment IS DISTINCT FROM $2',
    [customerReference, environment],
  );
  if (incompatible.rowCount) throw new PaymentRefusedError('Existing credits need environment reconciliation before checkout');
  return environment;
}

export async function createCheckout(customerReference: string, planId: string) {
  if (!customerReference || !/^[a-zA-Z0-9._:@-]{1,128}$/.test(customerReference)) {
    throw new PaymentRefusedError('Invalid customer reference');
  }
  const plan = getPlan(planId);
  const environment = await requireCheckoutEnvironment(customerReference);
  const referenceId = `glorifier-${plan.id}-${crypto.randomUUID()}`;
  const order = await createPayPalOrder(plan.price, plan.currency, referenceId, {
    planId: plan.id,
    customerReference,
  });
  const approvalUrl = Array.isArray(order.links)
    ? order.links.find((link: { rel?: string }) => link.rel === 'approve')?.href
    : undefined;
  if (typeof order.id !== 'string' || !/^[A-Z0-9-]+$/i.test(order.id) || !approvalUrl) {
    throw new Error('PayPal did not return a valid checkout order and approval URL');
  }

  const saved = await getPostgresPool().query(
    `INSERT INTO subscriptions
      (provider, provider_order_id, customer_reference, plan_id, status, currency, amount_minor, provider_environment)
     VALUES ('paypal',$1,$2,$3,'pending',$4,$5,$6)
     ON CONFLICT (provider_order_id) DO NOTHING RETURNING id`,
    [order.id, customerReference, plan.id, plan.currency, Math.round(Number(plan.price) * 100), environment],
  );
  if (saved.rowCount !== 1) throw new Error('Conflicting PayPal order requires reconciliation');

  return { orderId: order.id, approvalUrl, plan };
}

/** The ledger account that earns plan payments. The customer is the payer, not the earner. */
export function revenueAccountReference() {
  return process.env.PAYOUT_OWNER_USER_REFERENCE?.trim()
    || process.env.GLORIFIER_OWNER_UID?.trim()
    || 'glorifier-platform';
}

export async function captureCheckout(customerReference: string, orderId: string) {
  if (!customerReference || !/^[A-Z0-9-]+$/i.test(orderId)) throw new PaymentRefusedError('Customer reference and valid order ID are required');
  const environment = await requireCheckoutEnvironment(customerReference);

  // Check local ownership and expected plan before making any external capture call.
  // A browser-supplied order ID must never be enough to capture an unrelated order.
  const pending = await getPostgresPool().query(
    `SELECT plan_id, currency, amount_minor
     FROM subscriptions
     WHERE provider='paypal' AND provider_order_id=$1
       AND customer_reference=$2 AND status='pending' AND provider_environment=$3
     LIMIT 1`,
    [orderId, customerReference, environment],
  );
  if (pending.rowCount !== 1) {
    throw new PaymentRefusedError('Checkout is invalid, already processed, or does not belong to this customer');
  }

  const expectedPlan = getPlan(String(pending.rows[0].plan_id));
  const expectedCurrency = String(pending.rows[0].currency);
  const expectedAmountMinor = Number(pending.rows[0].amount_minor);
  if (expectedPlan.currency !== expectedCurrency || Math.round(Number(expectedPlan.price) * 100) !== expectedAmountMinor) {
    throw new PaymentRefusedError('Stored checkout amount does not match the configured plan');
  }

  const result = await capturePayPalOrder(orderId);
  // Both the capture response and an already-captured order lookup must identify
  // our one-unit checkout. Never choose the first of several plausible receipts.
  if (result?.id !== orderId || !Array.isArray(result.purchase_units) || result.purchase_units.length !== 1) {
    throw new Error('PayPal order does not unambiguously match this checkout');
  }
  const unit = result.purchase_units[0];
  const captures = unit?.payments?.captures;
  if ((unit?.custom_id !== undefined && unit.custom_id !== expectedPlan.id) ||
      !Array.isArray(captures) || captures.length !== 1) {
    throw new Error('PayPal capture does not unambiguously match the purchased plan');
  }
  const capture = captures[0];
  if (typeof capture?.id !== 'string' || !/^[\w-]{1,128}$/.test(capture.id) ||
      result.status !== 'COMPLETED' || capture.status !== 'COMPLETED' ||
      (capture.final_capture !== undefined && capture.final_capture !== true)) {
    throw new PaymentRefusedError('PayPal payment was not completed');
  }
  const currency = expectedCurrency;
  const amountMinor = paypalMinorUnits(capture.amount, currency);
  if (amountMinor !== expectedAmountMinor) {
    throw new PaymentRefusedError('Captured PayPal amount or currency does not match the expected plan price');
  }

  const client = await getPostgresPool().connect();
  try {
    await client.query('BEGIN');
    // Two payments of one customer are booked one after the other, so that each adds its own days.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [customerReference]);
    const row = await client.query(
      `UPDATE subscriptions
       SET status='active', started_at=COALESCE(started_at,NOW()), updated_at=NOW(),
         expires_at=COALESCE((SELECT MAX(expires_at) + INTERVAL '30 days' FROM subscriptions
             WHERE customer_reference=$2 AND provider_environment=$3 AND status='active' AND expires_at > NOW()),
           NOW() + INTERVAL '30 days')
       WHERE provider='paypal' AND provider_order_id=$1 AND customer_reference=$2 AND status='pending' AND provider_environment=$3
       RETURNING plan_id, currency, amount_minor`,
      [orderId, customerReference, environment],
    );
    if (row.rowCount !== 1) {
      throw new PaymentRefusedError('Checkout is invalid, already processed, or does not belong to this customer');
    }

    const locked = row.rows[0];
    if (locked.plan_id !== expectedPlan.id || locked.currency !== currency || Number(locked.amount_minor) !== amountMinor) {
      throw new Error('Checkout terms changed during capture and require reconciliation');
    }
    const plan = expectedPlan;
    // Credits that are left stay valid while an earlier plan is active; those of an elapsed plan are gone.
    const credits = await client.query(
      `INSERT INTO usage_credits (customer_reference, plan_id, monthly_limit, used, period_start, provider_environment)
       VALUES ($1,$2,$3,0,CURRENT_DATE,$5)
       ON CONFLICT (customer_reference) DO UPDATE SET plan_id=EXCLUDED.plan_id, used=0, period_start=CURRENT_DATE, updated_at=NOW(),
         monthly_limit=EXCLUDED.monthly_limit + CASE WHEN EXISTS (SELECT 1 FROM subscriptions
             WHERE customer_reference=$1 AND provider_environment=$5 AND provider_order_id<>$4 AND status='active' AND expires_at > NOW())
           THEN usage_credits.monthly_limit - usage_credits.used ELSE 0 END
       WHERE usage_credits.provider_environment=EXCLUDED.provider_environment RETURNING customer_reference`,
      [customerReference, plan.id, plan.monthlyAiCredits, orderId, environment],
    );
    if (credits.rowCount !== 1) throw new Error('Credit environment changed; capture requires reconciliation');
    // Keep subscription activation, credits, and the verified revenue ledger
    // in one database transaction. Otherwise a ledger write failure after COMMIT
    // could leave an active subscription that cannot be safely retried.
    const captureId = String(capture.id);
    // Sandbox payments are test money: they activate the plan but never enter the ledger.
    const revenueEvent = environment === 'live' ? await recordRevenueEvent({
      eventId: "paypal:capture:" + captureId,
      provider: 'paypal',
      providerTransactionId: captureId,
      customerReference,
      userReference: revenueAccountReference(),
      currency,
      amountMinor,
      status: 'paid',
      occurredAt: new Date().toISOString(),
      metadata: {
        orderId,
        planId: plan.id,
        environment,
        evidence: 'paypal-completed-capture',
        verified: true,
        feeMinor: paypalMinorUnits(capture.seller_receivable_breakdown?.paypal_fee, currency),
      },
    }, client) : null;

    if (revenueEvent && !revenueEvent.inserted) throw new Error('Conflicting revenue event; capture requires reconciliation');
    await client.query('COMMIT');

    return {
      active: true,
      orderId,
      plan,
      currency,
      amountMinor,
      environment,
      verifiedRevenue: revenueEvent !== null,
      revenueEvent: revenueEvent && {
        eventId: "paypal:capture:" + captureId,
        inserted: revenueEvent.inserted,
        ledgerId: revenueEvent.id ?? null,
      },
    };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

/** A refund is made by the owner. A reversal is money that PayPal takes back, as after a chargeback. */
const PAYPAL_REVERSALS = new Map<unknown, 'refunded' | 'disputed'>([
  ['PAYMENT.CAPTURE.REFUNDED', 'refunded'],
  ['PAYMENT.CAPTURE.REVERSED', 'disputed'],
]);

/**
 * Books a refund or chargeback from a PayPal webhook message, against the payment it takes back.
 * Verify PayPal’s signature before consulting the ledger; malformed headers are refused locally.
 * Serialize reversals against the exact live capture to prevent duplicate or excess deductions.
 * An error means nothing was booked; PayPal can retry the same notification.
 */
export async function recordPayPalReversal(headers: IncomingHttpHeaders, message: string): Promise<{ booked: boolean }> {
  const event = JSON.parse(message);
  const status = PAYPAL_REVERSALS.get(event?.event_type);
  if (!status) return { booked: false };

  const refund = event.resource;
  const currency = String(refund?.amount?.currency_code);
  const amountMinor = paypalMinorUnits(refund?.amount, currency);
  const links: Array<{ rel?: string; href?: string } | null> = Array.isArray(refund?.links) ? refund.links : [];
  const parents = links.filter((link) => link?.rel === 'up');
  const paymentUrl = parents.length === 1 ? parents[0]?.href : undefined;
  const captureLink = typeof paymentUrl === 'string'
    ? /^https:\/\/api(?:-m)?(\.sandbox)?\.paypal\.com\/v2\/payments\/captures\/([\w-]{1,128})$/.exec(paymentUrl)
    : null;
  const captureId = captureLink?.[2];
  if (typeof refund?.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(refund.id) || !amountMinor || !captureId) {
    throw new Error('The PayPal message does not name a refund, its amount and its payment');
  }

  if (!(await isPayPalMessage(headers, message))) throw new Error('PayPal did not confirm this message');
  // Sandbox notifications must never touch the financial ledger.
  if (paypalEnvironment() !== 'live') return { booked: false };
  if (captureLink?.[1]) throw new Error('A sandbox capture cannot reverse a live payment');
  const reportedFee = refund.seller_payable_breakdown?.paypal_fee;
  const reportedFeeMinor = paypalMinorUnits(reportedFee, currency);
  const invalidFee = reportedFee !== undefined && reportedFeeMinor === undefined;
  const db = await getPostgresPool().connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`paypal:reversal:${captureId}`]);
    const payments = await db.query(
      `SELECT user_reference, customer_reference, amount_minor, metadata FROM revenue_ledger
       WHERE provider_transaction_id=$1 AND currency=$2 AND ${LIVE_PAYPAL_CAPTURE}`, [captureId, currency],
    );
    if (payments.rowCount !== 1) throw new Error('No uniquely verified live payment in the ledger matches this PayPal message');
    const payment = payments.rows[0];
    // Payout reservations and deductions must serialize against the same earner.
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`glorifier:payout:${payment.user_reference}`]);
    const reversalId = String(refund.id);
    const eventId = `paypal:refund:${reversalId}`;
    const prior = await db.query(`SELECT provider, provider_transaction_id, user_reference, customer_reference,
      amount_minor, status, currency, metadata FROM revenue_ledger WHERE event_id=$1`, [eventId]);
    if (prior.rowCount) {
      const row = prior.rows[0];
      const priorFee = row.metadata.reportedFeeMinor ?? row.metadata.feeMinor;
      if (row.provider !== 'paypal' || row.provider_transaction_id !== reversalId ||
          row.user_reference !== payment.user_reference || row.customer_reference !== payment.customer_reference ||
          Number(row.amount_minor) !== amountMinor || row.status !== status || row.currency !== currency ||
          row.metadata.captureId !== captureId || priorFee !== reportedFeeMinor ||
          (row.metadata.invalidFee === true) !== invalidFee) {
        throw new Error('Conflicting PayPal reversal evidence');
      }
      await db.query('COMMIT');
      return { booked: false };
    }
    const totals = await db.query(`SELECT COALESCE(SUM(${DEBIT_MINOR}),0) AS reversed,
      COALESCE(SUM(${VALID_FEE_MINOR}),0) AS fees_returned FROM revenue_ledger
      WHERE provider='paypal' AND currency=$2 AND status IN ('refunded','disputed') AND metadata->>'captureId'=$1`, [captureId, currency]);
    const paid = Number(payment.amount_minor);
    const reversed = Number(totals.rows[0].reversed);
    if (!Number.isSafeInteger(paid) || !Number.isSafeInteger(reversed) || reversed < 0 || paid <= 0 || amountMinor > paid - reversed) throw new Error('PayPal reversal exceeds the verified capture balance');
    // A fee return increases available funds. Keep the confirmed gross debit even
    // when the claimed fee credit needs separate reconciliation.
    const paidFee = payment.metadata.feeMinor;
    const returned = Number(totals.rows[0].fees_returned);
    const feeProven = reportedFeeMinor !== undefined && reportedFeeMinor <= amountMinor &&
      Number.isSafeInteger(paidFee) && paidFee >= 0 && paidFee <= paid &&
      Number.isSafeInteger(returned) && returned >= 0 && reportedFeeMinor <= paidFee - returned;
    const { inserted } = await recordRevenueEvent({
      eventId, provider: 'paypal', providerTransactionId: reversalId,
      customerReference: payment.customer_reference, userReference: payment.user_reference,
      currency, amountMinor, status, occurredAt: refund.create_time,
      metadata: {
        captureId, environment: 'live', evidence: 'paypal-confirmed-webhook', verified: true,
        ...(feeProven ? { feeMinor: reportedFeeMinor } : { feeReconciliationRequired: true, reportedFeeMinor, invalidFee }),
      },
    }, db);
    if (!inserted) throw new Error('Concurrent reversal identity requires reconciliation');
    await db.query('COMMIT');
    return { booked: true };
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch {}
    throw error;
  } finally { db.release(); }
}

export async function getSubscription(customerReference: string) {
  const result = await getPostgresPool().query(
    `SELECT plan_id, CASE WHEN provider_environment IS NULL THEN 'reconciliation_required'
            WHEN status='active' AND expires_at <= NOW() THEN 'expired' ELSE status END AS status,
            currency, amount_minor, started_at, expires_at, provider_environment,
            CASE WHEN provider_environment IS NULL THEN status ELSE NULL END AS recorded_status
     FROM subscriptions WHERE customer_reference=$1 AND (provider_environment=$2 OR provider_environment IS NULL)
     ORDER BY CASE WHEN provider_environment IS NULL THEN 1 ELSE 0 END,
       CASE WHEN status='active' AND expires_at > NOW() THEN expires_at END DESC NULLS LAST, created_at DESC LIMIT 1`,
    [customerReference, process.env.NODE_ENV === 'production' && paypalEnvironment() !== 'live' ? null : paypalEnvironment()],
  );
  return result.rows[0] ?? null;
}
