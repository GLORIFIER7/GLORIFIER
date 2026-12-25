import crypto from 'node:crypto';
import { redactCredentials } from './credential-redaction';
import { getPostgresPool } from './db/postgres';
import { createPayoutRequest, initializePayoutRegistry, readPayoutBalance, withEarningsLock } from './payouts';
import { initializeRevenueLedger } from './revenue/engine';
import { revenueAccountReference } from './revenue/monetization';

export const GLORIFIER_AUTONOMOUS_GROWTH_VERSION = 'GAG-1.0';

function boolEnv(name: string, fallback: boolean) {
  const raw = process.env[name];
  if (raw == null) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}
function numEnv(name: string, fallback: number) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
function textEnv(name: string) {
  return String(process.env[name] || '').trim();
}

export function getAutonomousGrowthPolicy() {
  return {
    version: GLORIFIER_AUTONOMOUS_GROWTH_VERSION,
    objective: 'EARN → VERIFY → PAYOUT → REINVEST → GROW → MEASURE → IMPROVE → REPEAT',
    autonomousRoutineWork: true,
    autoPayoutRequest: boolEnv('GLORIFIER_AUTO_PAYOUT_ENABLED', false),
    autoReinvestmentPlanning: boolEnv('GLORIFIER_AUTO_REINVEST_ENABLED', true),
    payoutMinUsd: numEnv('GLORIFIER_AUTO_PAYOUT_MIN_USD', 1),
    reinvestRatePct: Math.min(100, numEnv('GLORIFIER_AUTO_REINVEST_RATE_PCT', 20)),
    externalTransferExecution: false,
    economicTruth: 'Only verified settled revenue can enter the payout/reinvestment calculation.',
    authorityBoundary: 'AI CEO may route routine reversible work and create evidence-backed payout requests; provider-side irreversible fund movement remains provider-controlled.'
  };
}

export async function initializeAutonomousGrowth() {
  await getPostgresPool().query(`
    CREATE TABLE IF NOT EXISTS glorifier_growth_actions (
      id TEXT PRIMARY KEY,
      action_type TEXT NOT NULL,
      status TEXT NOT NULL,
      user_reference TEXT NOT NULL,
      amount_minor BIGINT NOT NULL DEFAULT 0,
      currency CHAR(3) NOT NULL DEFAULT 'USD',
      source_ref TEXT,
      external_reference TEXT,
      evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS glorifier_growth_actions_created_idx
      ON glorifier_growth_actions(created_at DESC);
    CREATE INDEX IF NOT EXISTS glorifier_growth_actions_type_status_idx
      ON glorifier_growth_actions(action_type, status, created_at DESC);
  `);
}

/**
 * Sets a share of the new verified earnings aside for reinvestment. When automatic payout requests
 * are switched on and explicitly allowed, it also requests a payout of the rest, at most once a day and only after prior attempts are reconciled, because every request
 * starts an AI review. Both are records for the owner: nothing here moves or spends money.
 */
