import crypto from 'node:crypto';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { getGlobalProviderDiscoverySnapshot } from './ai/provider-discovery';
import { listRegisteredAgents } from './agent-registry';
import { canonicalInternetNodes, getLatestGlobalSyncManifest } from './global-sync';

export type WorldGraphLifecycle =
  | 'OBSERVED'
  | 'IDENTIFIED'
  | 'AUTHORIZED'
  | 'VERIFIED'
  | 'AVAILABLE'
  | 'EXECUTABLE'
  | 'SETTLED'
  | 'UNKNOWN'
  | 'NOT_VERIFIED'
  | 'DEGRADED'
  | 'NOT_OBSERVABLE';

export interface WorldGraphObservation {
  id: string;
  subjectId: string;
  subjectType: 'provider' | 'agent' | 'endpoint' | 'ecosystem';
  name: string;
  source: string;
  endpoint: string | null;
  observedAt: string;
  lifecycle: WorldGraphLifecycle;
  authorization: 'authorized' | 'configured' | 'pending' | 'not-authorized' | 'unknown';
  availability: string;
  capabilities: string[];
  evidenceRefs: string[];
  metadata: Record<string, unknown>;
  observationHash: string;
}

const TABLE = 'glorifier_world_graph_observations';

export async function initializeInternetDiscoveryFabric() {
  const db = getPostgresPool();
  await applySchema(db, `
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      id TEXT PRIMARY KEY,
      subject_id TEXT NOT NULL,
      subject_type TEXT NOT NULL,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      endpoint TEXT,
      observed_at TIMESTAMPTZ NOT NULL,
      lifecycle TEXT NOT NULL,
      "authorization" TEXT NOT NULL,
      availability TEXT NOT NULL,
      capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
      evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      observation_hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_world_graph_observed
      ON ${TABLE}(observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_world_graph_subject
      ON ${TABLE}(subject_id, observed_at DESC);
  `);
}

function lifecycleFor(authorization: WorldGraphObservation['authorization'], availability: string): WorldGraphLifecycle {
  if (authorization === 'authorized' && availability === 'available') return 'VERIFIED';
  if (authorization === 'authorized' && availability === 'configured') return 'AUTHORIZED';
  if (availability === 'available') return 'AVAILABLE';
  if (availability === 'unconfigured') return 'IDENTIFIED';
  if (availability === 'unreachable' || availability === 'error') return 'DEGRADED';
  return 'NOT_VERIFIED';
}

