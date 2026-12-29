// Bounded offline triage of caller-labelled claims. Labels are untrusted
// observations, not semantic entailment, source independence or permission.
import { types } from 'node:util';
import { evaluateKnowledgeFreshness } from './knowledge-evaluation.mjs';
import { WORLD_KNOWLEDGE_BATCH_LIMITS, prepareRegisteredKnowledgeCandidate } from './world-knowledge.mjs';

const CLAIM_ID = /^[a-z0-9](?:[a-z0-9_.:-]{0,95})$/u;
const POSITIONS = new Set(['SUPPORTS', 'CONTRADICTS', 'INCONCLUSIVE']);
const KEYS = ['claimId', 'position', 'observation'];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function readLabels(items) {
  if (types.isProxy(items) || !Array.isArray(items) || Object.getPrototypeOf(items) !== Array.prototype ||
      items.length < 1 || items.length > WORLD_KNOWLEDGE_BATCH_LIMITS.maxObservations ||
      Reflect.ownKeys(items).length !== items.length + 1) throw new Error('invalid claim evidence batch');
  const labels = [];
  for (let i = 0; i < items.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(items, i);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid claim evidence label');
    const item = descriptor.value;
    if (!item || typeof item !== 'object' || types.isProxy(item) ||
        Object.getPrototypeOf(item) !== Object.prototype) throw new Error('invalid claim evidence label');
    const fields = Object.getOwnPropertyDescriptors(item);
    if (Reflect.ownKeys(fields).length !== KEYS.length || !KEYS.every(key =>
      Object.hasOwn(fields, key) && Object.hasOwn(fields[key], 'value'))) throw new Error('invalid claim evidence label');
    const {claimId, position, observation} = item;
    if (typeof claimId !== 'string' || !CLAIM_ID.test(claimId) ||
        typeof position !== 'string' || !POSITIONS.has(position)) throw new Error('invalid claim or position');
    labels.push({claimId, position, observation});
  }
  return labels;
}

// A pair of distinct catalog labels, origins and source-byte hashes is only a
// useful diversity signal. Syndication, organizational affiliation and
// common underlying evidence still require independent human verification.
function uniqueCurrentPair(entries) {
  const support = entries.filter(entry => entry.position === 'SUPPORTS' && entry.freshness === 'RECENT_METADATA');
  return support.some((a, index) => support.slice(index + 1).some(b =>
    a.organization !== b.organization && a.sourceId !== b.sourceId &&
    a.sourceOrigin !== b.sourceOrigin && a.sourceSha256 !== b.sourceSha256));
}

/**
 * Preserve contradictory and inconclusive caller labels, stable candidate
 * identities and source provenance for subsequent independent review.
 * Reuse the canonical intake/freshness validation (32 labels / aggregate
 * 2 MiB), not an alternative memory format. No fetch, ledger or writes.
 */
export function prepareKnowledgeClaimReview(items, asOf, maxAgeMs) {
  const labels = readLabels(items);
  const freshness = evaluateKnowledgeFreshness(labels.map(item => item.observation), asOf, maxAgeMs);
  const now = Date.parse(asOf);
  const claims = new Map();
  for (const item of labels) {
    const candidate = prepareRegisteredKnowledgeCandidate(item.observation);
    const reference = candidate.catalogReference;
    const content = JSON.parse(candidate.memoryCandidate.content);
    const memoryKey = candidate.memoryCandidate.memoryKey;
    const entry = {
      position: item.position,
      memoryKey,
      sourceId: reference.sourceId,
      organization: reference.organization,
      sourceUrl: candidate.memoryCandidate.sourceRef,
      sourceOrigin: new URL(candidate.memoryCandidate.sourceRef).origin,
      sourceSha256: content.sourceSha256,
      catalogSha256: reference.catalogSha256,
      latestObservedAt: candidate.observedAt,
    };
    if (!claims.has(item.claimId)) claims.set(item.claimId, new Map());
    const group = claims.get(item.claimId);
    const key = JSON.stringify([item.position, memoryKey]);
    const prior = group.get(key);
    if (!prior || entry.latestObservedAt > prior.latestObservedAt) group.set(key, entry);
  }
  const claimReviews = [...claims.entries()].sort(([a], [b]) => compare(a, b)).map(([claimId, group]) => {
    const entries = [...group.values()].sort((a, b) =>
      compare(a.memoryKey, b.memoryKey) || compare(a.position, b.position)).map(entry => ({
      ...entry,
      freshness: now - Date.parse(entry.latestObservedAt) <= maxAgeMs ? 'RECENT_METADATA' : 'STALE_METADATA',
    }));
    const supports = entries.filter(entry => entry.position === 'SUPPORTS').length;
    const contradicts = entries.filter(entry => entry.position === 'CONTRADICTS').length;
    const inconclusive = entries.length - supports - contradicts;
    const diverseRecentSupportLabels = uniqueCurrentPair(entries);
    return {
      claimId, supports, contradicts, inconclusive,
      diverseRecentSupportLabels,
      reviewDisposition: supports && contradicts ? 'CONFLICTING_LABELS_REVIEW_REQUIRED'
        : contradicts ? 'CONTRADICTORY_LABELS_ONLY'
          : diverseRecentSupportLabels ? 'DIVERSE_SUPPORT_LABELS_REVIEW_REQUIRED'
            : 'INSUFFICIENT_LABEL_DIVERSITY',
      entries,
    };
  });
  return {
    schema: 'glorifier.knowledge-claim-review.v1',
    asOf, maxAgeMs, inputCount: freshness.observationCount,
    distinctMemoryCandidateCount: freshness.candidateCount,
    distinctClaimCandidatePositionCount: claimReviews.reduce((total, claim) => total + claim.entries.length, 0),
    claimReviews,
    evidence: 'NOT VERIFIED',
    semanticEntailmentVerified: false,
    sourceIndependenceVerified: false,
    sourceAuthenticityVerified: false,
    acquisitionAuthorized: false,
    persistenceAuthorized: false,
    publicationAuthorized: false,
    executionAuthorized: false,
  };
}
