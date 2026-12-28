import crypto from 'node:crypto';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { toUpsertBatches } from './db/upsert-batches';
import { getGlobalProviderDiscoverySnapshot } from './ai/provider-discovery';

export type ModelNetworkState = 'DISCOVERED' | 'AUTHORIZED' | 'AVAILABLE' | 'NOT_VERIFIED' | 'DEGRADED';

export interface ModelNetworkNode {
  id: string;
  providerId: string;
  providerName: string;
  model: string;
  capabilities: string[];
  state: ModelNetworkState;
  observedAt: string;
  evidenceRefs: string[];
  metadata: Record<string, unknown>;
  observationHash: string;
}

const TABLE = 'glorifier_model_network_nodes';

export async function initializeModelNetwork() {
  await applySchema(getPostgresPool(), `
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      provider_name TEXT NOT NULL,
      model TEXT NOT NULL,
      capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
      state TEXT NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL,
      evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      observation_hash TEXT NOT NULL,
      UNIQUE(provider_id, model)
    );
    CREATE INDEX IF NOT EXISTS idx_model_network_observed ON ${TABLE}(observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_model_network_provider ON ${TABLE}(provider_id, model);
  `);
}

function stateFor(provider: any): ModelNetworkState {
  if (provider.availability === 'error' || provider.availability === 'unreachable') return 'DEGRADED';
  if (provider.authorization === 'configured' && provider.authenticated && provider.availability === 'available') return 'AVAILABLE';
  if (provider.authorization === 'configured') return 'AUTHORIZED';
  if (provider.models?.length) return 'DISCOVERED';
  return 'NOT_VERIFIED';
}

// Providers list hundreds of models, so rows are sent in batches rather than one round trip each.
async function upsertModelNodes(nodes: ModelNetworkNode[]) {
  const rows = nodes.map(node => ({
    id: node.id, provider_id: node.providerId, provider_name: node.providerName, model: node.model,
    capabilities: node.capabilities, state: node.state, observed_at: node.observedAt, evidence_refs: node.evidenceRefs,
    metadata: node.metadata, observation_hash: node.observationHash
  }));
  let submittedCount = 0;
  let acceptedCount = 0;
  for (const batch of toUpsertBatches(rows, row => JSON.stringify([row.provider_id, row.model]))) {
    const result = await getPostgresPool().query(
      `INSERT INTO ${TABLE}
        (id,provider_id,provider_name,model,capabilities,state,observed_at,evidence_refs,metadata,observation_hash)
       SELECT id,provider_id,provider_name,model,capabilities,state,observed_at,evidence_refs,metadata,observation_hash
       FROM jsonb_to_recordset($1::jsonb) AS incoming(
         id TEXT, provider_id TEXT, provider_name TEXT, model TEXT, capabilities JSONB, state TEXT,
         observed_at TIMESTAMPTZ, evidence_refs JSONB, metadata JSONB, observation_hash TEXT
       )
       ORDER BY provider_id COLLATE "C", model COLLATE "C"
       ON CONFLICT(provider_id, model) DO UPDATE SET
         provider_name=EXCLUDED.provider_name,
         capabilities=EXCLUDED.capabilities,
         state=EXCLUDED.state,
         observed_at=EXCLUDED.observed_at,
         evidence_refs=EXCLUDED.evidence_refs,
         metadata=EXCLUDED.metadata,
         observation_hash=EXCLUDED.observation_hash
       WHERE ${TABLE}.observed_at < EXCLUDED.observed_at`,
      [JSON.stringify(batch)]
    );
    submittedCount += batch.length;
    acceptedCount += result.rowCount ?? 0;
  }
  return { submittedCount, acceptedCount };
}