function hashObservation(input: Omit<WorldGraphObservation, 'id' | 'observationHash'>) {
  return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

async function persist(observation: Omit<WorldGraphObservation, 'id' | 'observationHash'>) {
  const id = `wgo-${crypto.randomUUID()}`;
  const observationHash = hashObservation(observation);
  await getPostgresPool().query(
    `INSERT INTO ${TABLE}
      (id,subject_id,subject_type,name,source,endpoint,observed_at,lifecycle,"authorization",availability,capabilities,evidence_refs,metadata,observation_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14)`,
    [
      id, observation.subjectId, observation.subjectType, observation.name, observation.source,
      observation.endpoint, observation.observedAt, observation.lifecycle, observation.authorization,
      observation.availability, JSON.stringify(observation.capabilities), JSON.stringify(observation.evidenceRefs),
      JSON.stringify(observation.metadata), observationHash
    ]
  );
  return { ...observation, id, observationHash };
}

// A configuration-only endpoint without a ping or evidence has no fresh source
// event. Preserve its prior evidence verbatim, never relabeling it as observed now.
async function reuseUnchangedCanonicalEndpoint(observation: Omit<WorldGraphObservation, 'id' | 'observationHash'>) {
  const { rows } = await getPostgresPool().query(
    `SELECT id, observed_at, observation_hash FROM (
       SELECT * FROM ${TABLE} WHERE subject_id = $1
       ORDER BY observed_at DESC FETCH FIRST 1 ROW WITH TIES
     ) latest
     WHERE subject_type = 'endpoint' AND name = $2 AND source = $3
       AND endpoint IS NOT DISTINCT FROM $4::text AND lifecycle = $5
       AND "authorization" = $6 AND availability = $7
       AND capabilities = $8::jsonb AND evidence_refs = $9::jsonb AND metadata = $10::jsonb
       AND NOT EXISTS (
         SELECT 1 FROM ${TABLE} other WHERE other.subject_id = $1
           AND other.observed_at = latest.observed_at AND other.id <> latest.id
       )`,
    [observation.subjectId, observation.name, observation.source, observation.endpoint, observation.lifecycle,
      observation.authorization, observation.availability, JSON.stringify(observation.capabilities),
      JSON.stringify(observation.evidenceRefs), JSON.stringify(observation.metadata)]
  );
  if (rows.length !== 1 || !/^wgo-[a-f0-9-]{36}$/.test(rows[0].id)) return null;
  const priorTime = new Date(rows[0].observed_at);
  if (!Number.isFinite(priorTime.getTime()) || priorTime.getTime() > Date.parse(observation.observedAt)) return null;
  const prior = { ...observation, observedAt: priorTime.toISOString() };
  const observationHash = hashObservation(prior);
  return observationHash === rows[0].observation_hash ? { ...prior, id: rows[0].id, observationHash } : null;
}

export async function runInternetDiscoveryFabricCycle(
  actor = 'internet-discovery-fabric',
  { captureMode = 'full' }: { captureMode?: 'automatic' | 'full' } = {},
) {
  await initializeInternetDiscoveryFabric();
  const observedAt = new Date().toISOString();
  const results: WorldGraphObservation[] = [];
  let reusedCanonicalObservations = 0;

  // Provider registry: server-side probes are the authoritative availability signal.
  for (const provider of getGlobalProviderDiscoverySnapshot()) {
    // MiMo is static inventory only; do not manufacture recurring observations.
    // Revisit this gate only with separately reviewed live transport authorization.
    if (provider.id === 'mimo') continue;
    // A configured provider can expose a public model list without verified
    // credentials (notably NVIDIA). Do not promote configuration to authorization.
    const probeEvidence = typeof provider.lastCheckedAt === 'string' &&
      Number.isFinite(Date.parse(provider.lastCheckedAt)) &&
      Date.parse(provider.lastCheckedAt) <= Date.parse(observedAt);
    const authorization: WorldGraphObservation['authorization'] = !provider.configured ||
      provider.authorization === 'not-configured' ? 'not-authorized' :
      provider.authorization === 'configured' ?
        (provider.authenticated && probeEvidence ? 'authorized' : 'configured') : 'pending';
    results.push(await persist({
      subjectId: `provider:${provider.id}`,
      subjectType: 'provider',
      name: provider.name,
      source: 'GLORIFIER Provider Registry',
      endpoint: provider.endpoint || null,
      observedAt,
      lifecycle: lifecycleFor(authorization, provider.availability),
      authorization,
      availability: provider.availability,
      capabilities: provider.capabilities,
      evidenceRefs: probeEvidence ? [`provider-probe:${provider.id}:${provider.lastCheckedAt}`] : [],
      metadata: { actor, authenticated: provider.authenticated, configured: provider.configured, models: provider.models, latencyMs: provider.latencyMs, reason: provider.reason }
    }));
  }

  // Agent registry: discovery is not authorization and registration is not proof of reachability.
  const agents = await listRegisteredAgents();
  for (const agent of agents) {
    results.push(await persist({
      subjectId: `agent:${agent.id}`,
      subjectType: 'agent',
      name: agent.name,
      source: 'GLORIFIER Agent Registry',
      endpoint: agent.endpoint,
      observedAt,
      lifecycle: agent.status === 'active' || agent.status === 'authorized' ? 'AUTHORIZED' : 'IDENTIFIED',
      authorization: agent.status === 'active' || agent.status === 'authorized' ? 'authorized' : 'pending',
      availability: agent.status,
      capabilities: agent.capabilities,
      evidenceRefs: agent.lastVerifiedAt ? [`agent-verified:${agent.id}:${agent.lastVerifiedAt}`] : [],
      metadata: { provider: agent.provider, protocol: agent.protocol, role: agent.role, scopes: agent.scopes, requiresHumanApproval: agent.requiresHumanApproval }
    }));
  }

  // Configured ecosystem endpoints are observations, not claims of universal Internet coverage.
  for (const node of canonicalInternetNodes) {
    const observation = {
      subjectId: `endpoint:${node.id}`,
      subjectType: 'endpoint',
      name: node.name,
      source: 'GLORIFIER Canonical Ecosystem Registry',
      endpoint: node.url,
      observedAt,
      lifecycle: node.status === 'reachable' ? 'AVAILABLE' : 'IDENTIFIED',
      authorization: node.status === 'configured' ? 'configured' : 'unknown',
      availability: node.status,
      capabilities: [],
      evidenceRefs: [],
      metadata: { category: node.category, lastPingAt: node.lastPingAt }
    } satisfies Omit<WorldGraphObservation, 'id' | 'observationHash'>;
    // Explicit calls retain their existing capture contract. A genuine new ping
    // also always appends; this guard only avoids re-logging static configuration.
    const reused = captureMode === 'automatic' && node.status === 'configured' && node.lastPingAt === null
      ? await reuseUnchangedCanonicalEndpoint(observation) : null;
    if (reused) reusedCanonicalObservations += 1;
    results.push(reused ?? await persist(observation));
  }

  const manifest = getLatestGlobalSyncManifest();
  return {
    ok: true,
    actor,
    cycleAt: observedAt,
    observationCount: results.length,
    persistedObservationCount: results.length - reusedCanonicalObservations,
    observations: results,
    truthBoundary: 'Public discovery and registry presence do not prove authorization, reachability, execution, settlement, ownership, or revenue.',
    nextStateRule: 'OBSERVED → IDENTIFIED → AUTHORIZED → VERIFIED → AVAILABLE → EXECUTABLE → SETTLED; insufficient evidence remains UNKNOWN / NOT_VERIFIED.',
    globalSyncManifestId: manifest?.id || null
  };
}

function mapObservation(x: any): WorldGraphObservation {
  return {
    id: x.id, subjectId: x.subject_id, subjectType: x.subject_type, name: x.name,
    source: x.source, endpoint: x.endpoint, observedAt: x.observed_at, lifecycle: x.lifecycle,
    authorization: x.authorization, availability: x.availability,
    capabilities: x.capabilities || [], evidenceRefs: x.evidence_refs || [],
    metadata: x.metadata || {}, observationHash: x.observation_hash
  };
}

async function readRecentObservations(db: ReturnType<typeof getPostgresPool>, limit: number) {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 100;
  const result = await db.query(
    `SELECT * FROM ${TABLE} ORDER BY observed_at DESC, id DESC LIMIT $1`, [safeLimit]
  );
  return result.rows.map(mapObservation);
}

export async function getInternetDiscoveryFabricSnapshot(limit = 100) {
  await initializeInternetDiscoveryFabric();
  return readRecentObservations(getPostgresPool(), limit);
}

export async function getInternetDiscoveryFabricStatus(limit = 100) {
  await initializeInternetDiscoveryFabric();
  const db = getPostgresPool();
  const configuredEndpoints = canonicalInternetNodes.map(node => ({
    subjectId: `endpoint:${node.id}`,
    name: node.name,
    url: node.url,
    category: node.category
  }));

  // Keep canonical visibility independent of recent-event churn. Each lateral
  // read selects the latest canonical record for the indexed subject before
  // checking its current URL, so a rollback cannot revive pre-change evidence.
  // A retained observation is historical evidence, not a new reachability probe.
  const [observations, canonicalResult] = await Promise.all([
    readRecentObservations(db, limit),
    db.query(
      `SELECT latest.* FROM unnest($1::text[], $2::text[]) AS canonical(subject_id, endpoint)
       CROSS JOIN LATERAL (
         SELECT * FROM ${TABLE}
         WHERE subject_id = canonical.subject_id AND subject_type = 'endpoint'
           AND source = 'GLORIFIER Canonical Ecosystem Registry'
         ORDER BY observed_at DESC, id DESC LIMIT 1
       ) AS latest
       WHERE latest.endpoint = canonical.endpoint`,
      [configuredEndpoints.map(node => node.subjectId), configuredEndpoints.map(node => node.url)]
    )
  ]);
  const bySubject = new Map(canonicalResult.rows.map(row => [row.subject_id, mapObservation(row)]));
  return {
    observations,
    canonicalEndpoints: configuredEndpoints.map(node => ({
      ...node,
      latestObservation: bySubject.get(node.subjectId) ?? null
    }))
  };
}

export function getInternetDiscoveryFabricPolicy() {
  return {
    architecture: 'INTERNET_DISCOVERY_FABRIC_WORLD_GRAPH',
    scope: 'authorized digital ecosystem plus explicitly public discovery metadata',
    internetIsEnvironment: true,
    daemonIsPersistentNervousSystem: true,
    identityResolutionRequired: true,
    provenanceRequired: true,
    evidenceRequiredForVerification: true,
    authorizationRequiredForExecution: true,
    humanAuthorityRemainsHighest: true,
    automaticIrreversibleProductionChanges: false,
    automaticFinancialTransfers: false,
    automaticCredentialRotation: false,
    noUniversalInternetCoverageClaim: true,
    lifecycle: ['OBSERVED','IDENTIFIED','AUTHORIZED','VERIFIED','AVAILABLE','EXECUTABLE','SETTLED'],
    truthStates: ['UNKNOWN','NOT_VERIFIED','DEGRADED','NOT_OBSERVABLE']
  } as const;
}
