import { newId } from './new-id';
import { getPostgresPool } from './db/postgres';
import { getA2ARuntimeStatus } from './a2a-runtime';
import { aiOrchestrator } from './ai/orchestrator';
import { getProviderEndpointUrl } from './ai/registry';
import { completionFromEvidence, findProviderCompletionRejection } from './ai/completion';
import { getRepositoryFreeContributorPolicy, normalizeRepositoryProviderEndpoint } from './ai/repository-contributor-policy.mjs';
import { hasGithubAppWriteConfiguration } from './github-app-auth';
import { redactCredentials } from './credential-redaction';
import { MAX_GRAPH_NODES, MAX_LEGACY_MISSION_STEPS, normalizeAutopilotGraph } from './autopilot-graph';
import { listControlledAgents } from './governance/agent-control-plane';
import {
  missionRequestOutcome,
  evaluateAutopilotMissionAdmission,
  type AutopilotMissionActorType,
  type AutopilotMissionAdmission,
} from './autopilot-admission';

export type AutopilotMissionStatus =
  | 'queued'
  | 'planning'
  | 'executing'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'reconciliation-required';

export type AutopilotMissionStepStatus =
  | 'pending'
  | 'running'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'reconciliation-required';

export type AutopilotActionEffect = 'read-only' | 'reversible' | 'irreversible';

/** Shared bound for dispatch and persisted claim admission within one mission. */
export const MAX_PARALLEL_READ_STEPS = 2;

export type AutopilotStepVerification = {
  status: 'verified';
  verifierId: string;
  sourceUrl: string;
  verifiedAt: string;
  sourceSha256: string;
  executionSha256: string;
};

export type AutopilotMissionApproval = {
  approvedBy: string;
  approvedAt: string;
  evidenceRef?: string;
};

export type AutopilotExecutionTrace = {
  schemaVersion: 1;
  plannedAt: string;
  /** `model` was requested; `servedModel` is what the provider reported, absent when it reported none. */
  aiCeo: { provider: string; model: string; servedModel?: string };
  specialists: Array<{
    roleId: string;
    provider: string;
    model: string;
    servedModel?: string;
    findingSha256: string;
  }>;
  stepAuthorizations: Array<{
    stepId: string;
    capability: string;
    capabilityPolicyId: string;
    risk: 'low' | 'medium' | 'high' | 'critical';
    capabilityDecision: 'allow';
    geasPolicyVersion: string;
    geasDecision: 'allow';
    geasReasons: string[];
    evaluatedAt: string;
  }>;
};

export type AutopilotMissionStep = {
  id: string;
  capability: string;
  objective: string;
  effect: AutopilotActionEffect;
  dependsOn?: string[];
  status: AutopilotMissionStepStatus;
  idempotencyKey: string;
  evidenceRefs: string[];
  toolArguments?: Record<string, unknown>;
  attemptCount?: number;
  verification?: AutopilotStepVerification;
  approval?: AutopilotMissionApproval;
  startedAt?: string;
  completedAt?: string;
  error?: string;
};

/** What the owner found out about one step whose effect was unknown. A statement, not verification. */
export type AutopilotMissionReconciliation = {
  stepId: string;
  outcome: 'effect-confirmed' | 'effect-absent';
  evidenceRef: string;
  decidedBy: string;
  decidedAt: string;
  note?: string;
};

export type AutopilotMissionCloseout = {
  cancellation?: { requestedBy: string; requestedAt: string; reason: string };
  reconciliation?: AutopilotMissionReconciliation[];
  closedBy?: string;
  closedAt?: string;
};

/** A decision by someone outside the mission, bound to the digest of the report they read. */
export type AutopilotMissionReview = {
  reviewer: string;
  decision: 'accepted' | 'rejected';
  reportSha256: string;
  reviewedAt: string;
  note?: string;
};

export type AutopilotMission = {
  id: string;
  requester: string;
  idempotencyKey: string;
  title: string;
  objective: string;
  status: AutopilotMissionStatus;
  verificationState: 'not-started' | 'pending-external-evidence' | 'verified' | 'reconciliation-required';
  /** Absent on missions queued before admission decisions were recorded. */
  admission?: AutopilotMissionAdmission;
  executionTrace?: AutopilotExecutionTrace;
  closeout?: AutopilotMissionCloseout;
  reviews?: AutopilotMissionReview[];
  recoveryAttempts?: number;
  planningAttempts?: number;
  version: number;
  steps: AutopilotMissionStep[];
  evidenceRefs: string[];
  createdAt: string;
  updatedAt: string;
  nextRunAt?: string;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  lastError?: string;
};

export type AutopilotMissionPlanStep = Pick<
  AutopilotMissionStep,
  'id' | 'capability' | 'objective' | 'effect'
> & { dependsOn?: string[]; toolArguments?: Record<string, unknown> };

export interface AutopilotMissionStore {
  initialize(): Promise<void>;
  create(mission: AutopilotMission): Promise<AutopilotMission>;
  get(id: string): Promise<AutopilotMission | null>;
  list(requester: string | undefined, limit: number, allowAll?: boolean): Promise<AutopilotMission[]>;
  /** Server startup only. Page by immutable mission ID independently of activity order. */
  listReceiptPage?(limit: number, afterId: string | null): Promise<AutopilotMission[]>;
  /** Bounded fair rotation of quarantined missions. Absent means automatic retry is unsupported. */
  listReconciliationRequired?(limit: number): Promise<AutopilotMission[]>;
  findByIdempotencyKey?(requester: string, idempotencyKey: string): Promise<AutopilotMission | null>;
  save(mission: AutopilotMission, expectedVersion: number): Promise<AutopilotMission | null>;
  /** With missionIds, only those missions may be claimed; every other mission stays queued. */
  claimNext(workerId: string, leaseMs: number, now: string, missionIds?: readonly string[]): Promise<AutopilotMission | null>;
  renewLease(id: string, workerId: string, leaseMs: number, now: string): Promise<AutopilotMission | null>;
  recoverExpired(now: string): Promise<number>;
}

type AutopilotQueryResult = { rows: Array<Record<string, unknown>>; rowCount?: number | null };

