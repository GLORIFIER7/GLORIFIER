export type EvidenceNodeType = 'observation' | 'opportunity' | 'analysis' | 'decision' | 'authorization' | 'action' | 'external-result' | 'evidence' | 'verification' | 'economic-outcome';
export interface EvidenceNode { id: string; type: EvidenceNodeType; ref?: string; payload: Record<string, unknown>; createdAt: string; }
export interface EvidenceEdge { from: string; to: string; relation: string; }
const nodes = new Map<string, EvidenceNode>(); const edges: EvidenceEdge[] = [];
/** Record the node durably first, so the graph never shows a node whose record failed. */
export async function recordEvidenceNode<T>(
  input: { type: EvidenceNodeType; payload: Record<string, unknown>; ref?: string },
  record: (node: EvidenceNode) => Promise<T>,
): Promise<{ node: EvidenceNode; provenance: T }> {
  const node: EvidenceNode = { id: 'ev-' + crypto.randomUUID(), ...input, createdAt: new Date().toISOString() };
  const provenance = await record(node);
  nodes.set(node.id, node);
  return { node, provenance };
}
export const hasEvidenceNode = (id: string): boolean => nodes.has(id);
export function linkEvidence(from: string, to: string, relation: string) {
  if (!nodes.has(from) || !nodes.has(to)) throw new Error('Both evidence nodes must exist before linking.');
  const edge = { from, to, relation }; edges.push(edge); return edge;
}
export function getEvidenceGraph() { return { nodes: Array.from(nodes.values()), edges: [...edges] }; }
