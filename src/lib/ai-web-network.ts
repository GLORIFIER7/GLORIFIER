import crypto from 'node:crypto';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { toUpsertBatches } from './db/upsert-batches';
import { listRegisteredAgents } from './agent-registry';
import { listModelNetworkIdentities, runModelNetworkDiscovery } from './model-network';
import { getInternetDiscoveryFabricSnapshot, runInternetDiscoveryFabricCycle } from './internet-discovery-fabric';
import { discoverA2ACapabilities } from './a2a-runtime';
import { get24x7OpportunityDiscoveryStatus, run24x7OpportunityDiscoveryCycle } from './24x7-opportunity-discovery';
import { listVerifiedOutcomes } from './verified-outcomes';

export const GLORIFIER_AI_WEB_NETWORK_VERSION = 'G-AI-WEB-2.0';

export type AIWebNodeType = 'agent' | 'model' | 'provider' | 'endpoint';
export type AIWebEdgeType = 'capability' | 'protocol' | 'provider' | 'evidence' | 'execution';

export interface AIWebNetworkNode {
  id: string;
  type: AIWebNodeType;
  name: string;
  provider: string;
  capabilities: string[];
  status: string;
  protocol: string | null;
  evidenceRefs: string[];
  observedAt: string;
}

const NODE_TABLE = 'glorifier_ai_web_nodes';
const EDGE_TABLE = 'glorifier_ai_web_edges';
const SYNC_TABLE = 'glorifier_ai_web_sync_runs';

export async function initializeAIWebNetwork() {
  const db = getPostgresPool();
  await applySchema(db, `
    CREATE TABLE IF NOT EXISTS ${NODE_TABLE} (
      id TEXT PRIMARY KEY,
      node_type TEXT NOT NULL,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL,
      protocol TEXT,
      evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
      observed_at TIMESTAMPTZ NOT NULL,
      observation_hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_web_nodes_type_status ON ${NODE_TABLE}(node_type, status);
    CREATE INDEX IF NOT EXISTS idx_ai_web_nodes_observed ON ${NODE_TABLE}(observed_at DESC);
    CREATE TABLE IF NOT EXISTS ${EDGE_TABLE} (
      id TEXT PRIMARY KEY,
      from_node TEXT NOT NULL,
      to_node TEXT NOT NULL,
      edge_type TEXT NOT NULL,
      capability TEXT,
      evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
      observed_at TIMESTAMPTZ NOT NULL,
      observation_hash TEXT NOT NULL,
      UNIQUE(from_node, to_node, edge_type, capability)
    );
    CREATE INDEX IF NOT EXISTS idx_ai_web_edges_from ON ${EDGE_TABLE}(from_node, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ai_web_edges_capability ON ${EDGE_TABLE}(capability, observed_at DESC);
    CREATE TABLE IF NOT EXISTS ${SYNC_TABLE} (id TEXT PRIMARY KEY, actor TEXT NOT NULL, status TEXT NOT NULL, node_count INTEGER NOT NULL, edge_count INTEGER NOT NULL, errors JSONB NOT NULL DEFAULT '[]'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE INDEX IF NOT EXISTS idx_ai_web_sync_runs_created ON ${SYNC_TABLE}(created_at DESC);
  `);
}

function hash(value: unknown) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

interface AIWebNetworkEdge {
  fromNode: string;
  toNode: string;
  edgeType: AIWebEdgeType;
  capability: string | null;
  evidenceRefs: string[];
}

