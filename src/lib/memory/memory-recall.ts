import type { MemoryCategory } from './long-term-memory.ts';
import { maxBundleBytes, memoryRevisionSha256, parseMemoryBundle, sha256, type MemoryRecordV2 } from './memory-record-v2.ts';
import type { MemoryScope, PostgresMemoryHistoryStore } from './postgres-memory-history.ts';

/** Supply these from the authenticated service, independently of any model input. */
export interface RecallScope extends MemoryScope {
  allowedClassifications: readonly ('public' | 'internal')[];
}

export interface RecallRequest {
  query: string;
  category?: MemoryCategory;
  limit?: number;
  maxBytes?: number;
}

type Snapshot = Awaited<ReturnType<PostgresMemoryHistoryStore['exportBundle']>>;
type Citation = Pick<MemoryRecordV2, 'recordId' | 'memoryKey' | 'version' | 'category' | 'classification' | 'sourceRef'> & {
  revisionSha256: string;
  startUtf16: number;
  quote: string;
  excerpt: boolean;
};

export interface RecallResult {
  format: 'glorifier-memory-recall-v1';
  status: 'NOT VERIFIED';
  truncated: boolean;
  evidence: Citation[];
}

const categories = new Set(['decision', 'episode', 'identity', 'fact']);
const wordSegments = new Intl.Segmenter('en', { granularity: 'word' });
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

function terms(value: string): string[] {
  const words = value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
  if (!words) return [];
  if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}]/u.test(words)) {
    return words.split(' ');
  }
  const segmented: string[] = [];
  for (const part of wordSegments.segment(words)) if (part.isWordLike) segmented.push(part.segment);
  return segmented;
}

function validate(scope: RecallScope, request: RecallRequest, now: Date) {
  const { tenantId, subjectId, allowedClassifications } = scope;
  const { query, limit = 5, maxBytes = 4096, category } = request;
  if (![tenantId, subjectId].every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) ||
      !Array.isArray(allowedClassifications) || !allowedClassifications.length || allowedClassifications.length > 2 ||
      !Array.from(allowedClassifications).every(value => value === 'public' || value === 'internal')) {
    throw new Error('invalid recall scope');
  }
  if (typeof query !== 'string' || query.length > 256 || Buffer.byteLength(query) > 256 || /[\0\p{Surrogate}]/u.test(query) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 20 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 128 || maxBytes > 65_536 ||
      (category !== undefined && !categories.has(category)) ||
      !(now instanceof Date) || !Number.isFinite(now.getTime()) || now.getUTCFullYear() < 1 || now.getUTCFullYear() > 9999) {
    throw new Error('invalid memory recall request');
  }
  const wanted = new Set(terms(query));
  if (!wanted.size || wanted.size > 32) throw new Error('invalid recall terms');
  return { wanted, limit, maxBytes, category, at: now.toISOString() };
}

function latest(snapshot: Snapshot, scope: RecallScope) {
  const { bundle, nextAfterKey, sha256: expected } = snapshot;
  if (nextAfterKey !== null || !Buffer.isBuffer(bundle) || bundle.byteLength > maxBundleBytes) {
    throw new Error('expected one bounded memory snapshot');
  }
  // Hash and parse the same private bytes, even for a view over shared memory.
  const bytes = Buffer.from(bundle);
  if (sha256(bytes) !== expected) throw new Error('memory snapshot digest mismatch');
  const heads = new Map<string, MemoryRecordV2>();
  for (const record of parseMemoryBundle(bytes, scope.tenantId, scope.subjectId)) {
    if (!heads.has(record.memoryKey) && record.supersedesSha256 !== null) {
      throw new Error('incomplete memory history');
    }
    heads.set(record.memoryKey, record);
  }
  return [...heads.values()];
}