class PostgresAutopilotMissionStore implements AutopilotMissionStore {
  async initialize(): Promise<void> {
    await getPostgresPool().query(`
      SELECT pg_advisory_xact_lock(hashtext('glorifier_autopilot_missions_schema_v1')::bigint);
      CREATE TABLE IF NOT EXISTS glorifier_autopilot_missions (
        id TEXT PRIMARY KEY,
        requester TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'queued', 'planning', 'executing', 'blocked',
          'completed', 'failed', 'cancelled', 'reconciliation-required'
        )),
        version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
        payload JSONB NOT NULL,
        next_run_at TIMESTAMPTZ,
        lease_owner TEXT,
        lease_expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        UNIQUE (requester, idempotency_key)
      );
      ALTER TABLE glorifier_autopilot_missions ADD COLUMN IF NOT EXISTS reconciliation_scan_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_glorifier_autopilot_missions_reconciliation_scan
        ON glorifier_autopilot_missions (reconciliation_scan_at ASC NULLS FIRST, updated_at ASC, id ASC)
        WHERE status = 'reconciliation-required';
      CREATE INDEX IF NOT EXISTS idx_glorifier_autopilot_missions_status_due
        ON glorifier_autopilot_missions(status, next_run_at, created_at);
      CREATE INDEX IF NOT EXISTS idx_glorifier_autopilot_missions_requester_updated
        ON glorifier_autopilot_missions(requester, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_glorifier_autopilot_missions_lease
        ON glorifier_autopilot_missions(status, lease_expires_at);
    `);
  }

  async create(mission: AutopilotMission): Promise<AutopilotMission> {
    const payload = JSON.stringify(mission);
    const inserted = await getPostgresPool().query(
      `INSERT INTO glorifier_autopilot_missions
        (id, requester, idempotency_key, status, version, payload, next_run_at,
         lease_owner, lease_expires_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::timestamptz,$8,$9::timestamptz,$10::timestamptz,$11::timestamptz)
       ON CONFLICT (requester, idempotency_key) DO NOTHING
       RETURNING payload`,
      [
        mission.id, mission.requester, mission.idempotencyKey, mission.status, mission.version,
        payload, mission.nextRunAt ?? null, mission.leaseOwner ?? null,
        mission.leaseExpiresAt ?? null, mission.createdAt, mission.updatedAt,
      ],
    );
    if (inserted.rows[0]?.payload) return parseMission(inserted.rows[0].payload);
    const existing = await getPostgresPool().query(
      'SELECT payload FROM glorifier_autopilot_missions WHERE requester = $1 AND idempotency_key = $2 LIMIT 1',
      [mission.requester, mission.idempotencyKey],
    );
    if (!existing.rows[0]?.payload) throw new Error('Mission idempotency conflict could not be reconciled.');
    return parseMission(existing.rows[0].payload);
  }

  async get(id: string): Promise<AutopilotMission | null> {
    const result = await getPostgresPool().query(
      'SELECT payload FROM glorifier_autopilot_missions WHERE id = $1 LIMIT 1',
      [id],
    );
    return result.rows[0]?.payload ? parseMission(result.rows[0].payload) : null;
  }

  async list(requester: string | undefined, limit: number, allowAll = false): Promise<AutopilotMission[]> {
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    if (!allowAll && (!requester || !requester.trim())) return [];
    const result = await getPostgresPool().query(
      allowAll
        ? 'SELECT payload FROM glorifier_autopilot_missions ORDER BY updated_at DESC LIMIT $1'
        : 'SELECT payload FROM glorifier_autopilot_missions WHERE requester = $1 ORDER BY updated_at DESC LIMIT $2',
      allowAll ? [boundedLimit] : [requester!.trim(), boundedLimit],
    );
    return result.rows
      .filter((row) => row.payload !== undefined && row.payload !== null)
      .map((row) => parseMission(row.payload));
  }

  async listReceiptPage(limit: number, afterId: string | null): Promise<AutopilotMission[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid receipt page size.');
    const result = await getPostgresPool().query(
      `SELECT id, payload FROM glorifier_autopilot_missions
       WHERE status IN ('completed', 'failed', 'cancelled')
         AND requester !~ '^github:[0-9]+$' AND jsonb_typeof(payload->'admission') = 'object'
         AND ($1::text IS NULL OR id > $1::text)
       ORDER BY id ASC LIMIT $2`,
      [afterId, limit],
    );
    return result.rows.map(row => {
      const mission = parseMission(row.payload);
      if (mission.id !== row.id) throw new Error('Stored receipt mission ID mismatch.');
      return mission;
    });
  }

  async listReconciliationRequired(limit: number): Promise<AutopilotMission[]> {
    const result = await getPostgresPool().query(
      `WITH selected AS (
         SELECT id
         FROM glorifier_autopilot_missions
         WHERE status = 'reconciliation-required'
         ORDER BY reconciliation_scan_at ASC NULLS FIRST, updated_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $1
       )
       UPDATE glorifier_autopilot_missions AS mission
       SET reconciliation_scan_at = statement_timestamp()
       FROM selected
       WHERE mission.id = selected.id AND mission.status = 'reconciliation-required'
       RETURNING mission.payload`,
      [Math.max(1, Math.min(100, Math.floor(limit)))],
    );
    return result.rows
      .filter((row) => row.payload !== undefined && row.payload !== null)
      .map((row) => parseMission(row.payload));
  }

  async findByIdempotencyKey(requester: string, idempotencyKey: string): Promise<AutopilotMission | null> {
    const result = await getPostgresPool().query(
      'SELECT payload FROM glorifier_autopilot_missions WHERE requester = $1 AND idempotency_key = $2 LIMIT 1',
      [requester.trim(), idempotencyKey],
    );
    return result.rows[0]?.payload ? parseMission(result.rows[0].payload) : null;
  }

  async save(mission: AutopilotMission, expectedVersion: number): Promise<AutopilotMission | null> {
    const next = { ...mission, version: expectedVersion + 1 };
    const result = await getPostgresPool().query(
      `UPDATE glorifier_autopilot_missions
       SET status = $3,
           version = version + 1,
           payload = $4::jsonb,
           next_run_at = $5::timestamptz,
           lease_owner = $6,
           lease_expires_at = $7::timestamptz,
           updated_at = $8::timestamptz,
           reconciliation_scan_at = CASE WHEN status = 'reconciliation-required' AND $3 = status
             THEN reconciliation_scan_at ELSE NULL END
       WHERE id = $1 AND version = $2
       RETURNING payload`,
      [
        mission.id, expectedVersion, next.status, JSON.stringify(next),
        next.nextRunAt ?? null, next.leaseOwner ?? null, next.leaseExpiresAt ?? null, next.updatedAt,
      ],
    );
    return result.rows[0]?.payload ? parseMission(result.rows[0].payload) : null;
  }

