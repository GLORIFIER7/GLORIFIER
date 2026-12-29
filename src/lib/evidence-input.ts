import type { EvidenceEdge, EvidenceNodeType } from './governance/evidence-graph';

/** The caller sent something that cannot be recorded as evidence. Safe to show to the caller. */
export class EvidenceInputError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'EvidenceInputError';
  }
}

const NODE_TYPES: ReadonlySet<string> = new Set<EvidenceNodeType>([
  'observation', 'opportunity', 'analysis', 'decision', 'authorization', 'action',
  'external-result', 'evidence', 'verification', 'economic-outcome',
]);

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new EvidenceInputError(`${field} must be a non-empty string`);
  return value.trim();
}

function object(value: unknown, field: string): Fields {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) throw new EvidenceInputError(`${field} must be an object`);
  return value;
}

export function readEvidenceNodeInput(body: unknown): { type: EvidenceNodeType; payload: Fields; ref?: string } {
  const input = object(body, 'body');
  const type = text(input.type, 'type');
  if (!NODE_TYPES.has(type)) throw new EvidenceInputError(`type must be one of: ${[...NODE_TYPES].join(', ')}`);
  return {
    type: type as EvidenceNodeType,
    payload: object(input.payload, 'payload'),
    ...(input.ref === undefined || input.ref === null || input.ref === '' ? {} : { ref: text(input.ref, 'ref') }),
  };
}

export function readEvidenceEdgeInput(body: unknown): EvidenceEdge {
  const input = object(body, 'body');
  return { from: text(input.from, 'from'), to: text(input.to, 'to'), relation: text(input.relation ?? 'supports', 'relation') };
}

/**
 * An outcome keeps only what the caller stated. An authorization needs both who gave it and when;
 * without them the outcome is stored as not authorized, never as authorized by the owner just now.
 */
export function readOutcomeInput(body: unknown) {
  const input = object(body, 'body');
  const evidence = input.evidence ?? [];
  if (!Array.isArray(evidence) || evidence.length > 100 || !evidence.every(isObject)) {
    throw new EvidenceInputError('evidence must be a list of at most 100 objects');
  }
  const hasAuthorizer = input.authorizedBy !== undefined && input.authorizedBy !== null;
  const hasTime = input.authorizationAt !== undefined && input.authorizationAt !== null;
  if (hasAuthorizer !== hasTime) throw new EvidenceInputError('authorizedBy and authorizationAt must be given together');
  let authorizationAt: string | null = null;
  if (hasTime) {
    const time = Date.parse(text(input.authorizationAt, 'authorizationAt'));
    if (!Number.isFinite(time) || time > Date.now() + 60_000) throw new EvidenceInputError('authorizationAt must be a past ISO-8601 time');
    authorizationAt = new Date(time).toISOString();
  }
  return {
    opportunityRef: text(input.opportunityRef, 'opportunityRef'),
    governanceEventId: input.governanceEventId ? text(input.governanceEventId, 'governanceEventId') : null,
    observedWhat: object(input.observedWhat, 'observedWhat'),
    opportunityWhat: object(input.opportunityWhat, 'opportunityWhat'),
    actionWhat: object(input.actionWhat, 'actionWhat'),
    authorizedBy: hasAuthorizer ? text(input.authorizedBy, 'authorizedBy') : null,
    authorizationAt,
    evidence,
    economicOutcome: object(input.economicOutcome, 'economicOutcome'),
  };
}
