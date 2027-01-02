import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { applySchema } from './db/schema-setup';
import { getPostgresPool } from './db/postgres';
import { decideConnectionApprovalAtomically, persistConnectionApprovalAtomically, createMemoizedAsyncInitializer, type ConnectionApprovalDecision } from './connection-approval';

const CONNECTION_AUTH_TYPES = ['oauth2', 'oidc', 'api_key', 'service_account', 'webhook', 'public'] as const;
const CONNECTION_STATUSES = ['discovered', 'pending_authorization', 'authorized', 'degraded', 'revoked', 'expired', 'disabled'] as const;
const CONNECTION_RISKS = ['low', 'medium', 'high', 'critical'] as const;
export type ConnectionAuthType = typeof CONNECTION_AUTH_TYPES[number];
export type ConnectionStatus = typeof CONNECTION_STATUSES[number];
export type ConnectionRisk = typeof CONNECTION_RISKS[number];

export interface ConnectionRecord {
  id: string;
  provider: string;
  displayName: string;
  authType: ConnectionAuthType;
  status: ConnectionStatus;
  scopes: string[];
  risk: ConnectionRisk;
  accountRef?: string | null;
  expiresAt?: string | null;
  lastVerifiedAt?: string | null;
  requiresHumanApproval: boolean;
  metadata: Record<string, unknown>;
}

const initializeConnectionRegistryOnce = createMemoizedAsyncInitializer(async () => {
  const db = getPostgresPool();
  await applySchema(db, `
    CREATE TABLE IF NOT EXISTS connection_registry (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      display_name TEXT NOT NULL,
      auth_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'discovered',
      scopes JSONB NOT NULL DEFAULT '[]',
      risk TEXT NOT NULL DEFAULT 'medium',
      account_ref TEXT,
      expires_at TIMESTAMPTZ,
      last_verified_at TIMESTAMPTZ,
      requires_human_approval BOOLEAN NOT NULL DEFAULT TRUE,
      metadata JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_connection_registry_provider ON connection_registry(provider);
    CREATE INDEX IF NOT EXISTS idx_connection_registry_status ON connection_registry(status);
    CREATE TABLE IF NOT EXISTS connection_events (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL REFERENCES connection_registry(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL,
      details JSONB NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_connection_events_connection_time ON connection_events(connection_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS connection_approvals (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL REFERENCES connection_registry(id) ON DELETE CASCADE,
      requested_by TEXT NOT NULL,
      scope JSONB NOT NULL DEFAULT '[]',
      action TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      related_task_id TEXT,
      decided_by TEXT,
      decided_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE connection_approvals ADD COLUMN IF NOT EXISTS related_task_id TEXT;
  `);
});

export function initializeConnectionRegistry(): Promise<void> {
  return initializeConnectionRegistryOnce();
}

type ConnectionInput = Omit<ConnectionRecord, 'id'> & { id?: string };

const isText = (value: unknown): boolean => ['string', 'number'].includes(typeof value);
/** An object or a list has no text of its own, so it counts as none. */
const plainText = (value: unknown): string => (isText(value) ? String(value).trim() : '');

function requiredText(body: Record<string, unknown>, field: string): string {
  const text = plainText(body[field]);
  if (!text) throw new Error(`${field} is required`);
  return text;
}

function optionalText(body: Record<string, unknown>, field: string): string | null {
  const value = body[field] ?? '';
  if (!isText(value)) throw new Error(`${field} must be text`);
  return plainText(value) || null;
}

/** Only a field that was not sent at all stands for an empty list: null is an answer, and not a list. */
function textList(body: Record<string, unknown>, field: string): string[] {
  const { [field]: list = [] } = body;
  const texts = Array.isArray(list) ? list.map(plainText) : [''];
  if (texts.includes('')) throw new Error(`${field} must be a list of names`);
  return texts;
}

function oneOf<T extends string>(body: Record<string, unknown>, field: string, allowed: readonly T[], fallback: T): T {
  const value = body[field] || fallback;
  if (!allowed.includes(value as T)) throw new Error(`${field} must be one of: ${allowed.join(', ')}`);
  return value as T;
}

function optionalDate(body: Record<string, unknown>, field: string): string | null {
  const date = String(body[field] || '');
  if (date && !Number.isFinite(Date.parse(date))) throw new Error(`${field} must be a date`);
  return date || null;
}

const asRecord = (value: unknown): Record<string, unknown> => (value instanceof Object ? { ...value } : {});