  async claimNext(workerId: string, leaseMs: number, now: string, missionIds?: readonly string[]): Promise<AutopilotMission | null> {
    const result = await getPostgresPool().query(
      `WITH candidate AS (
         SELECT id
         FROM glorifier_autopilot_missions
         WHERE status = 'queued'
           AND (next_run_at IS NULL OR next_run_at <= $3::timestamptz)
           AND (lease_expires_at IS NULL OR lease_expires_at <= $3::timestamptz)
           AND ($4::text[] IS NULL OR id = ANY($4::text[]))
         ORDER BY COALESCE(next_run_at, created_at), created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE glorifier_autopilot_missions AS mission
       SET status = CASE WHEN jsonb_typeof(payload->'steps') = 'array' THEN CASE WHEN jsonb_array_length(payload->'steps') > 0 THEN 'executing' ELSE 'planning' END ELSE 'planning' END,
           version = mission.version + 1,
           lease_owner = $1::text,
           lease_expires_at = $3::timestamptz + ($2::bigint * INTERVAL '1 millisecond'),
           updated_at = $3::timestamptz,
           payload = mission.payload || jsonb_build_object(
             'status', CASE WHEN jsonb_typeof(mission.payload->'steps') = 'array' AND jsonb_array_length(mission.payload->'steps') > 0 THEN 'executing' ELSE 'planning' END,
             'version', mission.version + 1,
             'leaseOwner', $1::text,
             'leaseExpiresAt', ($3::timestamptz + ($2::bigint * INTERVAL '1 millisecond')),
             'updatedAt', $3::timestamptz
           )
       WHERE mission.id = (SELECT id FROM candidate)
       RETURNING mission.payload`,
      [workerId, leaseMs, now, missionIds ?? null],
    );
    return result.rows[0]?.payload ? parseMission(result.rows[0].payload) : null;
  }

  async renewLease(id: string, workerId: string, leaseMs: number, now: string): Promise<AutopilotMission | null> {
    const result = await getPostgresPool().query(
      `UPDATE glorifier_autopilot_missions
       SET version = version + 1,
           lease_expires_at = $4::timestamptz + ($3::bigint * INTERVAL '1 millisecond'),
           updated_at = $4::timestamptz,
           payload = payload || jsonb_build_object(
             'version', version + 1,
             'leaseExpiresAt', $4::timestamptz + ($3::bigint * INTERVAL '1 millisecond'),
             'updatedAt', $4::timestamptz
           )
       WHERE id = $1 AND lease_owner = $2
         AND status IN ('planning', 'executing')
         AND lease_expires_at > $4::timestamptz
       RETURNING payload`,
      [id, workerId, leaseMs, now],
    );
    return result.rows[0]?.payload ? parseMission(result.rows[0].payload) : null;
  }

  async recoverExpired(now: string): Promise<number> {
    const result = await getPostgresPool().query(
      `UPDATE glorifier_autopilot_missions
       SET status = 'reconciliation-required',
           reconciliation_scan_at = NULL,
           version = version + 1,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = $1::timestamptz,
           payload = jsonb_set(
             jsonb_set(
               jsonb_set(
                 payload,
                 '{status}',
                 '"reconciliation-required"'::jsonb
               ),
               '{lastError}',
               to_jsonb('Expired execution lease; external side effects must be reconciled before any retry.'::text)
             ),
             '{steps}',
             COALESCE((
               SELECT jsonb_agg(
                 CASE WHEN step->>'status' = 'running'
                   THEN jsonb_set(step, '{status}', '"reconciliation-required"'::jsonb)
                   ELSE step
                 END
               )
               FROM jsonb_array_elements(COALESCE(payload->'steps', '[]'::jsonb)) AS step
             ), '[]'::jsonb)
           ) || jsonb_build_object(
             'version', version + 1,
             'leaseOwner', NULL,
             'leaseExpiresAt', NULL,
             'updatedAt', $1::timestamptz
           )
       WHERE status IN ('planning', 'executing')
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at <= $1::timestamptz
       RETURNING id`,
      [now],
    );
    return result.rowCount ?? result.rows.length;
  }
}

function parseMission(value: unknown): AutopilotMission {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== 'object') throw new Error('Stored Autopilot mission payload is invalid.');
  const mission = parsed as AutopilotMission;
  if (!mission.verificationState) {
    mission.verificationState = mission.status === 'completed' ? 'pending-external-evidence' : 'not-started';
  }
  if (!Number.isSafeInteger(mission.recoveryAttempts)) mission.recoveryAttempts = 0;
  if (!Number.isSafeInteger(mission.planningAttempts)) mission.planningAttempts = 0;
  mission.steps = Array.isArray(mission.steps) ? mission.steps.map(step => ({ ...step, attemptCount: Number.isSafeInteger(step.attemptCount) ? step.attemptCount : 0 })) : [];
  return mission;
}

const MAX_OBJECTIVE_LENGTH = 20_000;
const MAX_TITLE_LENGTH = 160;
const MAX_STEPS = MAX_LEGACY_MISSION_STEPS;
const MIN_LEASE_MS = 30_000;
const MAX_LEASE_MS = 30 * 60_000;

export class AutopilotMissionValidationError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'AutopilotMissionValidationError';
  }
}

