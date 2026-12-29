import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { listConnections } from './connection-registry';
import { listRegisteredAgents } from './agent-registry';
import { listProviders } from './ai/registry';
import { listComputeResources } from './compute/registry';

export interface IntegrationControlSnapshot {
  id: string;
  synchronizedAt: string;
  authentication: {
    firebaseBackendConfigured: boolean;
    ownerBindingConfigured: boolean;
  };
  connections: Array<{
    id: string;
    provider: string;
    status: string;
    risk: string;
    scopes: string[];
    lastVerifiedAt?: string | null;
  }>;
  agents: Array<{
    id: string;
    provider: string;
    status: string;
    connectionId: string | null;
    scopes: string[];
  }>;
  providers: ReturnType<typeof listProviders>;
  compute: ReturnType<typeof listComputeResources>;
  invariants: string[];
  digestSha256: string;
}

let latestSnapshot: IntegrationControlSnapshot | null = null;
let schemaReady: Promise<void> | null = null;

// Run schema setup once per process. The ALTER is idempotent for rolling upgrades,
// but is not executed on every snapshot read or reconciliation request.
const ensureTable = (): Promise<void> => {
  if (!schemaReady) {
    schemaReady = (async () => {
      await applySchema(getPostgresPool(), `
        CREATE TABLE IF NOT EXISTS integration_control_snapshots (
          id TEXT PRIMARY KEY,
          synchronized_at TIMESTAMPTZ NOT NULL,
          last_checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          snapshot JSONB NOT NULL,
          digest_sha256 TEXT NOT NULL
        );
        ALTER TABLE integration_control_snapshots
          ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
        CREATE INDEX IF NOT EXISTS idx_integration_control_snapshots_time
          ON integration_control_snapshots(synchronized_at DESC);
      `);
    })().catch(error => {
      // Permit a later request to retry schema setup after a transient DB failure.
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
};

const digest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

const getAuthenticationSnapshot = () => ({
  firebaseBackendConfigured: Boolean(
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
    (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) ||
    process.env.GOOGLE_APPLICATION_CREDENTIALS
  ),
  ownerBindingConfigured: Boolean(process.env.GLORIFIER_OWNER_UID || process.env.GLORIFIER_OWNER_EMAIL)
});

const getIntegrationInvariants = () => [
  'Authentication is required before state-changing API operations.',
  'Authorization is separate from authentication and scoped by identity, capability, tool, data scope, and risk.',
  'Provider registry is the only AI-provider execution boundary.',
  'Compute registry is the only independent-compute execution boundary.',
  'Connection registry is authoritative for integration authorization state.',
  'Synchronization records observed state; it never upgrades an unavailable or unverified resource to healthy.',
  'Estimated value never becomes verified revenue without qualifying external evidence.',
  'Human owner remains the final authority for irreversible external actions.'
];

type SnapshotDbClient = PoolClient;

const insertSnapshot = async (
  client: SnapshotDbClient,
  snapshot: IntegrationControlSnapshot,
  digestSha256: string
): Promise<IntegrationControlSnapshot> => {
  await client.query(
    'INSERT INTO integration_control_snapshots(id,synchronized_at,last_checked_at,snapshot,digest_sha256) VALUES($1,$2,NOW(),$3,$4)',
    [snapshot.id, snapshot.synchronizedAt, JSON.stringify(snapshot), digestSha256]
  );
  return snapshot;
};

const refreshSnapshotCheck = async (
  client: SnapshotDbClient,
  row: { id: string; snapshot: IntegrationControlSnapshot },
  current: IntegrationControlSnapshot
): Promise<IntegrationControlSnapshot> => {
  // Keep the id and synchronizedAt stable for unchanged content; last_checked_at tracks
  // freshness, and the stored copy takes over the newest verification times.
  const refreshed = { ...current, id: row.id, synchronizedAt: row.snapshot.synchronizedAt };
  const checked = await client.query(
    'UPDATE integration_control_snapshots SET last_checked_at = NOW(), snapshot = $2 WHERE id = $1',
    [row.id, JSON.stringify(refreshed)]
  );
  if (checked.rowCount !== 1) {
    throw new Error(`integration snapshot ${row.id} missing during last_checked_at update`);
  }
  return refreshed;
};

const persistSnapshotInTransaction = async (
  client: SnapshotDbClient,
  snapshot: IntegrationControlSnapshot,
  digestSha256: string
): Promise<IntegrationControlSnapshot> => {
  const previous = await client.query(
    'SELECT id, digest_sha256, snapshot FROM integration_control_snapshots ORDER BY synchronized_at DESC LIMIT 1'
  );
  const row = previous.rows[0];
  if (row?.digest_sha256 === digestSha256) {
    return refreshSnapshotCheck(client, row, snapshot);
  }
  return insertSnapshot(client, snapshot, digestSha256);
};

const rollbackSnapshotTransaction = async (client: SnapshotDbClient): Promise<boolean> => {
  try {
    await client.query('ROLLBACK');
    return false;
  } catch {
    // A failed rollback leaves the connection state uncertain; discard it.
    return true;
  }
};

const persistSnapshotIfChanged = async (
  snapshot: IntegrationControlSnapshot,
  digestSha256: string
): Promise<IntegrationControlSnapshot> => {
  let client: SnapshotDbClient | null = null;
  let discardClient = false;
  try {
    await ensureTable();
    client = await getPostgresPool().connect();
    await client.query('BEGIN');
    // Transaction-scoped advisory lock serializes comparison + insert across instances.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('glorifier.integration_control_snapshots'))");
    const effectiveSnapshot = await persistSnapshotInTransaction(client, snapshot, digestSha256);
    await client.query('COMMIT');
    return effectiveSnapshot;
  } catch (error) {
    if (client) discardClient = await rollbackSnapshotTransaction(client);
    console.warn('[IntegrationControlPlane] persistence deferred:', error instanceof Error ? error.message : error);
    return snapshot;
  } finally {
    client?.release(discardClient);
  }
};

const registryFailureReasons: ReadonlyMap<string, string> = new Map([
  ['ECONNREFUSED', 'database connection refused'],
  ['ECONNRESET', 'database connection reset'],
  ['ETIMEDOUT', 'database connection timed out'],
  ['ENOTFOUND', 'database hostname could not be resolved'],
  ['EAI_AGAIN', 'database hostname resolution temporarily failed'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'database TLS hostname verification failed'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'database TLS certificate verification failed'],
  ['08001', 'database connection could not be established'],
  ['08006', 'database connection failed'],
  ['28P01', 'database authentication failed'],
  ['3D000', 'database does not exist'],
  ['42501', 'database permission denied'],
  ['42P01', 'registry relation is missing'],
  ['53300', 'database connection limit reached'],
  ['57014', 'database query canceled'],
  ['57P01', 'database is shutting down'],
]);

const registryUnavailable = (registry: 'connection registry' | 'agent registry', error: unknown): Error => {
  // Diagnostics reach HTTP responses and daemon logs. Never attach a raw cause,
  // message, or driver-supplied detail; use only reviewed static classifications.
  let reason = 'unclassified registry read error';
  if (error !== null && typeof error === 'object') {
    try {
      const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
      const message = Object.getOwnPropertyDescriptor(error, 'message')?.value;
      reason = (typeof code === 'string' ? registryFailureReasons.get(code) : undefined)
        ?? (message === 'DATABASE_URL is not configured' ? 'database is not configured' : reason);
    } catch {
      // Unusual rejection objects must not escape diagnostic classification.
    }
  }
  return new Error(`Integration registry observation unavailable (${registry}: ${reason})`);
};

export const reconcileIntegrationControlPlane = async (actor = 'system') => {
  const synchronizedAt = new Date().toISOString();
  // A failed lookup is unknown, not an authoritative empty registry. Keep the
  // previous snapshot and its freshness intact until both reads succeed.
  const [connections, agents] = await Promise.all([
    listConnections().catch(error => { throw registryUnavailable('connection registry', error); }),
    listRegisteredAgents().catch(error => { throw registryUnavailable('agent registry', error); })
  ]);

  const snapshotBase = {
    synchronizedAt,
    authentication: getAuthenticationSnapshot(),
    connections: connections.map(c => ({
      id: c.id, provider: c.provider, status: c.status, risk: c.risk,
      scopes: c.scopes, lastVerifiedAt: c.lastVerifiedAt
    })),
    agents: agents.map(a => ({
      id: a.id, provider: a.provider, status: a.status,
      connectionId: a.connectionId, scopes: a.scopes
    })),
    providers: listProviders(),
    compute: listComputeResources(),
    invariants: getIntegrationInvariants()
  };

  // A synchronization timestamp is operational metadata, not snapshot content. So is the time of
  // the last verification, which the provider checks move every ten minutes: only whether there is
  // one counts. This lets identical state reconcile without inserting another large JSONB row.
  const digestPayload = {
    authentication: snapshotBase.authentication,
    connections: snapshotBase.connections.map(({ lastVerifiedAt, ...connection }) => ({
      ...connection, verified: Boolean(lastVerifiedAt)
    })),
    agents: snapshotBase.agents,
    providers: snapshotBase.providers,
    compute: snapshotBase.compute,
    invariants: snapshotBase.invariants
  };
  const digestSha256 = digest(digestPayload);
  const snapshot: IntegrationControlSnapshot = {
    id: `ics-${crypto.randomUUID()}`,
    ...snapshotBase,
    digestSha256
  };

  const effectiveSnapshot = await persistSnapshotIfChanged(snapshot, digestSha256);
  latestSnapshot = effectiveSnapshot;
  return { actor, snapshot: effectiveSnapshot };
};

// Background status rendering must not start an unawaited database read.
export const getIntegrationControlAvailability = () => ({ available: latestSnapshot !== null });

export const getIntegrationControlSnapshot = async () => {
  if (latestSnapshot) return latestSnapshot;
  try {
    await ensureTable();
    const result = await getPostgresPool().query(
      'SELECT snapshot FROM integration_control_snapshots ORDER BY synchronized_at DESC LIMIT 1'
    );
    if (result.rows[0]?.snapshot) {
      latestSnapshot = result.rows[0].snapshot as IntegrationControlSnapshot;
      return latestSnapshot;
    }
  } catch {
    // Database may be unavailable during boot; a live reconciliation can retry.
  }
  return reconcileIntegrationControlPlane('snapshot-read').then(result => result.snapshot);
};
