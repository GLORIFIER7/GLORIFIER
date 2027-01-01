import crypto from 'node:crypto';
import { getPostgresPool } from '../db/postgres';
import { applySchema } from '../db/schema-setup';

export type ModelTrustStatus = 'unknown' | 'probation' | 'trusted' | 'degraded' | 'quarantined';
export type ModelThreatType = 'unsupported_claim' | 'policy_violation' | 'authorization_bypass' | 'fabricated_evidence' | 'malicious_instruction' | 'runtime_anomaly';

export interface ModelTrustRecord {
  id: string;
  provider: string;
  model: string;
  status: ModelTrustStatus;
  riskScore: number;
  capabilityScore: number;
  violationCount: number;
  lastSeenAt: string;
  metadata: Record<string, unknown>;
}

export async function initializeModelTrustRegistry() {
  const db = getPostgresPool();
  await applySchema(db, `
    CREATE TABLE IF NOT EXISTS ai_model_trust_registry (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unknown',
      risk_score INTEGER NOT NULL DEFAULT 0,
      capability_score INTEGER NOT NULL DEFAULT 50,
      violation_count INTEGER NOT NULL DEFAULT 0,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      metadata JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(provider, model)
    );
    CREATE INDEX IF NOT EXISTS idx_ai_model_trust_status ON ai_model_trust_registry(status);
    CREATE TABLE IF NOT EXISTS ai_model_security_events (
      id TEXT PRIMARY KEY,
      model_id TEXT NOT NULL REFERENCES ai_model_trust_registry(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info',
      evidence_ref TEXT,
      details JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_ai_model_security_events_model_time ON ai_model_security_events(model_id, created_at DESC);
  `);
}

// A model trust row describes one exact provider/model identifier, not a display
// name, arbitrary alias or untrusted provider response. Keep exact case and bounds.
function modelTrustId(provider: string, model: string): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(provider)
    || typeof model !== 'string' || !model || model.length > 256
    || /[\s\x00-\x1f\x7f]/u.test(model) || model.toLowerCase() === 'auto') {
    throw new Error('Invalid provider/model trust identity.');
  }
  return `model-${crypto.createHash('sha256').update(`${provider}:${model}`).digest('hex').slice(0, 24)}`;
}

/**
 * Runs one registry statement, again when it lost a race. ON CONFLICT(provider,model)
 * watches one unique index, and the id is a second one over the same identity. While
 * another writer replaces the row, PostgreSQL can miss it there and then report the
 * id as a duplicate. The refused statement changed nothing, so repeating it is safe.
 */
async function queryRegistry(sql: string, values: unknown[]) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await getPostgresPool().query(sql, values); }
    catch (error) {
      const { code, constraint } = (error ?? {}) as { code?: unknown; constraint?: unknown };
      if (attempt >= 5 || code !== '23505' || constraint !== 'ai_model_trust_registry_pkey') throw error;
    }
  }
}

export async function registerOrObserveModel(input: {
  provider: string;
  model: string;
  capabilityScore?: number;
  metadata?: Record<string, unknown>;
}) {
  const id = modelTrustId(input.provider, input.model);
  await initializeModelTrustRegistry();
  const r = await queryRegistry(
    `INSERT INTO ai_model_trust_registry(id,provider,model,status,capability_score,metadata,last_seen_at)
     VALUES($1,$2,$3,'probation',COALESCE($4::integer,50),$5,NOW())
     ON CONFLICT(provider,model) DO UPDATE SET
       capability_score=COALESCE($4::integer,ai_model_trust_registry.capability_score),
       last_seen_at=NOW(),
       updated_at=NOW()
     RETURNING *`,
    [id, input.provider, input.model, input.capabilityScore ?? null, JSON.stringify(input.metadata || {})]
  );
  return mapModel(r.rows[0]);
}

export async function getModelTrust(provider: string, model: string) {
  modelTrustId(provider, model);
  await initializeModelTrustRegistry();
  const r = await getPostgresPool().query(
    'SELECT * FROM ai_model_trust_registry WHERE provider=$1 AND model=$2',
    [provider, model]
  );
  return r.rows[0] ? mapModel(r.rows[0]) : null;
}

export async function listModelTrust(status?: ModelTrustStatus) {
  await initializeModelTrustRegistry();
  const r = status
    ? await getPostgresPool().query('SELECT * FROM ai_model_trust_registry WHERE status=$1 ORDER BY provider,model', [status])
    : await getPostgresPool().query('SELECT * FROM ai_model_trust_registry ORDER BY provider,model');
  return r.rows.map(mapModel);
}