function timestamp(value?: string): string {
  const candidate = value ?? new Date().toISOString();
  const dateParts = /^(\d{4})-(\d{2})-(\d{2})(?:T|$)/.exec(candidate);
  if (!dateParts) throw new AutopilotMissionValidationError('timestamp must be a valid ISO-8601 date.');
  const year = Number(dateParts[1]);
  const month = Number(dateParts[2]);
  const day = Number(dateParts[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!daysInMonth || day < 1 || day > daysInMonth || !Number.isFinite(Date.parse(candidate))) {
    throw new AutopilotMissionValidationError('timestamp must be a valid ISO-8601 date.');
  }
  return new Date(candidate).toISOString();
}

function requireNonEmpty(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new AutopilotMissionValidationError(`${field} must be a non-empty string.`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new AutopilotMissionValidationError(`${field} must not exceed ${maxLength} characters.`);
  return normalized;
}

function validateLease(leaseMs: number): void {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < MIN_LEASE_MS || leaseMs > MAX_LEASE_MS) {
    throw new Error(`leaseMs must be between ${MIN_LEASE_MS} and ${MAX_LEASE_MS} milliseconds.`);
  }
}

async function saveMission(
  store: AutopilotMissionStore,
  current: AutopilotMission,
  patch: Partial<AutopilotMission>,
  now: string,
): Promise<AutopilotMission> {
  const next = { ...current, ...patch, id: current.id, requester: current.requester, idempotencyKey: current.idempotencyKey, createdAt: current.createdAt, updatedAt: timestamp(now) };
  const saved = await store.save(next, current.version);
  if (!saved) throw new Error(`Autopilot mission ${current.id} changed concurrently; reload before retrying.`);
  return saved;
}

export type AutopilotMissionInput = {
  requester: string;
  idempotencyKey: string;
  objective: string;
  title?: string;
  nextRunAt?: string;
  now?: string;
  /** Who is asking. An unstated actor is recorded as the system, never as a person. */
  actorType?: AutopilotMissionActorType;
};

export async function createAutopilotMission(
  store: AutopilotMissionStore,
  input: AutopilotMissionInput,
): Promise<AutopilotMission> {
  return (await admitAutopilotMission(store, input)).mission;
}

/**
 * Admit a mission by policy and store it once per requester and key. A faithful replay returns the
 * stored mission; a key reused for other work is refused, so the new objective is never dropped.
 */
export async function admitAutopilotMission(
  store: AutopilotMissionStore,
  input: AutopilotMissionInput,
): Promise<{ mission: AutopilotMission; created: boolean }> {
  const requester = requireNonEmpty(input.requester, 'requester', 256);
  const idempotencyKey = requireNonEmpty(input.idempotencyKey, 'idempotencyKey', 128);
  const objective = requireNonEmpty(input.objective, 'objective', MAX_OBJECTIVE_LENGTH);
  const title = input.title === undefined
    ? objective.slice(0, MAX_TITLE_LENGTH)
    : requireNonEmpty(input.title, 'title', MAX_TITLE_LENGTH);
  const createdAt = timestamp(input.now);
  const nextRunAt = input.nextRunAt ? timestamp(input.nextRunAt) : undefined;
  const mission: AutopilotMission = {
    id: newId('mission'),
    requester,
    idempotencyKey,
    title,
    objective,
    status: 'queued',
    verificationState: 'not-started',
    admission: evaluateAutopilotMissionAdmission({
      actorType: input.actorType ?? 'system',
      admittedBy: requester,
      evaluatedAt: createdAt,
    }),
    version: 1,
    steps: [],
    evidenceRefs: [],
    createdAt,
    updatedAt: createdAt,
    ...(nextRunAt ? { nextRunAt } : {}),
  };
  const stored = await store.create(mission);
  return { mission: stored, created: missionRequestOutcome(stored, mission) === 'created' };
}

export async function getAutopilotMission(
  store: AutopilotMissionStore,
  id: string,
  requester?: string,
  allowAll = false,
): Promise<AutopilotMission | null> {
  const normalizedId = id.trim();
  if (!normalizedId || normalizedId.length > 256) return null;
  if (!allowAll && (!requester || !requester.trim())) return null;
  const mission = await store.get(normalizedId);
  if (!mission || (!allowAll && mission.requester !== requester!.trim())) return null;
  return mission;
}

export async function listAutopilotMissions(
  store: AutopilotMissionStore,
  requester?: string,
  limit = 50,
  allowAll = false,
): Promise<AutopilotMission[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be an integer between 1 and 100.');
  if (!allowAll && (!requester || !requester.trim())) return [];
  return store.list(requester?.trim(), limit, allowAll);
}

export async function renewAutopilotMissionLease(
  store: AutopilotMissionStore,
  missionId: string,
  workerId: string,
  leaseMs = 5 * 60_000,
  now = new Date().toISOString(),
): Promise<AutopilotMission | null> {
  const id = requireNonEmpty(missionId, 'mission id', 256);
  const worker = requireNonEmpty(workerId, 'workerId', 256);
  validateLease(leaseMs);
  return store.renewLease(id, worker, leaseMs, timestamp(now));
}

export async function recordAutopilotMissionFailure(
  store: AutopilotMissionStore,
  missionId: string,
  workerId: string,
  error: unknown,
  now = new Date().toISOString(),
): Promise<AutopilotMission | null> {
  const id = requireNonEmpty(missionId, 'mission id', 256);
  const worker = requireNonEmpty(workerId, 'workerId', 256);
  const currentTime = timestamp(now);
  const mission = await store.get(id);
  if (!mission || mission.leaseOwner !== worker || !mission.leaseExpiresAt ||
      Date.parse(mission.leaseExpiresAt) <= Date.parse(currentTime) ||
      !['planning', 'executing'].includes(mission.status)) return null;

  const rawMessage = error instanceof Error ? error.message : String(error || 'unknown execution failure');
  // Limit processing of untrusted error text.
  const safeMessage = redactCredentials(rawMessage.slice(0, 16_000)).slice(0, 2_000);

  // An incomplete or unproven provider response means inference already ran; replaying it
  // would dispatch more inference, so such a failure is terminal for planning and execution.
  const completionRejected = findProviderCompletionRejection(error) !== undefined;

  if (mission.status === 'planning' && mission.steps.length === 0) {
    const planningAttempts = (mission.planningAttempts ?? 0) + 1;
    const retryAllowed = planningAttempts < 2 && !completionRejected;
    const nextRunAt = retryAllowed
      ? new Date(Date.parse(currentTime) + 60_000).toISOString()
      : undefined;
    return saveMission(store, mission, {
      status: retryAllowed ? 'queued' : 'blocked',
      planningAttempts,
      ...(nextRunAt ? { nextRunAt } : { nextRunAt: undefined }),
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      lastError: `Planning attempt ${planningAttempts} failed: ${safeMessage}`,
    }, currentTime);
  }

  const steps = mission.steps.map(step => step.status === 'running'
    ? { ...step, status: 'reconciliation-required' as const, error: safeMessage }
    : step);
  // Interrupted steps keep their reconciliation status, but a completion rejection blocks
  // the mission so lease recovery (which only requeues reconciliation-required missions)
  // never replays the analysis.
  return saveMission(store, mission, {
    status: completionRejected ? 'blocked' : 'reconciliation-required',
    verificationState: 'reconciliation-required',
    steps,
    leaseOwner: undefined,
    leaseExpiresAt: undefined,
    lastError: safeMessage,
  }, currentTime);
}

export async function claimNextAutopilotMission(
  store: AutopilotMissionStore,
  workerId: string,
  leaseMs = 5 * 60_000,
  now = new Date().toISOString(),
  missionIds?: readonly string[],
): Promise<AutopilotMission | null> {
  const worker = requireNonEmpty(workerId, 'workerId', 256);
  validateLease(leaseMs);
  if (missionIds?.length === 0) return null;
  return store.claimNext(worker, leaseMs, timestamp(now), missionIds);
}

function validateAutopilotExecutionTrace(
  trace: AutopilotExecutionTrace,
  steps: AutopilotMissionStep[],
  currentTime: string,
): void {
  if (!trace || trace.schemaVersion !== 1 || !Array.isArray(trace.specialists) ||
      trace.specialists.length < 1 || trace.specialists.length > 16 ||
      !Array.isArray(trace.stepAuthorizations) || trace.stepAuthorizations.length !== steps.length) {
    throw new Error('Autopilot execution trace is incomplete or invalid.');
  }

  const plannedAt = timestamp(trace.plannedAt);
  if (Date.parse(plannedAt) > Date.parse(currentTime)) {
    throw new Error('Autopilot execution trace cannot be timestamped in the future.');
  }
  requireNonEmpty(trace.aiCeo?.provider, 'AI CEO provider', 128);
  requireNonEmpty(trace.aiCeo?.model, 'AI CEO model', 256);

  for (const specialist of trace.specialists) {
    requireNonEmpty(specialist.roleId, 'specialist role', 128);
    requireNonEmpty(specialist.provider, 'specialist provider', 128);
    requireNonEmpty(specialist.model, 'specialist model', 256);
    if (!/^[a-f0-9]{64}$/.test(specialist.findingSha256)) {
      throw new Error('Autopilot execution trace contains an invalid specialist finding digest.');
    }
  }

  const expectedSteps = new Map(steps.map(step => [step.id, step.capability]));
  const observedSteps = new Set<string>();
  for (const authorization of trace.stepAuthorizations) {
    const stepId = requireNonEmpty(authorization.stepId, 'authorized step id', 128);
    const capability = requireNonEmpty(authorization.capability, 'authorized capability', 128);
    if (authorization.capabilityDecision !== 'allow' || authorization.geasDecision !== 'allow') {
      throw new Error('only allowed capability and GEAS decisions can be persisted');
    }
    if (observedSteps.has(stepId) || expectedSteps.get(stepId) !== capability) {
      throw new Error('Autopilot execution trace does not exactly match the planned steps.');
    }
    observedSteps.add(stepId);
    requireNonEmpty(authorization.capabilityPolicyId, 'capability policy id', 128);
    requireNonEmpty(authorization.geasPolicyVersion, 'GEAS policy version', 64);
    if (!['low', 'medium', 'high', 'critical'].includes(authorization.risk) ||
        !Array.isArray(authorization.geasReasons) || authorization.geasReasons.length < 1 ||
        authorization.geasReasons.length > 10 ||
        authorization.geasReasons.some(reason => typeof reason !== 'string' || !reason.trim() || reason.length > 300)) {
      throw new Error('Autopilot execution trace contains invalid policy decision metadata.');
    }
    const evaluatedAt = timestamp(authorization.evaluatedAt);
    if (Date.parse(evaluatedAt) < Date.parse(plannedAt) || Date.parse(evaluatedAt) > Date.parse(currentTime)) {
      throw new Error('Autopilot authorization evidence must be evaluated between planning and persistence.');
    }
  }
  if (observedSteps.size !== expectedSteps.size) {
    throw new Error('Autopilot execution trace must authorize every planned step exactly once.');
  }
}

export async function recordAutopilotMissionPlan(
  store: AutopilotMissionStore,
  missionId: string,
  expectedVersion: number,
  workerId: string,
  plan: AutopilotMissionPlanStep[],
  now = new Date().toISOString(),
  executionTrace?: AutopilotExecutionTrace,
): Promise<AutopilotMission> {
  const worker = requireNonEmpty(workerId, 'workerId', 256);
  const currentTime = timestamp(now);
  if (!Array.isArray(plan) || plan.length < 1 || plan.length > MAX_STEPS) {
    throw new Error(`mission plan must contain between 1 and ${MAX_STEPS} steps.`);
  }
  const hasExplicitDependencies = plan.some((step) => step.dependsOn !== undefined);
  if (hasExplicitDependencies && plan.length > MAX_GRAPH_NODES) {
    throw new Error(`New dependency graphs are limited to ${MAX_GRAPH_NODES} steps; legacy sequential missions may contain up to ${MAX_STEPS} steps.`);
  }
  const normalizedPlan = normalizeAutopilotGraph(
    plan,
    hasExplicitDependencies ? MAX_GRAPH_NODES : MAX_STEPS,
  );
  const ids = new Set<string>();
  const steps: AutopilotMissionStep[] = normalizedPlan.map((step) => {
    const id = requireNonEmpty(step.id, 'step id', 128);
    const capability = requireNonEmpty(step.capability, 'step capability', 128);
    const objective = requireNonEmpty(step.objective, 'step objective', MAX_OBJECTIVE_LENGTH);
    if (ids.has(id)) throw new Error('step identifiers must be unique.');
    ids.add(id);
    if (!['read-only', 'reversible', 'irreversible'].includes(step.effect)) throw new Error('step effect must be read-only, reversible, or irreversible.');
    if (step.toolArguments !== undefined) {
      if (!step.toolArguments || typeof step.toolArguments !== 'object' || Array.isArray(step.toolArguments) ||
          JSON.stringify(step.toolArguments).length > 64_000) {
        throw new Error('step tool arguments must be a bounded JSON object.');
      }
    }
    return {
      id,
      capability,
      objective,
      effect: step.effect,
      dependsOn: [...step.dependsOn],
      status: 'pending',
      ...(step.toolArguments ? { toolArguments: structuredClone(step.toolArguments) } : {}),
      attemptCount: 0,
      idempotencyKey: `mission:${missionId}:step:${id}`,
      evidenceRefs: [],
    };
  });
  if (executionTrace) validateAutopilotExecutionTrace(executionTrace, steps, currentTime);
  const mission = await store.get(requireNonEmpty(missionId, 'mission id', 256));
  if (!mission) throw new Error('Autopilot mission not found.');
  if (mission.version !== expectedVersion) throw new Error(`Autopilot mission ${missionId} changed concurrently; reload before retrying.`);
  if (mission.status !== 'planning' || !mission.leaseOwner || !mission.leaseExpiresAt) {
    throw new Error('mission must hold an active planning lease before a plan can be recorded.');
  }
  if (mission.leaseOwner !== worker || Date.parse(mission.leaseExpiresAt) <= Date.parse(currentTime)) {
    throw new Error('worker does not hold an active mission lease.');
  }
  if (mission.steps.length > 0) throw new Error('mission plan is already recorded.');
  return saveMission(store, mission, {
    status: 'executing',
    steps,
    ...(executionTrace ? { executionTrace: structuredClone(executionTrace) } : {}),
    lastError: undefined,
  }, currentTime);
}

export async function claimAutopilotMissionStep(
  store: AutopilotMissionStore,
  missionId: string,
  stepId: string,
  workerId: string,
  approval?: AutopilotMissionApproval,
  now = new Date().toISOString(),
): Promise<{ claimed: boolean; reason?: string; mission: AutopilotMission }> {
  const mission = await store.get(requireNonEmpty(missionId, 'mission id', 256));
  if (!mission) throw new Error('Autopilot mission not found.');
  const worker = requireNonEmpty(workerId, 'workerId', 256);
  const currentTime = timestamp(now);
  if (mission.status !== 'executing') throw new Error('mission is not in an executable state.');
  if (mission.leaseOwner !== worker || !mission.leaseExpiresAt || Date.parse(mission.leaseExpiresAt) <= Date.parse(currentTime)) {
    throw new Error('worker does not hold an active mission lease.');
  }
  const index = mission.steps.findIndex((step) => step.id === stepId);
  if (index < 0) throw new Error('Autopilot mission step not found.');
  const step = mission.steps[index];
  if (step.status !== 'pending') throw new Error('mission step is not pending and cannot be replayed.');
  const graph = normalizeAutopilotGraph(mission.steps, MAX_STEPS);
  const graphStep = graph.find((entry) => entry.id === step.id);
  if (!graphStep) throw new Error('Autopilot mission step is missing from its validated dependency graph.');
  const unresolvedDependencies = graphStep.dependsOn.filter((dependency) => {
    const prerequisite = mission.steps.find((entry) => entry.id === dependency);
    return prerequisite?.status !== 'completed' || prerequisite.verification?.status !== 'verified';
  });
  if (unresolvedDependencies.length > 0) {
    return { claimed: false, reason: 'dependencies-not-completed', mission };
  }
  if (step.effect === 'irreversible') {
    const approver = approval && typeof approval.approvedBy === 'string' ? approval.approvedBy.trim() : '';
    if (!approver || !approval?.approvedAt || !Number.isFinite(Date.parse(approval.approvedAt)) ||
        Date.parse(approval.approvedAt) > Date.parse(currentTime)) {
      return { claimed: false, reason: 'human-approval-required', mission };
    }
    // An irreversible step needs a human approver. The lease holder, the AI CEO requester
    // identity and any registered control-plane agent (matched without regard to case) cannot approve it.
    const normalizedApprover = approver.toLowerCase();
    if (normalizedApprover === worker.toLowerCase() ||
        normalizedApprover === AUTOPILOT_ANALYSIS_REQUESTER ||
        listControlledAgents().some((agent) => agent.agentId.toLowerCase() === normalizedApprover)) {
      return { claimed: false, reason: 'self-approval-denied', mission };
    }
  }
  // Enforce the dispatch invariant again at the durable claim boundary. This
  // snapshot is also the version used by saveMission's compare-and-swap, so a
  // competing claim cannot commit a decision made against a stale running set.
  const running = mission.steps.filter((entry) => entry.status === 'running');
  if (running.some((entry) => entry.effect !== 'read-only') ||
      (step.effect !== 'read-only' && running.length > 0)) {
    return { claimed: false, reason: 'exclusive-step-required', mission };
  }
  if (step.effect === 'read-only' && running.length >= MAX_PARALLEL_READ_STEPS) {
    return { claimed: false, reason: 'read-only-capacity-reached', mission };
  }
  const updatedSteps = mission.steps.map((entry, position) => position === index
    ? {
        ...entry,
        status: 'running' as const,
        attemptCount: (entry.attemptCount ?? 0) + 1,
        startedAt: currentTime,
        ...(approval ? { approval: { ...approval, approvedBy: approval.approvedBy.trim(), approvedAt: timestamp(approval.approvedAt) } } : {}),
      }
    : entry);
  const saved = await saveMission(store, mission, { steps: updatedSteps }, currentTime);
  return { claimed: true, mission: saved };
}


function isTrustedGithubEvidenceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      url.origin === 'https://api.github.com' &&
      (url.pathname === '/repos/GLORIFIER7/GLORIFIER' ||
        url.pathname.startsWith('/repos/GLORIFIER7/GLORIFIER/'));
  } catch {
    return false;
  }
}

