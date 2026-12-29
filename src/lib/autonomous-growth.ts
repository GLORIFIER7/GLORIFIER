import crypto from 'node:crypto';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { initializePayoutRegistry, readPayoutBalance, withEarningsLock } from './payouts';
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

export function getAutonomousGrowthPolicy() {
  return {
    version: GLORIFIER_AUTONOMOUS_GROWTH_VERSION,
    objective: 'EARN → VERIFY → PLAN REINVESTMENT → MEASURE → IMPROVE → REPEAT',
    autonomousRoutineWork: true,
    autoPayoutRequest: false as const,
    autoReinvestmentPlanning: boolEnv('GLORIFIER_AUTO_REINVEST_ENABLED', true),
    reinvestRatePct: Math.min(100, numEnv('GLORIFIER_AUTO_REINVEST_RATE_PCT', 20)),
    externalTransferExecution: false,
    economicTruth: 'Only verified settled revenue can enter reinvestment planning.',
    authorityBoundary: 'Growth is planning-only; automatic payout requests are unsupported. Separate manual owner proposals remain governance-gated.'
  };
}

export async function initializeAutonomousGrowth() {
  await applySchema(getPostgresPool(), `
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
 * Record a reinvestment plan only. No configuration or caller option can
 * request a payout; existing manual owner proposals are separate.
 */
export async function runAutonomousGrowthCycle() {
  const account = revenueAccountReference();
  const policy = getAutonomousGrowthPolicy();
  await initializeRevenueLedger();
  await initializePayoutRegistry();
  await initializeAutonomousGrowth();

  await withEarningsLock(account, async (client) => {
    const balance = await readPayoutBalance(client, account);
    const { rows: [earlier] } = await client.query(
      `SELECT COALESCE(SUM(amount_minor) FILTER (WHERE action_type='reinvestment_plan'),0)::bigint AS set_aside_minor,
              COALESCE(MAX((evidence->>'netEarnedMinor')::bigint) FILTER (WHERE action_type='reinvestment_plan'),0) AS net_earned_minor
       FROM glorifier_growth_actions WHERE user_reference=$1`,
      [account]
    );
    const recordPlan = async (amountMinor: number, evidence: Record<string, unknown>) => {
      const id = `growth-${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO glorifier_growth_actions
          (id,action_type,status,user_reference,amount_minor,currency,source_ref,evidence)
         VALUES ($1,$2,$3,$4,$5,'USD','neon:verified-available-balance',$6::jsonb)`,
        [id, 'reinvestment_plan', 'planned', account, amountMinor, JSON.stringify({ policyVersion: policy.version, ...evidence })]
      );
    };

    const netEarnedMinor = balance.verifiedPaidMinor - balance.unknownPaidFeesMinor - balance.refundsMinor - balance.disputesMinor - balance.feesMinor;
    const freeMinor = balance.availableMinor - Number(earlier.set_aside_minor);
    // Only earnings above the level of the last plan are new: a payment that makes up for a refund
    // was counted before. Money that was paid out is no longer there to reinvest.
    const newMinor = Math.min(netEarnedMinor - Number(earlier.net_earned_minor), freeMinor);
    const planMinor = policy.autoReinvestmentPlanning ? Math.max(0, Math.floor(newMinor * policy.reinvestRatePct / 100)) : 0;
    if (planMinor > 0) await recordPlan(planMinor, { ratePct: policy.reinvestRatePct, netEarnedMinor });
  });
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
      status: x.action_type === 'payout_request' && ['requested','created','blocked'].includes(x.status)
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