export async function runAutonomousGrowthCycle(options: { allowPayoutRequest?: boolean } = {}) {
  const account = revenueAccountReference();
  const policy = getAutonomousGrowthPolicy();
  // Scheduled cycles are planning-only. An explicitly requested owner-account
  // attempt must have complete destination configuration before auditing it.
  const owner = textEnv('GLORIFIER_OWNER_UID');
  const method = textEnv('GLORIFIER_AUTO_PAYOUT_METHOD').toLowerCase();
  const destination = textEnv('GLORIFIER_AUTO_PAYOUT_DESTINATION');
  const payoutConfigured = options.allowPayoutRequest === true && policy.autoPayoutRequest &&
    owner !== '' && account === owner && method !== '' && destination !== '';
  await initializeRevenueLedger();
  await initializePayoutRegistry();
  await initializeAutonomousGrowth();

  const payout = await withEarningsLock(account, async (client) => {
    const balance = await readPayoutBalance(client, account);
    const { rows: [earlier] } = await client.query(
      `SELECT COALESCE(SUM(amount_minor) FILTER (WHERE action_type='reinvestment_plan'),0)::bigint AS set_aside_minor,
              COALESCE(MAX((evidence->>'netEarnedMinor')::bigint),0) AS net_earned_minor,
              COUNT(*) FILTER (WHERE action_type='payout_request' AND created_at > NOW() - INTERVAL '1 day') AS payouts_today,
              COUNT(*) FILTER (WHERE action_type='payout_request' AND status IN ('requested','created','reconciliation_required','blocked')) AS unresolved_payouts
       FROM glorifier_growth_actions WHERE user_reference=$1`,
      [account]
    );
    const record = async (actionType: string, status: string, amountMinor: number, evidence: Record<string, unknown>) => {
      const id = `growth-${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO glorifier_growth_actions
          (id,action_type,status,user_reference,amount_minor,currency,source_ref,evidence)
         VALUES ($1,$2,$3,$4,$5,'USD','neon:verified-available-balance',$6::jsonb)`,
        [id, actionType, status, account, amountMinor, JSON.stringify({ policyVersion: policy.version, ...evidence })]
      );
      return { id, amountMinor };
    };

    const netEarnedMinor = balance.verifiedPaidMinor - balance.unknownPaidFeesMinor - balance.refundsMinor - balance.disputesMinor - balance.feesMinor;
    const freeMinor = balance.availableMinor - Number(earlier.set_aside_minor);
    // Only earnings above the level of the last plan are new: a payment that makes up for a refund
    // was counted before. Money that was paid out is no longer there to reinvest.
    const newMinor = Math.min(netEarnedMinor - Number(earlier.net_earned_minor), freeMinor);
    const planMinor = policy.autoReinvestmentPlanning ? Math.max(0, Math.floor(newMinor * policy.reinvestRatePct / 100)) : 0;
    if (planMinor > 0) await record('reinvestment_plan', 'planned', planMinor, { ratePct: policy.reinvestRatePct, netEarnedMinor });

    const payoutMinor = freeMinor - planMinor;
    // An unresolved attempt can already have reserved money. Never age it out:
    // require separately governed reconciliation of the exact prior request.
    const due = payoutConfigured && Number(earlier.unresolved_payouts) === 0 && Number(earlier.payouts_today) === 0 && payoutMinor >= Math.max(1, Math.round(policy.payoutMinUsd * 100));
    return due ? record('payout_request', 'requested', payoutMinor, {}) : null;
  });
  if (!payout) return;

  const outcome = await createPayoutRequest({
    userReference: account,
    amountUsd: payout.amountMinor / 100,
    method,
    destination,
    actor: 'ai-ceo-autonomous'
  }).then(
    (request) => ({ status: 'created', reference: request.payoutRequestId, reason: undefined }),
    (error: unknown) => ({ status: 'reconciliation_required', reference: null, reason: redactCredentials(error instanceof Error ? error.message : String(error)) })
  );
  await getPostgresPool().query(
    `UPDATE glorifier_growth_actions
     SET status=$2, external_reference=$3, evidence=evidence || $4::jsonb, updated_at=NOW() WHERE id=$1`,
    [payout.id, outcome.status, outcome.reference, JSON.stringify({ reason: outcome.reason })]
  );
}

export async function getAutonomousGrowthStatus(userReference: string) {
  await initializeAutonomousGrowth();
  const db = getPostgresPool();
  const [setAside, actions] = await Promise.all([
    db.query(
      `SELECT COALESCE(SUM(amount_minor),0)::bigint AS set_aside_minor
       FROM glorifier_growth_actions WHERE user_reference=$1 AND action_type='reinvestment_plan'`,
      [userReference]
    ),
    db.query(
      `SELECT id,action_type,status,amount_minor,currency,external_reference,evidence,created_at,updated_at
       FROM glorifier_growth_actions WHERE user_reference=$1 ORDER BY created_at DESC LIMIT 100`,
      [userReference]
    )
  ]);
  return {
    policy: getAutonomousGrowthPolicy(),
    setAsideUsd: Number(setAside.rows[0].set_aside_minor) / 100,
    actions: actions.rows.map((x: any) => ({
      id: x.id,
      actionType: x.action_type,
      status: x.action_type === 'payout_request' && ['requested','blocked'].includes(x.status)
        ? 'reconciliation_required' : x.status,
      recordedStatus: x.status,
      reason: x.evidence?.reason,
      amountUsd: Number(x.amount_minor) / 100,
      currency: x.currency,
      externalReference: x.external_reference,
      createdAt: x.created_at,
      updatedAt: x.updated_at
    }))
  };
}