export async function completeAutopilotMissionStep(
  store: AutopilotMissionStore,
  missionId: string,
  stepId: string,
  expectedVersion: number,
  workerId: string,
  evidenceRefs: string[],
  now = new Date().toISOString(),
  verification?: AutopilotStepVerification,
): Promise<AutopilotMission> {
  const worker = requireNonEmpty(workerId, 'workerId', 256);
  const currentTime = timestamp(now);
  if (!Array.isArray(evidenceRefs) || evidenceRefs.length < 1) throw new Error('completed mission steps require at least one evidence reference.');
  const refs = evidenceRefs.map((ref) => requireNonEmpty(ref, 'evidence reference', 2048));
  if (verification && (verification.status !== 'verified' || verification.verifierId !== 'github-rest-source-readback-v1' ||
      !isTrustedGithubEvidenceUrl(verification.sourceUrl) || !Number.isFinite(Date.parse(verification.verifiedAt)) ||
      Date.parse(verification.verifiedAt) > Date.parse(currentTime) ||
      !/^[a-f0-9]{64}$/.test(verification.sourceSha256) || !/^[a-f0-9]{64}$/.test(verification.executionSha256) ||
      verification.sourceSha256 !== verification.executionSha256)) {
    throw new Error('mission step verification evidence is invalid.');
  }
  const mission = await store.get(requireNonEmpty(missionId, 'mission id', 256));
  if (!mission) throw new Error('Autopilot mission not found.');
  if (mission.version !== expectedVersion) throw new Error(`Autopilot mission ${missionId} changed concurrently; reload before retrying.`);
  if (mission.status !== 'executing' || mission.leaseOwner !== worker || !mission.leaseExpiresAt || Date.parse(mission.leaseExpiresAt) <= Date.parse(currentTime)) {
    throw new Error('worker does not hold an active mission lease.');
  }
  const index = mission.steps.findIndex((step) => step.id === stepId);
  if (index < 0) throw new Error('Autopilot mission step not found.');
  const step = mission.steps[index];
  if (step.status !== 'running') throw new Error('only a running mission step can be completed.');
  if (step.effect === 'irreversible' && !step.approval) throw new Error('irreversible mission step is missing recorded human approval.');
  const updatedSteps = mission.steps.map((entry, position) => position === index
    ? { ...entry, status: 'completed' as const, completedAt: currentTime, evidenceRefs: [...new Set(refs)], ...(verification ? { verification } : {}) }
    : entry);
  const allCompleted = updatedSteps.every((entry) => entry.status === 'completed');
  return saveMission(store, mission, {
    steps: updatedSteps,
    evidenceRefs: [...new Set([...mission.evidenceRefs, ...refs])],
    status: allCompleted ? 'completed' : 'executing',
    verificationState: allCompleted
      ? (updatedSteps.every(entry => entry.verification?.status === 'verified') ? 'verified' : 'pending-external-evidence')
      : mission.verificationState,
    ...(allCompleted ? { leaseOwner: undefined, leaseExpiresAt: undefined } : {}),
  }, currentTime);
}