// Batch rows during a re-index to reduce database round trips.
async function upsertNodes(nodes: Array<AIWebNetworkNode & { observationHash: string }>) {
  const rows = nodes.map(node => ({
    id: node.id, node_type: node.type, name: node.name, provider: node.provider, capabilities: node.capabilities,
    status: node.status, protocol: node.protocol, evidence_refs: node.evidenceRefs, observed_at: node.observedAt,
    observation_hash: node.observationHash
  }));
  const acceptedIds = new Set<string>();
  for (const batch of toUpsertBatches(rows, row => row.id)) {
    const result = await getPostgresPool().query(`
      INSERT INTO ${NODE_TABLE}(id,node_type,name,provider,capabilities,status,protocol,evidence_refs,observed_at,observation_hash)
      SELECT id,node_type,name,provider,capabilities,status,protocol,evidence_refs,observed_at,observation_hash
      FROM jsonb_to_recordset($1::jsonb) AS incoming(
        id TEXT, node_type TEXT, name TEXT, provider TEXT, capabilities JSONB, status TEXT, protocol TEXT,
        evidence_refs JSONB, observed_at TIMESTAMPTZ, observation_hash TEXT
      )
      ORDER BY id COLLATE "C"
      ON CONFLICT(id) DO UPDATE SET
        name=EXCLUDED.name, provider=EXCLUDED.provider, capabilities=EXCLUDED.capabilities,
        status=EXCLUDED.status, protocol=EXCLUDED.protocol, evidence_refs=EXCLUDED.evidence_refs,
        observed_at=EXCLUDED.observed_at, observation_hash=EXCLUDED.observation_hash
      WHERE ${NODE_TABLE}.observed_at < EXCLUDED.observed_at
      RETURNING id
    `, [JSON.stringify(batch)]);
    for (const row of result.rows) acceptedIds.add(row.id);
  }
  return acceptedIds;
}

async function upsertEdges(edges: AIWebNetworkEdge[], observedAt: string) {
  const rows = edges.map(({ fromNode, toNode, edgeType, capability, evidenceRefs }) => ({
    id: 'edge-' + hash({ fromNode, toNode, edgeType, capability }).slice(0, 32),
    from_node: fromNode, to_node: toNode, edge_type: edgeType, capability, evidence_refs: evidenceRefs, observed_at: observedAt,
    observation_hash: hash({ fromNode, toNode, edgeType, capability, evidenceRefs, observedAt })
  }));
  // Match on the id, which is derived from the same four values. Provider and protocol
  // edges have no capability, and PostgreSQL never treats two NULLs as a conflict.
  // The table also has a unique key on the four values, and DO UPDATE handles a conflict
  // on one key only: two syncs that add the same new edge at once could fail on the other.
  // DO NOTHING without a target covers both keys, so new edges are added first. The
  // update then finds every edge stored.
  let submittedCount = 0;
  let acceptedCount = 0;
  for (const batch of toUpsertBatches(rows, row => row.id)) {
    const write = (onConflict: string) => getPostgresPool().query(`
      INSERT INTO ${EDGE_TABLE}(id,from_node,to_node,edge_type,capability,evidence_refs,observed_at,observation_hash)
      SELECT id,from_node,to_node,edge_type,capability,evidence_refs,observed_at,observation_hash
      FROM jsonb_to_recordset($1::jsonb) AS incoming(
        id TEXT, from_node TEXT, to_node TEXT, edge_type TEXT, capability TEXT,
        evidence_refs JSONB, observed_at TIMESTAMPTZ, observation_hash TEXT
      )
      ORDER BY id COLLATE "C"
      ${onConflict}
    `, [JSON.stringify(batch)]);
    const added = await write('ON CONFLICT DO NOTHING');
    const refreshed = await write(`ON CONFLICT(id) DO UPDATE SET
        evidence_refs=EXCLUDED.evidence_refs, observed_at=EXCLUDED.observed_at, observation_hash=EXCLUDED.observation_hash
      WHERE ${EDGE_TABLE}.observed_at < EXCLUDED.observed_at`);
    submittedCount += batch.length;
    acceptedCount += (added.rowCount ?? 0) + (refreshed.rowCount ?? 0);
  }
  return { submittedCount, acceptedCount };
}

