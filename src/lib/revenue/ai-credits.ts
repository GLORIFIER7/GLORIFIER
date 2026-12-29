import crypto from 'node:crypto';
import type { Response } from 'express';
import { isInternalServiceRequest, isOwner, type AuthenticatedRequest } from '../auth/backend-auth';
import { FREE_AI_REQUESTS } from '../business-model-contract';
import { getPostgresPool } from '../db/postgres';
import { paypalEnvironment } from '../payments/paypal';

const HAS_ACTIVE_PLAN = `EXISTS (SELECT 1 FROM subscriptions
  WHERE customer_reference=$1 AND provider_environment=$2 AND status='active' AND expires_at > NOW())`;

// A production deployment configured for sandbox cannot spend sandbox plan credits.
const planEnvironment = () => process.env.NODE_ENV === 'production' && paypalEnvironment() !== 'live' ? null : paypalEnvironment();

/** Free reservations consume quota for 30 days. They do not establish completed work. */
const FREE_REQUESTS_USED = `(SELECT COUNT(*) FROM glorifier_work_units
  WHERE tenant_id=$1 AND task_ref='free-ai-request' AND created_at > NOW() - INTERVAL '30 days')`;

export async function aiRequestsLeft(customer: string): Promise<{ plan: number; free: number }> {
  const { rows } = await getPostgresPool().query(
    `SELECT (SELECT monthly_limit - used FROM usage_credits WHERE customer_reference=$1 AND provider_environment=$2 AND ${HAS_ACTIVE_PLAN}) AS plan,
            ${FREE_REQUESTS_USED} AS free_used`,
    [customer, planEnvironment()],
  );
  return { plan: Number(rows[0].plan ?? 0), free: Math.max(0, FREE_AI_REQUESTS - Number(rows[0].free_used)) };
}

/** Reserves one credit before dispatch. Never refund an ambiguous outcome from an HTTP status. */
async function takeAiRequest(customer: string): Promise<boolean> {
  const pool = getPostgresPool();
  const plan = await pool.query(
    `UPDATE usage_credits SET used=used+1, updated_at=NOW()
     WHERE customer_reference=$1 AND provider_environment=$2 AND used < monthly_limit AND ${HAS_ACTIVE_PLAN} RETURNING used`,
    [customer, planEnvironment()],
  );
  if (plan.rowCount) {
    return true;
  }

  const id = `gwu-${crypto.randomUUID()}`;
  const client = await pool.connect();
  let inTransaction = false;
  let discard = false;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    // One request of a customer at a time, or requests sent together would pass the limit together.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [customer]);
    const free = await client.query(
      `INSERT INTO glorifier_work_units (id, tenant_id, kind, units, task_ref, status)
       SELECT $2::text, $1::text, 'other', 1, 'free-ai-request', 'reserved' WHERE ${FREE_REQUESTS_USED} < $3 RETURNING id`,
      [customer, id, FREE_AI_REQUESTS],
    );
    await client.query('COMMIT');
    inTransaction = false;
    return free.rowCount === 1;
  } catch (error) {
    // A rejected BEGIN is ambiguous; never issue more statements on that client.
    discard = true;
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
        discard = false;
      } catch { /* retain the original reservation failure */ }
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

const reportFailure = () => {
  console.warn('[AiCredits] reservation unavailable; refusing AI dispatch');
};

/**
 * Counts one AI request of a signed-in customer, and refuses it when no plan credit and no free
 * request is left. Reserve before dispatch and retain the reservation on ambiguous outcomes.
 * HTTP status or connection close does not prove whether inference occurred. Only a separately
 * governed reconciliation with exact execution evidence may restore a reservation. Database
 * failure refuses dispatch; owner/internal identities retain their separate GEAS budget gates.
 */
export async function reserveAiRequest(req: AuthenticatedRequest, res: Response): Promise<boolean> {
  const customer = req.auth?.uid;
  if (isOwner(req.auth)) return true;
  if (!customer?.trim()) {
    if (isInternalServiceRequest(req)) return true;
    res.status(401).json({ ok: false, error: 'Authentication required' });
    return false;
  }
  const result = await reserveCustomerAiRequest(customer);
  if (result.ok === false) {
    res.status(result.status).json({ ok: false, error: result.error });
    return false;
  }
  return true;
}

/** The authenticated submitter may differ from the owner approving a queued task. */
export async function reserveCustomerAiRequest(customer: string): Promise<
  { ok: true } | { ok: false; status: 401 | 402 | 503; error: string }
> {
  if (!customer?.trim()) return { ok: false, status: 401, error: 'Authentication required' };
  try {
    if (await takeAiRequest(customer)) return { ok: true };
    return { ok: false, status: 402, error: `No AI requests left. ${FREE_AI_REQUESTS} per 30 days are free.` };
  } catch {
    reportFailure();
    return { ok: false, status: 503, error: 'AI quota reservation unavailable' };
  }
}