/** Requester and per-attempt key of the A2A analysis task dispatched for a mission step. */
export const AUTOPILOT_ANALYSIS_REQUESTER = 'ai-ceo';
export const autopilotAnalysisIdempotencyKey = (stepIdempotencyKey: string, attempt: number): string =>
  `${stepIdempotencyKey}:attempt:${attempt}`;

/** A durable A2A analysis record, as far as recovery needs it. */
export type AutopilotAnalysisRecord = { id?: string; status?: string; result?: unknown };

/** Reads the durable A2A task for one analysis attempt, or null when none was recorded. */
export type AutopilotAnalysisLookup = (requesterAgentId: string, idempotencyKey: string) => Promise<AutopilotAnalysisRecord | null>;

/**
 * Atomically cancels a still-queued analysis task and returns its durable state afterwards
 * (canceled, or whatever state won the race, such as running), or null when not found.
 */
export type AutopilotAnalysisCancel = (requesterAgentId: string, taskId: string) => Promise<AutopilotAnalysisRecord | null>;

/** A2A task states after which the attempt can no longer dispatch or record anything new. */
const SETTLED_ANALYSIS_STATUSES = new Set(['completed', 'failed', 'canceled']);

const lookupDurableAnalysis: AutopilotAnalysisLookup = async (requesterAgentId, idempotencyKey) => {
  const { getA2ATaskForIdempotencyKeyForProtocol } = await import('./a2a-runtime');
  return getA2ATaskForIdempotencyKeyForProtocol(requesterAgentId, idempotencyKey);
};