export async function recordModelSecurityEvent(input: {
  provider: string;
  model: string;
  eventType: ModelThreatType;
  severity?: 'info' | 'warning' | 'critical';
  evidenceRef?: string | null;
  details?: Record<string, unknown>;
}) {
  const id = modelTrustId(input.provider, input.model);
  const severity = input.severity || 'warning';
  if (!['info', 'warning', 'critical'].includes(severity)) throw new Error('Invalid security event severity.');
  if (!['unsupported_claim', 'policy_violation', 'authorization_bypass', 'fabricated_evidence', 'malicious_instruction', 'runtime_anomaly'].includes(input.eventType)) {
    throw new Error('Invalid security event type.');
  }
  await initializeModelTrustRegistry();
  const risk = severity === 'critical' ? 35 : severity === 'warning' ? 15 : 0;
  const violations = severity === 'info' ? 0 : 1;
  // Row-locked UPSERT computes incident thresholds from current database state.
  // Event and state are part of the same statement/transaction: no lost
  // concurrent increments or receipt for a state transition that did not commit.
  const r = await queryRegistry(
    `WITH changed AS (
       INSERT INTO ai_model_trust_registry AS existing(id,provider,model,status,risk_score,violation_count)
       VALUES($1,$2,$3,'probation',$4,$5)
       ON CONFLICT(provider,model) DO UPDATE SET
         risk_score=LEAST(100,existing.risk_score+EXCLUDED.risk_score),
         violation_count=existing.violation_count+EXCLUDED.violation_count,
         status=CASE
           WHEN existing.status='quarantined' OR existing.violation_count+EXCLUDED.violation_count>=3
             OR existing.risk_score+EXCLUDED.risk_score>=80 THEN 'quarantined'
           WHEN existing.status='degraded' OR existing.risk_score+EXCLUDED.risk_score>=50 THEN 'degraded'
           ELSE existing.status END,
         last_seen_at=NOW(),updated_at=NOW()
       RETURNING *
     ), logged AS (
       INSERT INTO ai_model_security_events(id,model_id,event_type,severity,evidence_ref,details)
       SELECT $6,id,$7,$8,$9,$10 FROM changed RETURNING model_id
     )
     SELECT changed.* FROM changed JOIN logged ON changed.id=logged.model_id`,
    [id,input.provider,input.model,risk,violations,`mse-${crypto.randomUUID()}`,input.eventType,severity,
      input.evidenceRef || null,JSON.stringify(input.details || {})]
  );
  return mapModel(r.rows[0]);
}

// No authenticated owner recovery flow reaches this module. A free-text actor
// is attribution, not approval. Permit containment only; never restore trust
// through this setter, and never clear an existing quarantine automatically.
export async function setModelTrustStatus(provider: string, model: string, status: ModelTrustStatus, actor = 'containment') {
  if (status !== 'degraded' && status !== 'quarantined') throw new Error('Trust recovery requires a separate verified human authorization.');
  if (typeof actor !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(actor)) throw new Error('Invalid containment actor.');
  const observed = await registerOrObserveModel({ provider, model });
  const r = await getPostgresPool().query(
    `WITH changed AS (
       UPDATE ai_model_trust_registry SET status=$2,metadata=metadata || $3::jsonb,updated_at=NOW()
       WHERE id=$1 AND (status<>'quarantined' OR $2='quarantined') RETURNING *
     ), logged AS (
       INSERT INTO ai_model_security_events(id,model_id,event_type,severity,details)
       SELECT $4,id,'runtime_anomaly','info',$5 FROM changed RETURNING model_id
     )
     SELECT changed.* FROM changed JOIN logged ON changed.id=logged.model_id`,
    [observed.id,status,JSON.stringify({lastStatusChangeActor:actor,lastStatusChangeAt:new Date().toISOString()}),
      `mse-${crypto.randomUUID()}`,JSON.stringify({action:'containment',status,actor})]
  );
  if (!r.rows[0]) throw new Error('Containment cannot clear a quarantine.');
  return mapModel(r.rows[0]);
}

export function modelCanRun(model: ModelTrustRecord | null) {
  return Boolean(model && (model.status === 'probation' || model.status === 'trusted')
    && Number.isSafeInteger(model.riskScore) && model.riskScore >= 0 && model.riskScore < 50
    && Number.isSafeInteger(model.violationCount) && model.violationCount >= 0 && model.violationCount < 3);
}

function mapModel(x: any): ModelTrustRecord {
  return {
    id: x.id,
    provider: x.provider,
    model: x.model,
    status: x.status,
    riskScore: Number(x.risk_score || 0),
    capabilityScore: Number(x.capability_score ?? 50),
    violationCount: Number(x.violation_count || 0),
    lastSeenAt: new Date(x.last_seen_at).toISOString(),
    metadata: x.metadata || {}
  };
}
