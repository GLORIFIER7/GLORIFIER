import crypto from 'node:crypto';
import { DatabaseError, type PoolClient } from 'pg';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { isBrandPhrase, isBrandTermId, MAX_MONITORED_TERMS } from './brand-monitor-contract.mjs';

export type BrandTermType = 'brand' | 'phrase' | 'slogan' | 'product' | 'domain' | 'social_handle';
export type BrandObservationClassification = 'owned_or_authorized' | 'likely_unrelated' | 'possible_confusion_or_infringement' | 'needs_review';
export type BrandReviewStatus = 'new' | 'reviewed' | 'dismissed' | 'escalated';

export interface BrandTerm {
  id: string; term: string; termType: BrandTermType; status: 'monitored' | 'archived';
  jurisdictions: string[]; ownershipEvidence: string[]; notes: string | null;
}
export interface BrandObservation {
  id: string; termId: string; sourceType: string; sourceUrl: string; sourceName: string;
  observedAt: string; matchedText: string; context: string; classification: BrandObservationClassification;
  confidence: number; evidenceHash: string; reviewStatus: BrandReviewStatus;
}

export const DEFAULT_BRAND_TERMS: BrandTerm[] = [
  { id:'glorifier', term:'GLORIFIER', termType:'brand', status:'monitored', jurisdictions:[], ownershipEvidence:[], notes:'Primary brand term; legal status must be verified per jurisdiction.' },
  { id:'glorifier-services', term:'Glorifier Services', termType:'brand', status:'monitored', jurisdictions:[], ownershipEvidence:[], notes:null },
  { id:'glorifier-services-advertising', term:'Glorifier Services Advertising', termType:'brand', status:'monitored', jurisdictions:[], ownershipEvidence:[], notes:null },
  { id:'glorifier-ai', term:'GLORIFIER AI', termType:'product', status:'monitored', jurisdictions:[], ownershipEvidence:[], notes:null },
];