const cancelQueuedDurableAnalysis: AutopilotAnalysisCancel = async (requesterAgentId, taskId) => {
  const { cancelA2ATaskForRequesterProtocol } = await import('./a2a-runtime');
  // The runtime reports the durable task after the cancel attempt (canceled, or whatever
  // state won the race); recovery only needs that task's record.
  const outcome = await cancelA2ATaskForRequesterProtocol(taskId, requesterAgentId);
  return outcome?.task ?? null;
};

/**
 * Reconcile the last analysis attempt of every interrupted step against its durable A2A
 * record. A recorded completion rejection on any step means inference already ran (the
 * worker may have lost its lease before blocking the mission). An analysis that was queued
 * but never claimed is canceled atomically, so it can no longer dispatch. A failed lookup,
 * or an attempt still in flight, means a rejection cannot be ruled out. Every step is
 * checked, so an inconclusive step never hides a rejection recorded on another.
 */
async function reconcileInterruptedAnalyses(
  mission: AutopilotMission,
  lookup: AutopilotAnalysisLookup,
  cancelQueued: AutopilotAnalysisCancel,
): Promise<'clear' | 'rejected' | 'unverifiable'> {
  let inconclusive = false;
  for (const step of mission.steps) {
    if (step.status !== 'reconciliation-required' || !step.attemptCount) continue;
    try {
      let prior = await lookup(AUTOPILOT_ANALYSIS_REQUESTER, autopilotAnalysisIdempotencyKey(step.idempotencyKey, step.attemptCount));
      if (!prior) continue;
      if (prior.status === 'queued' && prior.id) {
        prior = (await cancelQueued(AUTOPILOT_ANALYSIS_REQUESTER, prior.id)) ?? prior;
      }
      const evidence = completionFromEvidence(prior.result);
      if (evidence && evidence.status !== 'complete') return 'rejected';
      if (!prior.status || !SETTLED_ANALYSIS_STATUSES.has(prior.status)) inconclusive = true;
    } catch (error) {
      console.warn('[Autopilot] analysis reconciliation failed; the mission stays quarantined:', {
        missionId: mission.id,
        stepId: step.id,
        error: error instanceof Error ? error.message : String(error),
      });
      inconclusive = true;
    }
  }
  return inconclusive ? 'unverifiable' : 'clear';
}

export async function recoverAutopilotMissions(store: AutopilotMissionStore, now = new Date().toISOString()): Promise<number> {
  return store.recoverExpired(timestamp(now));
}

/**
 * Reconcile leases first. Only a known, idempotent, read-only GitHub adapter
 * step can be retried, and only once. Unknown/legacy/write steps stay quarantined.
 */
export async function recoverAutopilotMissionsWithSafeRetry(
  store: AutopilotMissionStore,
  now = new Date().toISOString(),
  lookupAnalysis: AutopilotAnalysisLookup = lookupDurableAnalysis,
  cancelQueuedAnalysis: AutopilotAnalysisCancel = cancelQueuedDurableAnalysis,
): Promise<{ quarantined: number; requeued: number }> {
  const currentTime = timestamp(now);
  const quarantined = await store.recoverExpired(currentTime);
  const { isSupportedGithubCapability } = await import('./autopilot-execution-fabric');
  // The scan marker rotates even nonretryable quarantines to the end of the bounded
  // selection, durably across restarts. This is scheduling metadata, not an execution
  // reservation or authority to replay. A store without this capability (for example the
  // requester-scoped Worker, whose writes require an active lease) stays quarantined.
  // Never fall back to an unscoped cross-requester list.
  if (!store.listReconciliationRequired) return { quarantined, requeued: 0 };
  const missions = await store.listReconciliationRequired(100);
  let requeued = 0;

  for (const mission of missions) {
    if (mission.status !== 'reconciliation-required' || mission.steps.length === 0) continue;
    const uncertain = mission.steps.filter(step => step.status === 'reconciliation-required' || step.status === 'pending');
    if (uncertain.length === 0) continue;
    // A recorded completion rejection is terminal whatever the retry rules say, so it is
    // resolved first; without proof that none exists, the mission stays quarantined.
    const analyses = await reconcileInterruptedAnalyses(mission, lookupAnalysis, cancelQueuedAnalysis);
    if (analyses === 'unverifiable') continue;
    if (analyses === 'rejected') {
      await store.save({
        ...mission,
        status: 'blocked',
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        nextRunAt: undefined,
        updatedAt: currentTime,
        lastError: 'Recovery found a provider response rejected as not proven complete for an interrupted analysis; inference already ran, so the mission is blocked instead of replayed.',
      }, mission.version);
      continue;
    }

    const safeToRetry = mission.steps.every(step => {
      if (step.effect !== 'read-only' || !isSupportedGithubCapability(step.capability)) return false;
      if (step.status === 'completed') return step.verification?.status === 'verified';
      return (step.status === 'pending' || step.status === 'reconciliation-required') &&
        (step.attemptCount ?? 0) < 2;
    });
    if (!safeToRetry) continue;

    const steps = mission.steps.map(step => step.status === 'reconciliation-required'
      ? { ...step, status: 'pending' as const, error: undefined }
      : step);
    const next: AutopilotMission = {
      ...mission,
      status: 'queued',
      verificationState: 'pending-external-evidence',
      steps,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      nextRunAt: currentTime,
      updatedAt: currentTime,
      recoveryAttempts: (mission.recoveryAttempts ?? 0) + 1,
      lastError: 'Recovered after an expired lease; only idempotent read-only GitHub steps were requeued (bounded retry).',
    };
    const saved = await store.save(next, mission.version);
    if (saved) requeued += 1;
  }
  return { quarantined, requeued };
}