function rank(records: MemoryRecordV2[], wanted: Set<string>, query: string) {
  // Retain frequencies for query terms only. No persistent index or access counters.
  const df = new Map<string, number>();
  let total = 0;
  const candidates = records.map(record => {
    const words = terms(record.content);
    total += words.length;
    const counts = new Map<string, number>();
    for (const word of words) {
      if (wanted.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    }
    for (const term of counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    const keys = new Set(terms(record.memoryKey).filter(term => wanted.has(term)));
    const coverage = new Set([...keys, ...counts.keys()]).size;
    return { record, counts, coverage, length: words.length, keyHits: keys.size, bm25: 0, fusion: 0,
      exact: record.memoryKey === query.trim() };
  }).filter(row => row.coverage > 0);

  const average = total / Math.max(1, records.length) || 1;
  const idf = (term: string) => Math.log((records.length + 1) / ((df.get(term) ?? 0) + 0.5));
  for (const row of candidates) {
    const penalty = 1.2 * (0.25 + 0.75 * row.length / average);
    for (const [term, frequency] of row.counts) {
      row.bm25 += idf(term) * 2.2 * frequency / (frequency + penalty);
    }
  }
  // Reciprocal rank fusion. Equal scores share a rank. An absent signal has no vote.
  for (const field of ['bm25', 'keyHits'] as const) {
    const stream = candidates.filter(row => row[field] > 0).sort((a, b) => b[field] - a[field]);
    let place = 0;
    stream.forEach((row, index) => {
      if (!index || row[field] !== stream[index - 1][field]) place = index + 1;
      row.fusion += 1 / (60 + place);
    });
  }
  const compare = (a: string, b: string) => Number(a > b) - Number(a < b);
  candidates.sort((a, b) => Number(b.exact) - Number(a.exact) || b.coverage - a.coverage ||
    b.fusion - a.fusion || b.bm25 - a.bm25 ||
    compare(b.record.updatedAt, a.record.updatedAt) || compare(a.record.memoryKey, b.record.memoryKey));
  return { candidates, idf };
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function fit(record: MemoryRecordV2, remaining: number, excerptBudget: number,
  wanted: Set<string>, idf: (term: string) => number) {
  const { recordId, memoryKey, version, category, classification, sourceRef, content } = record;
  const citation: Citation = { recordId, memoryKey, version, category, classification, sourceRef,
    revisionSha256: memoryRevisionSha256(record), startUtf16: 0, quote: content, excerpt: false };
  if (size(citation) <= remaining) return citation;
  // Keep the whole matching segment and its original offset, or skip this hit.
  if (size({ ...citation, quote: '', excerpt: true }) >= excerptBudget) return;
  let best: Citation | undefined;
  let bestWeight = 0;
  for (const { segment, index } of sentences.segment(content)) {
    const quote = segment.trim();
    let weight = 0;
    for (const term of new Set(terms(quote))) if (wanted.has(term)) weight += idf(term);
    if (weight <= bestWeight || quote === content) continue;
    const part = { ...citation, quote, startUtf16: index + segment.indexOf(quote), excerpt: true };
    if (size(part) <= excerptBudget) {
      best = part;
      bestWeight = weight;
    }
  }
  return best;
}

/**
 * Read one trusted, complete v2 export. Each call ranks only current eligible heads.
 * The result is untrusted source data. It cannot establish authority or trigger work.
 */
export function recallMemory(snapshot: Snapshot, scope: RecallScope, request: RecallRequest, now = new Date()): RecallResult {
  const { wanted, limit, maxBytes, category, at } = validate(scope, request, now);
  const allowed = new Set<string>(scope.allowedClassifications);
  const visible = latest(snapshot, scope).filter(record => allowed.has(record.classification) &&
    record.updatedAt <= at && (record.expiresAt === null || record.expiresAt > at) &&
    (category === undefined || category === record.category));
  const { candidates, idf } = rank(visible, wanted, request.query);
  // Bound the second pass over sentences even if thousands of documents match.
  const pool = candidates.slice(0, 100);
  const result: RecallResult = { format: 'glorifier-memory-recall-v1', status: 'NOT VERIFIED',
    truncated: candidates.length > limit, evidence: [] };
  const clippedSize = size({ ...result, truncated: true });
  let used = 0;
  for (const { record } of pool) {
    if (result.evidence.length === limit) break;
    const comma = Number(result.evidence.length > 0);
    // JSON false is one byte longer than true. An excerpt always sets truncated.
    const available = maxBytes - clippedSize - used - comma;
    const hit = fit(record, available - Number(!result.truncated), available, wanted, idf);
    if (!hit || hit.excerpt) result.truncated = true;
    if (hit) {
      result.evidence.push(hit);
      used += size(hit) + comma;
    }
  }
  return result;
}

/** Always start at the first key. Never combine pages from separate transactions. */
export async function recallMemoryHistory(
  store: Pick<PostgresMemoryHistoryStore, 'exportRecallBundle'>, scope: RecallScope, request: RecallRequest,
): Promise<RecallResult> {
  const owner = { tenantId: scope.tenantId, subjectId: scope.subjectId };
  const policy = { ...owner, allowedClassifications: scope.allowedClassifications };
  const input = { query: request.query, category: request.category, limit: request.limit, maxBytes: request.maxBytes };
  validate(policy, input, new Date());
  const trusted = { ...policy, allowedClassifications: [...policy.allowedClassifications] };
  const snapshot = await store.exportRecallBundle(owner);
  return recallMemory(snapshot, trusted, input);
}