export async function synchronizeAIWebNetwork(actor = 'glorifier-daemon') {
  await initializeAIWebNetwork();
  const observedAt = new Date().toISOString();
  const nodes: Array<AIWebNetworkNode & { observationHash: string }> = [];
  const capabilityEdges: AIWebNetworkEdge[] = [];
  const relationEdges: AIWebNetworkEdge[] = [];
  const addNode = (node: AIWebNetworkNode) => {
    nodes.push({ ...node, observationHash: hash(node) });
    for (const name of node.capabilities) {
      const capability = name.toLowerCase();
      capabilityEdges.push({ fromNode: node.id, toNode: `capability:${capability}`, edgeType: 'capability', capability, evidenceRefs: node.evidenceRefs });
    }
  };

  const errors: string[] = [];
  for (const agent of await listRegisteredAgents()) {
    addNode({
      id: `agent:${agent.id}`, type: 'agent', name: agent.name, provider: agent.provider,
      capabilities: agent.capabilities, status: agent.status, protocol: agent.protocol,
      evidenceRefs: agent.lastVerifiedAt ? [`agent-verified:${agent.id}:${agent.lastVerifiedAt}`] : [], observedAt
    });
  }

  for (const model of await listModelNetworkIdentities(1000)) {
    const id = `model:${model.providerId}:${model.model}`;
    addNode({
      id, type: 'model', name: model.model, provider: model.providerName,
      capabilities: model.capabilities, status: model.state, protocol: null, evidenceRefs: model.evidenceRefs, observedAt
    });
    relationEdges.push({ fromNode: id, toNode: `provider:${model.providerId}`, edgeType: 'provider', capability: null, evidenceRefs: model.evidenceRefs });
  }

  for (const capability of discoverA2ACapabilities()) {
    relationEdges.push({ fromNode: `agent:${capability.agentId}`, toNode: `protocol:${capability.protocol}`, edgeType: 'protocol', capability: null, evidenceRefs: [] });
  }

  // First committed observation wins on timestamp ties; an ambiguous tie is never
  // treated as proof of freshness. Expose acceptance separately from observation.
  const acceptedNodeIds = await upsertNodes(nodes);
  const edgeWrites = await upsertEdges([...capabilityEdges, ...relationEdges], observedAt);
  const observedNodes = [...new Map(nodes.map(node => [node.id, node])).values()]
    .map(node => ({ ...node, writeAccepted: acceptedNodeIds.has(node.id) }));

  const result = {
    ok: errors.length === 0, version: GLORIFIER_AI_WEB_NETWORK_VERSION, actor, observedAt,
    // The existing sync ledger stores unique observed input counts, not global DB totals.
    nodeCount: observedNodes.length, edgeCount: edgeWrites.submittedCount,
    acceptedNodeCount: acceptedNodeIds.size, acceptedEdgeCount: edgeWrites.acceptedCount,
    countEvidence: 'unique-observations-submitted',
    nodeEvidence: 'observed-input-with-write-acceptance-not-current-snapshot',
    nodes: observedNodes,
    protocolSurface: ['/\.well-known/glorifier-agent.json','/api/a2a/manifest','/api/a2a/capabilities'],
    truthBoundary: 'Network presence, discovery, or registration does not prove authorization, reachability, execution, settlement, ownership, or revenue.',
    executionRule: 'Only explicitly authorized capabilities and connections may execute; high-risk and irreversible actions remain human-governed.',
    errors
  };
  await getPostgresPool().query(`INSERT INTO ${SYNC_TABLE}(id,actor,status,node_count,edge_count,errors) VALUES($1,$2,$3,$4,$5,$6::jsonb)`, ['sync-' + crypto.randomUUID(), actor, result.ok ? 'completed' : 'degraded', result.nodeCount, result.edgeCount, JSON.stringify(errors)]);
  return result;
}