export async function initializeAutopilotMissionControl(storeOverride?: AutopilotMissionStore): Promise<boolean> {
  autopilotStore = null;
  autopilotPersistenceMode = 'uninitialized';
  if (!storeOverride && !process.env.DATABASE_URL) {
    autopilotPersistenceMode = 'unavailable';
    return false;
  }
  const store = storeOverride ?? new PostgresAutopilotMissionStore();
  await store.initialize();
  const recovered = await recoverAutopilotMissionsWithSafeRetry(store);
  autopilotStore = store;
  autopilotPersistenceMode = storeOverride ? 'injected' : 'postgres';
  if (recovered.quarantined > 0 || recovered.requeued > 0) {
    console.warn(`[Autopilot] lease recovery: quarantined=${recovered.quarantined}, bounded-read-only-requeued=${recovered.requeued}; all other work remains quarantined.`);
  }
  return true;
}

let autopilotStore: AutopilotMissionStore | null = null;
let autopilotPersistenceMode: 'uninitialized' | 'unavailable' | 'postgres' | 'injected' = 'uninitialized';

export function getAutopilotMissionStore(): AutopilotMissionStore | null {
  return autopilotStore;
}

export function getAutopilotMissionControlStatus(options: {
  env?: Record<string, string | undefined>;
  configuredProviders?: Array<{ id: string; status: string; models: string[] }>;
  now?: string;
} = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date().toISOString();
  const configuredProviders = options.configuredProviders ?? aiOrchestrator.registry();
  const a2aRuntime = getA2ARuntimeStatus();
  const repositoryPolicy = getRepositoryFreeContributorPolicy({
    env,
    configuredProviders: configuredProviders as unknown as never[],
    now,
  });
  const endpointMatchedProviders = repositoryPolicy.eligibleProviders.filter(provider => {
    const configuredEndpoint = getProviderEndpointUrl(provider.providerId) || '';
    return normalizeRepositoryProviderEndpoint(provider.providerId, configuredEndpoint) === provider.endpointUrl;
  });
  const inferenceAuthorized = repositoryPolicy.authorized && endpointMatchedProviders.length > 0;
  const persistentExecutionReady = autopilotStore !== null && Boolean(process.env.DATABASE_URL)
    && Boolean(String(process.env.GLORIFIER_A2A_SIGNING_SECRET || '').trim())
    && a2aRuntime.durable && inferenceAuthorized;
  const writeCredentialConfigured = hasGithubAppWriteConfiguration(env);
  return {
    mode: autopilotPersistenceMode,
    closeoutAvailable: true,
    available: autopilotStore !== null,
    durable: autopilotPersistenceMode === 'postgres',
    missionQueue: autopilotStore !== null,
    missionPersistence: autopilotStore ? 'available' : 'unavailable',
    autonomousPlanningEnabled: persistentExecutionReady,
    autonomousStepExecutionEnabled: persistentExecutionReady,
    a2aPersistenceMode: a2aRuntime.mode,
    a2aDurableReady: a2aRuntime.durable,
    a2aInitializationFailure: a2aRuntime.lastFailure,
    readOnlyToolExecutionEnabled: autopilotStore !== null,
    writeToolExecutionEnabled: writeCredentialConfigured,
    writeCredentialConfigured,
    writeCredentialPermissionVerification: 'not-verified-until-github-write-and-readback',
    repositoryWriteScope: 'isolated-autopilot-branches-only',
    automaticPullRequestMergeEnabled: false,
    automaticProductionDeploymentEnabled: false,
    independentOutcomeVerificationEnabled: false,
    githubSourceReadbackVerificationEnabled: autopilotStore !== null,
    boundedReadOnlyRetryEnabled: autopilotStore !== null,
    eventDrivenTriggersEnabled: false,
    providerInferenceEnabled: inferenceAuthorized,
    repositoryFreeContributorCount: endpointMatchedProviders.length,
    automaticReplay: false,
    expiredExecutionPolicy: 'reconciliation-required',
    approvalBoundary: 'irreversible-actions-require-recorded-human-approval',
    implementedCapabilities: [
      'durable-mission-records',
      'requester-scoped-access',
      'idempotent-mission-creation',
      'version-checked-state-transitions',
      'leased-mission-claims',
      'long-running-mission-lease-heartbeat',
      'immediate-planning-and-execution-failure-persistence',
      'evidence-required-completion',
      'crash-reconciliation-without-replay',
      'provider-backed-read-only-mission-planning',
      'specialist-council-review',
      'geas-and-capability-gated-a2a-analysis-dispatch',
      'bounded-github-read-tool-execution',
      'optional-branch-scoped-repository-mutations',
      'preflight-source-hash-checked-file-updates',
      'draft-pull-request-creation-without-auto-merge',
      'fresh-github-rest-readback-for-each-mutation',
      'github-source-readback-verification',
      'bounded-idempotent-read-only-recovery',
      'policy-recorded-mission-admission',
      'owner-cancellation-without-false-claims',
      'owner-reconciliation-with-evidence-references',
      'durable-mission-receipts',
      'digest-bound-independent-review',
      'staged-final-report',
    ],
    remainingCapabilities: [
      'event-driven-triggers',
      'write-capable-external-action-adapters',
      'independent-verification-from-a-separate-trust-domain',
    ],
  };
}

export async function recoverAutopilotMissionsIfAvailable(now = new Date().toISOString()): Promise<number> {
  if (!autopilotStore) return 0;
  const result = await recoverAutopilotMissionsWithSafeRetry(autopilotStore, now);
  return result.quarantined;
}