export async function runModelNetworkDiscovery(actor = 'glorifier-daemon') {
  await initializeModelNetwork();
  const observedAt = new Date().toISOString();
  const nodes: ModelNetworkNode[] = [];

  for (const provider of getGlobalProviderDiscoverySnapshot()) {
    const models = Array.isArray(provider.models) ? provider.models : [];
    for (const model of models) {
      const base = {
        providerId: String(provider.id),
        providerName: provider.name,
        model: String(model),
        capabilities: Array.isArray(provider.capabilities) ? provider.capabilities : [],
        state: stateFor(provider),
        observedAt,
        evidenceRefs: provider.lastCheckedAt ? [`provider-probe:${provider.id}:${provider.lastCheckedAt}`] : [],
        metadata: {
          actor,
          authenticated: Boolean(provider.authenticated),
          configured: Boolean(provider.configured),
          availability: provider.availability,
          authorization: provider.authorization,
          endpoint: provider.endpoint || null,
          reason: provider.reason || null
        }
      };
      const hash = crypto.createHash('sha256').update(JSON.stringify(base)).digest('hex');
      const id = `model-${crypto.createHash('sha256').update(`${base.providerId}:${base.model}`).digest('hex').slice(0, 32)}`;
      nodes.push({ ...base, id, observationHash: hash });
    }
  }
  const observedNodes = [...new Map(nodes.map(node => [JSON.stringify([node.providerId, node.model]), node])).values()];
  const writes = await upsertModelNodes(observedNodes);

  return {
    ok: true,
    actor,
    cycleAt: observedAt,
    nodeCount: writes.submittedCount,
    acceptedNodeCount: writes.acceptedCount,
    nodeEvidence: 'observed-input-not-current-snapshot',
    nodes: observedNodes,
    truthBoundary: 'A discovered model is not proof of authorization, availability, execution capability, ownership, or revenue.',
    routingRule: 'Select only from authorized and currently available nodes; preserve provider neutrality and evidence provenance.'
  };
}

export async function getModelNetworkSnapshot(limit = 200) {
  await initializeModelNetwork();
  const safeLimit = Math.max(1, Math.min(1000, limit));
  const result = await getPostgresPool().query(
    `SELECT * FROM ${TABLE} ORDER BY observed_at DESC LIMIT $1`, [safeLimit]
  );
  return result.rows.map((row: any) => ({
    id: row.id,
    providerId: row.provider_id,
    providerName: row.provider_name,
    model: row.model,
    capabilities: row.capabilities || [],
    state: row.state,
    observedAt: row.observed_at,
    evidenceRefs: row.evidence_refs || [],
    metadata: row.metadata || {},
    observationHash: row.observation_hash
  }));
}

// The AI web network index needs only identity, capability, state and evidence
// references. Leaving out metadata and hashes keeps each background re-index
// small, because every returned byte counts toward Neon's transfer allowance.
export async function listModelNetworkIdentities(limit = 1000) {
  await initializeModelNetwork();
  const safeLimit = Math.max(1, Math.min(1000, limit));
  const result = await getPostgresPool().query(
    `SELECT provider_id, provider_name, model, capabilities, state, evidence_refs
       FROM ${TABLE} ORDER BY observed_at DESC LIMIT $1`, [safeLimit]
  );
  return result.rows.map((row: any) => ({
    providerId: row.provider_id as string,
    providerName: row.provider_name as string,
    model: row.model as string,
    capabilities: (row.capabilities || []) as string[],
    state: row.state as ModelNetworkState,
    evidenceRefs: (row.evidence_refs || []) as string[],
  }));
}

export function getModelNetworkPolicy() {
  return {
    architecture: 'GLORIFIER_MODEL_NETWORK',
    providerNeutral: true,
    discoverySource: 'GLORIFIER Provider Registry',
    identityRequired: true,
    provenanceRequired: true,
    evidenceRequiredForVerification: true,
    authorizationRequiredForExecution: true,
    humanAuthorityRemainsHighest: true,
    automaticFinancialTransfers: false,
    automaticCredentialRotation: false,
    universalInternetControlClaim: false,
    states: ['DISCOVERED', 'AUTHORIZED', 'AVAILABLE', 'NOT_VERIFIED', 'DEGRADED']
  } as const;
}