export async function runAIWebNetworkCycle(actor = 'glorifier-daemon') {
  const discovery = await runInternetDiscoveryFabricCycle(actor);
  const models = await runModelNetworkDiscovery(actor);
  const opportunities = await run24x7OpportunityDiscoveryCycle(actor);
  const network = await synchronizeAIWebNetwork(actor);
  const outcomes = await listVerifiedOutcomes(100);
  return {
    ok: true, version: GLORIFIER_AI_WEB_NETWORK_VERSION, actor,
    stages: {
      persistentDiscovery: { ok: true, observationCount: discovery.observationCount },
      modelIdentityDiscovery: { ok: true, nodeCount: models.nodeCount, acceptedNodeCount: models.acceptedNodeCount, countEvidence: 'unique-observations-submitted' },
      capabilityAndAgentNetwork: { ok: true, nodeCount: network.nodeCount, edgeCount: network.edgeCount, acceptedNodeCount: network.acceptedNodeCount, acceptedEdgeCount: network.acceptedEdgeCount, countEvidence: network.countEvidence },
      governedOpportunityDiscovery: { ok: true, opportunitiesCreated: opportunities.opportunitiesCreated, findingsObserved: opportunities.findingsObserved },
      verifiedOutcomes: { count: outcomes.filter((x:any) => x.verificationStatus === 'verified').length }
    },
    network,
    truthBoundary: network.truthBoundary
  };
}

export async function getAIWebNetworkSnapshot(limit = 250) {
  await initializeAIWebNetwork();
  const safe = Math.max(1, Math.min(1000, limit));
  const [nodes, edges, opportunities, outcomes] = await Promise.all([
    getPostgresPool().query(`SELECT * FROM ${NODE_TABLE} ORDER BY observed_at DESC LIMIT $1`, [safe]),
    getPostgresPool().query(`SELECT * FROM ${EDGE_TABLE} ORDER BY observed_at DESC LIMIT $1`, [safe * 2]),
    get24x7OpportunityDiscoveryStatus(),
    listVerifiedOutcomes(100)
  ]);
  return {
    ok: true, version: GLORIFIER_AI_WEB_NETWORK_VERSION,
    nodes: nodes.rows, edges: edges.rows,
    opportunities: opportunities.recentRuns,
    opportunityFreshness: opportunities.freshness,
    verifiedOutcomeCount: outcomes.filter((x:any) => x.verificationStatus === 'verified').length,
    evidenceBackedOutcomeCount: outcomes.filter((x:any) => x.verificationStatus === 'evidence_backed').length,
    truthBoundary: 'No evidence means UNKNOWN / NOT VERIFIED. Verified economic outcomes require an authoritative provider receipt bound to the specific transaction and outcome. Unbound references and historical verification claims remain evidence-backed, not verified.'
  };
}

export function getAIWebNetworkPolicy() {
  return {
    architecture: 'GLORIFIER_AI_WEB_NETWORK',
    version: GLORIFIER_AI_WEB_NETWORK_VERSION,
    identity: 'stable provider/model/agent node identities',
    discovery: 'persistent Internet Discovery Fabric + Model Network',
    capabilities: 'capability-indexed routing and discovery',
    collaboration: 'GLORIFIER-A2A-v1 with interoperable A2A/MCP surfaces',
    evidence: 'provenance and evidence before verification',
    opportunities: 'discovery-only until authorization and execution controls pass',
    outcomes: 'external evidence required for VERIFIED',
    humanAuthorityRemainsHighest: true,
    automaticIrreversibleProductionChanges: false,
    automaticFinancialTransfers: false,
    automaticCredentialRotation: false,
    universalInternetControlClaim: false,
    lifecycle: ['OBSERVED','IDENTIFIED','AUTHORIZED','VERIFIED','AVAILABLE','EXECUTABLE','SETTLED'],
    truthStates: ['UNKNOWN','NOT_VERIFIED','DEGRADED','NOT_OBSERVABLE']
  } as const;
}
