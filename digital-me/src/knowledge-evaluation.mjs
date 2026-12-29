// Offline evidence summary of bounded candidate batches. Observation timestamps
// are caller-supplied metadata, not authenticated acquisition or admission receipts.
import { prepareRegisteredKnowledgeBatch } from './world-knowledge.mjs';

const MAX_REFRESH_AGE_MS = 365 * 24 * 60 * 60 * 1000;

function canonicalTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    throw new Error('invalid evaluation time');
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) {
    throw new Error('invalid evaluation time');
  }
  return timestamp;
}

/** Evaluate freshness of already supplied, unverified candidate metadata only.
 * A deterministic caller-provided evaluation clock makes replay comparable.
 * This is not a scheduler, acquisition, retrieval benchmark or durable store.
 */
export function evaluateKnowledgeFreshness(observations, asOf, maxAgeMs) {
  const now = canonicalTime(asOf);
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 || maxAgeMs > MAX_REFRESH_AGE_MS) {
    throw new Error('invalid evaluation age limit');
  }
  const batch = prepareRegisteredKnowledgeBatch(observations);
  const sources = new Set();
  const candidates = batch.candidates.map(({candidate, observationTimes}) => {
    const observed = observationTimes.map(canonicalTime);
    if (observed.some(timestamp => timestamp > now)) throw new Error('future observation time');
    const latest = Math.max(...observed);
    const ageMs = now - latest;
    const sourceId = candidate.catalogReference.sourceId;
    sources.add(sourceId);
    return {
      sourceId,
      memoryKey: candidate.memoryCandidate.memoryKey,
      latestObservedAt: new Date(latest).toISOString(),
      ageMs,
      freshness: ageMs <= maxAgeMs ? 'RECENT_METADATA' : 'STALE_METADATA',
    };
  });
  const recentCount = candidates.filter(entry => entry.freshness === 'RECENT_METADATA').length;
  return {
    schema: 'glorifier.knowledge-freshness-evaluation.v1',
    asOf,
    maxAgeMs,
    observedSourceCount: sources.size,
    observationCount: batch.inputCount,
    candidateCount: batch.distinctCount,
    duplicateCount: batch.duplicateCount,
    duplicateSuppressionRatio: batch.duplicateCount / batch.inputCount,
    recentCount,
    staleCount: candidates.length - recentCount,
    candidates,
    evidence: 'NOT VERIFIED',
    sourceAuthenticityVerified: false,
    acquisitionAuthorized: false,
    persistenceAuthorized: false,
    executionAuthorized: false,
  };
}