/** What an owner sends to register a connection. Throws the reason when it names no service or holds an unknown state. */
export function readConnectionRequest(body: Record<string, unknown>): ConnectionInput {
  return {
    provider: requiredText(body, 'provider'),
    displayName: requiredText(body, 'displayName'),
    authType: oneOf(body, 'authType', CONNECTION_AUTH_TYPES, 'oauth2'),
    status: oneOf(body, 'status', CONNECTION_STATUSES, 'pending_authorization'),
    risk: oneOf(body, 'risk', CONNECTION_RISKS, 'medium'),
    scopes: textList(body, 'scopes'),
    accountRef: optionalText(body, 'accountRef'),
    expiresAt: optionalDate(body, 'expiresAt'),
    lastVerifiedAt: null,
    requiresHumanApproval: body.requiresHumanApproval !== false,
    metadata: asRecord(body.metadata),
  };
}

const UPSERT_CONNECTION_SQL = `INSERT INTO connection_registry
      (id,provider,display_name,auth_type,status,scopes,risk,account_ref,expires_at,last_verified_at,requires_human_approval,metadata)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT(id) DO UPDATE SET
       provider=EXCLUDED.provider, display_name=EXCLUDED.display_name, auth_type=EXCLUDED.auth_type,
       status=EXCLUDED.status, scopes=EXCLUDED.scopes, risk=EXCLUDED.risk, account_ref=EXCLUDED.account_ref,
       expires_at=EXCLUDED.expires_at, last_verified_at=EXCLUDED.last_verified_at,
       requires_human_approval=EXCLUDED.requires_human_approval, metadata=EXCLUDED.metadata, updated_at=NOW()
     RETURNING *`;

const upsertConnectionValues = (id: string, input: ConnectionInput) =>
  [id,input.provider,input.displayName,input.authType,input.status,JSON.stringify(input.scopes),input.risk,input.accountRef||null,input.expiresAt||null,input.lastVerifiedAt||null,input.requiresHumanApproval,JSON.stringify(input.metadata||{})];

export async function registerConnection(input: ConnectionInput, client?: PoolClient) {
  if (!client) await initializeConnectionRegistry();
  const id = input.id || `conn-${crypto.randomUUID()}`;
  const db = client ?? getPostgresPool();
  const r = await db.query(UPSERT_CONNECTION_SQL, upsertConnectionValues(id, input));
  return mapConnection(r.rows[0]);
}

/**
 * Upsert a connection and record one event in a single transaction. `shouldCommit` runs
 * immediately before COMMIT: when it returns false, both writes roll back, so stale work
 * can publish neither the connection row nor its event. Returns whether they committed.
 */
