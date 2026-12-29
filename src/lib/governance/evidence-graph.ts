import { randomUUID } from 'node:crypto';
import { getPostgresPool } from '../db/postgres';
import { appendProvenanceEvent, type ProvenanceEvent } from './provenance';

export type EvidenceNodeType = 'observation' | 'opportunity' | 'analysis' | 'decision' | 'authorization' | 'action' | 'external-result' | 'evidence' | 'verification' | 'economic-outcome';
export interface EvidenceNode { id: string; type: EvidenceNodeType; ref?: string; payload: Record<string, unknown>; createdAt: string; }
export interface EvidenceEdge { from: string; to: string; relation: string; }
export interface EvidenceGraph {
  nodes: EvidenceNode[];
  edges: EvidenceEdge[];
  /** True when older records exist than this read returned. */
  truncated: boolean;
}

// The graph has no store of its own. Each node and link is one record in the provenance ledger,
// and a read rebuilds the graph from those records, so a restart or a second server changes nothing.
const READ_LIMIT = 1000;
type GraphRecord = Pick<ProvenanceEvent, 'type' | 'payload' | 'sourceRef' | 'createdAt'>;

export function evidenceGraphFromRecords(records: readonly GraphRecord[]): Omit<EvidenceGraph, 'truncated'> {
  const nodes = new Map<string, EvidenceNode>();
  const edges: EvidenceEdge[] = [];
  for (const { type, payload, sourceRef, createdAt } of records) {
    const id = payload.evidenceNodeId;
    // The first record of an id stands; a later one cannot rewrite the evidence.
    if (typeof id !== 'string' || nodes.has(id)) continue;
    nodes.set(id, {
      id, type: type as EvidenceNodeType, ...(sourceRef ? { ref: sourceRef } : {}),
      payload: (payload.payload ?? {}) as Record<string, unknown>, createdAt,
    });
  }
  for (const { payload } of records) {
    const edge = payload.evidenceEdge as EvidenceEdge | undefined;
    if (edge && nodes.has(edge.from) && nodes.has(edge.to)) edges.push({ from: edge.from, to: edge.to, relation: edge.relation });
  }
  return { nodes: [...nodes.values()], edges };
}

async function readLedger(sql: string, values: unknown[]): Promise<Array<Record<string, any>>> {
  try {
    return (await getPostgresPool().query(sql, values)).rows;
  } catch (error) {
    // The ledger creates its table with the first record. Before that there is no evidence.
    if ((error as { code?: string }).code === '42P01') return [];
    throw error;
  }
}

export async function getEvidenceGraph(limit = READ_LIMIT): Promise<EvidenceGraph> {
  const rows = await readLedger(
    // A repeated id is left out here too: its first record may be older than this read reaches.
    `SELECT event_type, source_ref, payload, created_at FROM glorifier_provenance_events entry
     WHERE payload->'evidenceEdge' IS NOT NULL OR (payload->>'evidenceNodeId' IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM glorifier_provenance_events earlier
       WHERE earlier.payload->>'evidenceNodeId' = entry.payload->>'evidenceNodeId' AND earlier.sequence < entry.sequence))
     ORDER BY sequence DESC LIMIT $1`, [limit + 1]);
  const records = rows.slice(0, limit).reverse().map(row => ({
    type: row.event_type, payload: row.payload, sourceRef: row.source_ref ?? undefined,
    createdAt: new Date(row.created_at).toISOString(),
  }));
  return { ...evidenceGraphFromRecords(records), truncated: rows.length > limit };
}

export async function hasEvidenceNodes(...ids: string[]): Promise<boolean> {
  const wanted = [...new Set(ids)];
  const rows = await readLedger(
    `SELECT count(DISTINCT payload->>'evidenceNodeId')::int AS found FROM glorifier_provenance_events
     WHERE payload->>'evidenceNodeId' = ANY($1::text[])`, [wanted]);
  return rows[0]?.found === wanted.length;
}

export async function recordEvidenceNode(
  input: { type: EvidenceNodeType; payload: Record<string, unknown>; ref?: string }, actorId: string,
): Promise<{ node: EvidenceNode; provenance: ProvenanceEvent }> {
  const provenance = await appendProvenanceEvent(input.type, actorId,
    { evidenceNodeId: `ev-${randomUUID()}`, payload: input.payload }, { sourceRef: input.ref });
  return { node: evidenceGraphFromRecords([provenance]).nodes[0], provenance };
}

export async function linkEvidence(edge: EvidenceEdge, actorId: string): Promise<{ edge: EvidenceEdge; provenance: ProvenanceEvent }> {
  return { edge, provenance: await appendProvenanceEvent('evidence', actorId, { evidenceEdge: { ...edge } }) };
}