export async function initializeBrandMonitorTables() {
  const db = getPostgresPool();
  await applySchema(db, `
    CREATE TABLE IF NOT EXISTS brand_terms (
      id TEXT PRIMARY KEY, term TEXT NOT NULL UNIQUE, term_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'monitored', jurisdictions JSONB NOT NULL DEFAULT '[]',
      ownership_evidence JSONB NOT NULL DEFAULT '[]', notes TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS brand_observations (
      id TEXT PRIMARY KEY, term_id TEXT NOT NULL REFERENCES brand_terms(id) ON DELETE CASCADE,
      source_type TEXT NOT NULL, source_url TEXT NOT NULL, source_name TEXT NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL, matched_text TEXT NOT NULL, context TEXT NOT NULL DEFAULT '',
      classification TEXT NOT NULL, confidence NUMERIC(5,4) NOT NULL DEFAULT 0,
      evidence_hash TEXT NOT NULL, review_status TEXT NOT NULL DEFAULT 'new',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_brand_observations_term_time ON brand_observations(term_id, observed_at DESC);
    CREATE TABLE IF NOT EXISTS brand_alerts (
      id TEXT PRIMARY KEY, observation_id TEXT NOT NULL REFERENCES brand_observations(id) ON DELETE CASCADE,
      severity TEXT NOT NULL, reason TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      acknowledged_at TIMESTAMPTZ, action_status TEXT NOT NULL DEFAULT 'pending'
    );
  `);
  for (const term of DEFAULT_BRAND_TERMS) {
    await db.query(`INSERT INTO brand_terms(id,term,term_type,status,jurisdictions,ownership_evidence,notes)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [term.id, term.term, term.termType, term.status, JSON.stringify(term.jurisdictions), JSON.stringify(term.ownershipEvidence), term.notes]);
  }
  // A concurrent insert can conflict on either unique index. Check the resulting
  // IDs in a fresh snapshot so a different term cannot silently claim a default ID.
  const ids = DEFAULT_BRAND_TERMS.map(term => term.id);
  const { rows } = await db.query<{ id: string; term: string }>(
    `SELECT id, term FROM brand_terms WHERE id IN (${ids.map((_, i) => '$' + (i + 1)).join(',')})`, ids);
  const stored = new Map(rows.map(row => [row.id, row.term]));
  if (DEFAULT_BRAND_TERMS.some(({ id, term }) => stored.has(id) && stored.get(id) !== term)) {
    throw new Error('Default brand term ID conflict');
  }
}

export async function listBrandTerms(): Promise<BrandTerm[]> {
  await initializeBrandMonitorTables();
  const r = await getPostgresPool().query('SELECT id,term,term_type,status,jurisdictions,ownership_evidence,notes FROM brand_terms ORDER BY term');
  return r.rows.map(x=>({id:x.id,term:x.term,termType:x.term_type,status:x.status,jurisdictions:x.jurisdictions||[],ownershipEvidence:x.ownership_evidence||[],notes:x.notes}));
}

export class InvalidBrandTerm extends Error {}
export class BrandTermLimitReached extends Error {}
export class BrandTermConflict extends Error {}

type BrandTermInput = Partial<BrandTerm> & { term: string };
const BRAND_TERM_UNIQUE_CONSTRAINTS = new Set(['brand_terms_pkey', 'brand_terms_term_key']);

/** Only the two registry uniqueness constraints indicate a caller conflict.
 * Keep unrelated database failures out of the public 409 contract. */
const isBrandTermConflict = (error: unknown): boolean => {
  return error instanceof DatabaseError && error.code === '23505' && error.table === 'brand_terms' &&
    BRAND_TERM_UNIQUE_CONSTRAINTS.has(error.constraint ?? '');
};

/** One transaction: the row is returned only after PostgreSQL confirms the commit. */
const storeBrandTerm = async (db: PoolClient, id: string, term: string, input: BrandTermInput) => {
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  await db.query("SET LOCAL lock_timeout = '5s'");
  // Serialize changes to this small registry. A fresh statement after the
  // lock sees the last writer, including a race for the final scan slot.
  await db.query('LOCK TABLE brand_terms IN SHARE ROW EXCLUSIVE MODE');
  const { rows } = await db.query(`INSERT INTO brand_terms(id,term,term_type,status,jurisdictions,ownership_evidence,notes)
    SELECT $1,$2,$3,'monitored',$4,$5,$6
    WHERE (SELECT count(*) FROM brand_terms WHERE status='monitored') < $7
    RETURNING id,term,term_type,status,jurisdictions,ownership_evidence,notes`,
  [id, term, input.termType || 'phrase', JSON.stringify(input.jurisdictions || []),
    JSON.stringify(input.ownershipEvidence || []), input.notes || null, MAX_MONITORED_TERMS]);
  if (!rows.length) throw new BrandTermLimitReached('Monitored term limit reached');
  if ((await db.query('COMMIT')).command !== 'COMMIT') throw new Error('Brand term was not committed');
  const stored = rows[0];
  return { id: stored.id, term: stored.term, termType: stored.term_type, status: stored.status,
    jurisdictions: stored.jurisdictions, ownershipEvidence: stored.ownership_evidence, notes: stored.notes };
};

export async function addBrandTerm(input: BrandTermInput) {
  const id = input?.id ?? `term-${crypto.randomUUID()}`;
  const term = input?.term;
  if (!isBrandTermId(id) || !isBrandPhrase(term)) throw new InvalidBrandTerm('Invalid brand term or ID');
  await initializeBrandMonitorTables();
  const db = await getPostgresPool().connect();
  let discard = false;
  try {
    return await storeBrandTerm(db, id, term.trim(), input);
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { discard = true; }
    if (isBrandTermConflict(error)) throw new BrandTermConflict('Brand term or ID already exists');
    throw error;
  } finally {
    db.release(discard);
  }
}

/** PostgreSQL-compatible RFC 3339 subset: a real calendar date, known
 * explicit offset, whole seconds 00–59, and at most microsecond precision.
 * Reject loose Date.parse forms rather than normalize invalid evidence.
 */
export function isBrandObservationTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 32) return false;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!parts || parts[0] !== value) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offset] = parts;
  const [year, month, day, hour, minute, second] = [yearText, monthText, dayText, hourText, minuteText, secondText].map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > (daysInMonth[month-1] ?? 0)
      || hour > 23 || minute > 59 || second > 59 || offset === '-00:00') return false;
  if (offset.toUpperCase() !== 'Z') {
    const [offsetHour, offsetMinute] = offset.slice(1).split(':').map(Number);
    // PostgreSQL rejects time zone displacement beyond 15:59. Reject before
    // any write instead of converting an otherwise syntactic offset in SQL.
    if (offsetHour > 15 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

const BRAND_CLASSIFICATIONS = new Set<BrandObservationClassification>([
  'owned_or_authorized', 'likely_unrelated', 'possible_confusion_or_infringement', 'needs_review',
]);

/** Serialize the exact deduplication identity across cooperating writers without
 * migrating or deleting historical duplicate evidence. Observation and alert
 * commit together, including on retries after a failed insert.
 */
export async function recordBrandObservation(input: Omit<BrandObservation,'id'|'evidenceHash'|'reviewStatus'>) {
  if (!BRAND_CLASSIFICATIONS.has(input.classification)) throw new Error('Invalid brand observation classification');
  if (!isBrandObservationTimestamp(input.observedAt)) throw new Error('Invalid brand observation timestamp');
  await initializeBrandMonitorTables();
  const deduplicationKey = JSON.stringify([input.termId, input.sourceUrl, input.matchedText]);
  // A hash collision merely serializes different findings; equality remains the
  // exact tuple comparison. Scope the advisory lock to this application feature.
  const lockKey = crypto.createHash('sha256').update('brand-observation-v1:').update(deduplicationKey).digest().readBigInt64BE(0).toString();
  const db = await getPostgresPool().connect();
  let discard = false;
  try {
    await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
    // Must be a separate statement AFTER acquiring the lock so READ COMMITTED
    // observes the preceding writer's committed record.
    const known = await db.query(`SELECT o.id, o.classification, o.review_status,
      EXISTS(SELECT 1 FROM brand_alerts a JOIN brand_observations existing ON existing.id=a.observation_id
        WHERE existing.term_id=$1 AND existing.source_url=$2 AND existing.matched_text=$3) AS has_alert
      FROM brand_observations o WHERE o.term_id=$1 AND o.source_url=$2 AND o.matched_text=$3
      ORDER BY (o.classification='possible_confusion_or_infringement' AND o.review_status='new') DESC, o.created_at, o.id
      LIMIT 1`, [input.termId,input.sourceUrl,input.matchedText]);
    const existing = known.rows[0];
    if (existing) {
      // Recover legacy rows created by the former non-atomic writer. The stored
      // classification and unreviewed state, not a new scan's assertion, are
      // authoritative for whether an alert is missing. A prior alert anywhere
      // in the exact duplicate group (even acknowledged) prevents re-alerting.
      if (existing.classification === 'possible_confusion_or_infringement'
          && existing.review_status === 'new' && !existing.has_alert) {
        const repaired = await db.query(`INSERT INTO brand_alerts(id,observation_id,severity,reason)
          VALUES($1,$2,'high',$3) RETURNING id`,
          [`alert-${crypto.randomUUID()}`, existing.id, 'Possible brand confusion or infringement requires human/legal review.']);
        if (repaired.rowCount !== 1) throw new Error('Legacy brand alert was not stored');
      }
      await db.query('COMMIT');
      return null;
    }
    const evidenceHash = crypto.createHash('sha256').update(JSON.stringify({
      termId:input.termId, sourceUrl:input.sourceUrl, observedAt:input.observedAt, matchedText:input.matchedText, context:input.context
    })).digest('hex');
    const id = `obs-${crypto.randomUUID()}`;
    const r = await db.query(`INSERT INTO brand_observations
      (id,term_id,source_type,source_url,source_name,observed_at,matched_text,context,classification,confidence,evidence_hash,review_status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'new') RETURNING *`,
      [id,input.termId,input.sourceType,input.sourceUrl,input.sourceName,input.observedAt,input.matchedText,input.context,input.classification,input.confidence,evidenceHash]);
    if (r.rowCount !== 1 || !r.rows[0]) throw new Error('Brand observation was not stored');
    if (input.classification==='possible_confusion_or_infringement') {
      const alert = await db.query(`INSERT INTO brand_alerts(id,observation_id,severity,reason) VALUES($1,$2,'high',$3) RETURNING id`,
        [`alert-${crypto.randomUUID()}`,id,'Possible brand confusion or infringement requires human/legal review.']);
      if (alert.rowCount !== 1) throw new Error('Brand alert was not stored');
    }
    await db.query('COMMIT');
    return r.rows[0];
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    db.release(discard);
  }
}

export async function listBrandObservations(limit=100): Promise<BrandObservation[]> {
  await initializeBrandMonitorTables();
  const r=await getPostgresPool().query(`SELECT id,term_id,source_type,source_url,source_name,observed_at,matched_text,context,classification,confidence,evidence_hash,review_status
    FROM brand_observations ORDER BY observed_at DESC LIMIT $1`,[Math.min(Math.max(limit,1),500)]);
  return r.rows.map(x=>({...x,observedAt:new Date(x.observed_at).toISOString(),confidence:Number(x.confidence)}));
}

export async function listBrandAlerts(limit=100) {
  await initializeBrandMonitorTables();
  const r=await getPostgresPool().query(`SELECT id,observation_id,severity,reason,created_at,acknowledged_at,action_status
    FROM brand_alerts ORDER BY created_at DESC LIMIT $1`,[Math.min(Math.max(limit,1),500)]);
  return r.rows.map(x=>({...x,createdAt:new Date(x.created_at).toISOString(),acknowledgedAt:x.acknowledged_at?new Date(x.acknowledged_at).toISOString():null}));
}

const OWN_GITHUB_ACCOUNTS: ReadonlySet<string> = new Set(['glorifier7', 'glorifier3890']);

/** owner/name of a canonical GitHub repository page that is not ours, or null. */
const thirdPartyRepository = (sourceUrl: string): string | null => {
  let url: URL;
  try { url = new URL(sourceUrl); } catch { return null; }
  if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) return null;
  const repository = /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/?$/.exec(url.pathname);
  if (!repository || OWN_GITHUB_ACCOUNTS.has(repository[1].toLowerCase())) return null;
  return `${repository[1]}/${repository[2]}`;
};

/** A narrow possible-confusion signal, not a finding of infringement or ownership.
 * The scanner provides the public repository full_name followed by its description.
 * Issue titles, negated or incidental mentions, and noncanonical URLs do not qualify.
 */
function claimsOfficialBrand(term: string, sourceUrl: string, context: string): boolean {
  const repository = thirdPartyRepository(sourceUrl);
  if (!repository || !context.toLowerCase().startsWith(`${repository.toLowerCase()} `)) return false;
  const description = context.slice(repository.length + 1).trimStart();
  const claim = /^official\s+/i.exec(description);
  if (!claim) return false;
  const rest = description.slice(claim[0].length).toLowerCase();
  const brand = term.toLowerCase();
  return brand.length > 0 && rest.startsWith(brand) &&
    !/^[\p{L}\p{N}_]/u.test(rest.slice(brand.length));
}

export function classifyBrandMatch(term:string, matchedText:string, sourceUrl:string, context = ''): BrandObservationClassification {
  const lower=matchedText.toLowerCase();
  if (lower === term.toLowerCase()) {
    return claimsOfficialBrand(term, sourceUrl, context) ? 'possible_confusion_or_infringement' : 'needs_review';
  }
  // A page's self-description cannot prove official status, authorization or ownership.
  if (/official|authorized|partner|owned by glorifier/i.test(lower)) return 'needs_review';
  if (/github\.com\/glorifier7/i.test(sourceUrl) || /glorifier/i.test(sourceUrl)) return 'needs_review';
  return 'likely_unrelated';
}