export async function registerConnectionWithEventAtomically(
  input: ConnectionInput,
  event: { eventType: string; actor: string; details?: Record<string, unknown> },
  shouldCommit: () => boolean,
): Promise<boolean> {
  await initializeConnectionRegistry();
  const id = input.id || `conn-${crypto.randomUUID()}`;
  const client = await getPostgresPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(UPSERT_CONNECTION_SQL, upsertConnectionValues(id, input));
    await client.query(
      'INSERT INTO connection_events(id,connection_id,event_type,actor,details) VALUES($1,$2,$3,$4,$5)',
      [`ce-${crypto.randomUUID()}`, id, event.eventType, event.actor, JSON.stringify(event.details || {})],
    );
    if (!shouldCommit()) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Withdraw authorization from a connection row unless it belongs to the current configuration
 * generation (`metadata.configurationGeneration`). Rows from any superseded generation, or
 * with none recorded, are withdrawn; a row written for the current generation is left
 * untouched. `stillCurrent` runs while the UPDATE holds the row lock, immediately before
 * COMMIT: when the generation has moved on, the withdrawal rolls back (`superseded`), so it
 * can never withdraw a row verified for a newer generation; the caller retries with the newer one.
 */
export async function withdrawConnectionAuthorizationOutsideGeneration(
  id: string,
  currentGeneration: string,
  metadataPatch: Record<string, unknown>,
  stillCurrent: () => boolean,
): Promise<'withdrawn' | 'unchanged' | 'superseded'> {
  await initializeConnectionRegistry();
  const client = await getPostgresPool().connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `UPDATE connection_registry
          SET status='discovered', metadata = metadata || $3::jsonb, updated_at=NOW()
        WHERE id=$1 AND status='authorized' AND metadata->>'configurationGeneration' IS DISTINCT FROM $2
        RETURNING id`,
      [id, currentGeneration, JSON.stringify(metadataPatch)],
    );
    if (!stillCurrent()) {
      await client.query('ROLLBACK');
      return 'superseded';
    }
    await client.query('COMMIT');
    return r.rows.length > 0 ? 'withdrawn' : 'unchanged';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function listConnections(status?: ConnectionStatus) {
  await initializeConnectionRegistry();
  const db = getPostgresPool();
  const r = status
    ? await db.query('SELECT * FROM connection_registry WHERE status=$1 ORDER BY provider,display_name,id',[status])
    : await db.query('SELECT * FROM connection_registry ORDER BY provider,display_name,id');
  return r.rows.map(mapConnection);
}

export async function getConnection(id: string) {
  await initializeConnectionRegistry();
  const r = await getPostgresPool().query('SELECT * FROM connection_registry WHERE id=$1',[id]);
  return r.rows[0] ? mapConnection(r.rows[0]) : null;
}

export async function recordConnectionEvent(connectionId: string, eventType: string, actor: string, details: Record<string, unknown> = {}, client?: PoolClient) {
  if (!client) await initializeConnectionRegistry();
  const id = `ce-${crypto.randomUUID()}`;
  await (client ?? getPostgresPool()).query(
    'INSERT INTO connection_events(id,connection_id,event_type,actor,details) VALUES($1,$2,$3,$4,$5)',
    [id,connectionId,eventType,actor,JSON.stringify(details)]
  );
  return { id, connectionId, eventType, actor, details };
}

export async function requestConnectionApproval(
  connectionId: string,
  requestedBy: string,
  action: string,
  scope: string[],
  relatedTaskId?: string,
) {
  await initializeConnectionRegistry();
  const connection = await getConnection(connectionId);
  if (!connection) throw new Error('Connection not found');
  const db = getPostgresPool();
  return persistConnectionApprovalAtomically(
    (sql, values) => db.query(sql, values as any[]),
    {
      approvalId: `approval-${crypto.randomUUID()}`,
      eventId: `ce-${crypto.randomUUID()}`,
      connectionId,
      requestedBy,
      action,
      scope,
      relatedTaskId,
    },
  );
}

export interface ConnectionApproval {
  id: string;
  connectionId: string;
  connectionName: string | null;
  requestedBy: string;
  action: string;
  scope: string[];
  status: 'pending' | ConnectionApprovalDecision;
  relatedTaskId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

const mapApproval = (row: Record<string, any>): ConnectionApproval => ({
  id: row.id,
  connectionId: row.connection_id,
  connectionName: row.display_name ?? null,
  requestedBy: row.requested_by,
  action: row.action,
  scope: Array.isArray(row.scope) ? row.scope.map(String) : [],
  status: row.status,
  relatedTaskId: row.related_task_id ?? null,
  decidedBy: row.decided_by ?? null,
  decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
  createdAt: new Date(row.created_at).toISOString(),
});

export async function listPendingConnectionApprovals(limit = 100): Promise<ConnectionApproval[]> {
  await initializeConnectionRegistry();
  const result = await getPostgresPool().query(
    `SELECT approval.*, connection.display_name
     FROM connection_approvals AS approval
     LEFT JOIN connection_registry AS connection ON connection.id = approval.connection_id
     WHERE approval.status = 'pending' ORDER BY approval.created_at ASC LIMIT $1`,
    [Math.max(1, Math.min(200, limit))],
  );
  return result.rows.map(mapApproval);
}

export async function getConnectionApproval(id: string): Promise<ConnectionApproval | null> {
  await initializeConnectionRegistry();
  const result = await getPostgresPool().query('SELECT * FROM connection_approvals WHERE id=$1', [id]);
  return result.rows[0] ? mapApproval(result.rows[0]) : null;
}

/** Null means that someone else decided first. */
export async function decideConnectionApproval(
  approvalId: string,
  decision: ConnectionApprovalDecision,
  decidedBy: string,
  resume = false,
): Promise<ConnectionApproval | null> {
  await initializeConnectionRegistry();
  const db = getPostgresPool();
  const row = await decideConnectionApprovalAtomically(
    (sql, values) => db.query(sql, values as any[]),
    { approvalId, eventId: `ce-${crypto.randomUUID()}`, decision, decidedBy, resume },
  );
  return row ? mapApproval(row) : null;
}

export async function verifyConnection(id: string, actor = 'connection-manager') {
  await initializeConnectionRegistry();
  // This endpoint only reviews the registry record; no provider challenge or health check is
  // performed. Status is left as stored, so a concurrent withdrawal is never written back over.
  const r = await getPostgresPool().query(
    'UPDATE connection_registry SET last_verified_at=NULL,updated_at=NOW() WHERE id=$1 RETURNING *',
    [id]
  );
  if (!r.rows[0]) return null;
  const status = r.rows[0].status;
  await recordConnectionEvent(id,'registry_record_reviewed',actor,{status,providerConnectivityTested:false,verified:false});
  return mapConnection(r.rows[0]);
}

function mapConnection(x: any): ConnectionRecord {
  return {
    id:x.id, provider:x.provider, displayName:x.display_name, authType:x.auth_type,
    status:x.status, scopes:x.scopes||[], risk:x.risk, accountRef:x.account_ref||null,
    expiresAt:x.expires_at ? new Date(x.expires_at).toISOString() : null,
    lastVerifiedAt:x.last_verified_at ? new Date(x.last_verified_at).toISOString() : null,
    requiresHumanApproval:Boolean(x.requires_human_approval), metadata:x.metadata||{}
  };
}
