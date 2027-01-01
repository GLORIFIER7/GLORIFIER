import { randomUUID } from 'node:crypto';
import type { MemoryCategory, MemoryQuery } from './long-term-memory.ts';
import {
  canonicalMemoryLine, checkMemoryRecordV2, followsRevision, maxBundleBytes, maxBundleLines,
  memoryRevisionSha256, memoryV2Format, parseMemoryBundle, parseMemoryLineV2, sha256,
  type MemoryClassification, type MemoryRecordV2,
} from './memory-record-v2.ts';

/**
 * Append-only memory v2 history in PostgreSQL. One table keeps every canonical
 * line, the other points at the newest revision of each key. Not authorization:
 * the caller must derive tenantId and subjectId from an authenticated identity.
 * Anyone holding the database credential can read both tables.
 */
export type MemoryTransaction = <T>(work: (query: MemoryQuery) => Promise<T>) => Promise<T>;

export interface MemoryScope { tenantId: string; subjectId: string }

export interface MemoryDraft extends MemoryScope {
  memoryKey: string;
  category: MemoryCategory;
  content: string;
  sourceRef: string;
  classification: MemoryClassification;
  sourceRevision?: string | null;
  sourceSha256?: string | null;
  expiresAt?: string | null;
}

/** `record` is what is stored now under the key, or under the other key for a duplicate. */
export interface MemoryWrite {
  outcome: 'stored' | 'unchanged' | 'duplicate' | 'conflict';
  record: MemoryRecordV2 | null;
}

export interface MemorySearchPage { records: MemoryRecordV2[]; scanned: number; cursor: string | null }

export interface MemoryImportPlan extends MemoryScope {
  bundleSha256: string;
  add: Array<{ memoryKey: string; fromVersion: number; toVersion: number }>;
  unchangedRevisions: number;
  conflicts: Array<{ memoryKey: string; version: number; reason: string }>;
  /** Names exactly this change to exactly this stored state. Approve this, then apply it. */
  planSha256: string;
}

const searchCandidates = 500;
const exportPage = 1_000;
const scopeFilter = 'tenant_id = $1 AND subject_id = $2';
const cursorSeparator = ' ';

export const memoryHistorySchema = [
  `CREATE TABLE IF NOT EXISTS glorifier_memory_revisions (
    tenant_id TEXT COLLATE "C" NOT NULL,
    subject_id TEXT COLLATE "C" NOT NULL,
    memory_key TEXT COLLATE "C" NOT NULL,
    version BIGINT NOT NULL CHECK (version > 0),
    revision_sha256 TEXT NOT NULL,
    line TEXT NOT NULL,
    PRIMARY KEY (tenant_id, subject_id, memory_key, version)
  )`,
  // dedup_sha256 is null for a duplicate that an imported history already contained.
  `CREATE TABLE IF NOT EXISTS glorifier_memory_heads (
    tenant_id TEXT COLLATE "C" NOT NULL,
    subject_id TEXT COLLATE "C" NOT NULL,
    memory_key TEXT COLLATE "C" NOT NULL,
    version BIGINT NOT NULL,
    revision_sha256 TEXT NOT NULL,
    record_id TEXT NOT NULL,
    dedup_sha256 TEXT,
    updated_at TEXT COLLATE "C" NOT NULL,
    expires_at TEXT COLLATE "C",
    content TEXT NOT NULL,
    PRIMARY KEY (tenant_id, subject_id, memory_key),
    UNIQUE (tenant_id, subject_id, record_id),
    UNIQUE (tenant_id, subject_id, dedup_sha256)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_glorifier_memory_heads_recency
    ON glorifier_memory_heads (tenant_id, subject_id, updated_at DESC, memory_key)`,
];

const dedupSha256 = (record: MemoryRecordV2): string =>
  sha256(JSON.stringify([record.category, record.content, record.sourceRef]));
const parseRow = (row: Record<string, unknown> | undefined): MemoryRecordV2 | null =>
  row ? parseMemoryLineV2(Buffer.from(String(row.line))) : null;
const isUniqueViolation = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === '23505';
const historyDamaged = (): Error => new Error('stored memory history integrity check failed');

/** One stored line, parsed and matched to its scope, key, version and digest, and to the record of its head. */
const checkedRevision = (
  scope: MemoryScope, memoryKey: string, headRecordId: unknown, line: unknown, version: unknown, digest: unknown,
): MemoryRecordV2 => {
  if (typeof line !== 'string') throw historyDamaged();
  let record: MemoryRecordV2;
  try { record = parseMemoryLineV2(Buffer.from(line)); } catch { throw historyDamaged(); }
  const expected = [scope.tenantId, scope.subjectId, memoryKey, headRecordId, String(version), digest];
  const found = [record.tenantId, record.subjectId, record.memoryKey, record.recordId, String(record.version),
    memoryRevisionSha256(record)];
  if (found.some((value, index) => value !== expected[index])) throw historyDamaged();
  return record;
};

/** A page starts at the head or at its cursor. Each later row must precede the one above it. */
const fitsHistoryPage = (
  record: MemoryRecordV2, row: Record<string, unknown>, newer: MemoryRecordV2 | undefined, beforeVersion: number | undefined,
): boolean => {
  if (record.version > Number(row.headVersion) || (beforeVersion !== undefined && record.version > beforeVersion)) return false;
  const atHead = String(record.version) === String(row.headVersion);
  if (atHead && row.revisionSha256 !== row.headSha256) return false;
  return newer ? followsRevision(record, newer) : atHead || record.version === beforeVersion;
};

/**
 * An empty page below a migrated anchor is legitimate only if the anchor and the
 * current head exist and validate in the same read snapshot.
 */
const checkEmptyHistoryPage = (scope: MemoryScope, memoryKey: string, row: Record<string, unknown>, beforeVersion: number): void => {
  const anchor = checkedRevision(scope, memoryKey, row.headRecordId, row.anchorLine, row.anchorVersion, row.anchorSha256);
  const head = checkedRevision(scope, memoryKey, row.headRecordId, row.headLine, row.headVersion, row.headRevisionSha256);
  const startsHistory = anchor.version > beforeVersion && anchor.version <= head.version && anchor.supersedesSha256 === null;
  const atHead = row.headRevisionSha256 === row.headSha256 &&
    (anchor.version !== head.version || row.anchorSha256 === row.headSha256);
  if (!startsHistory || !atHead) throw historyDamaged();
};
const sameStatement = (left: MemoryRecordV2, right: MemoryRecordV2): boolean =>
  (['category', 'content', 'sourceRef', 'classification', 'sourceRevision', 'sourceSha256', 'expiresAt'] as const)
    .every(field => left[field] === right[field]);

export class PostgresMemoryHistoryStore {
  constructor(
    private readonly transaction: MemoryTransaction,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Run once in a controlled migration, never on a request. */
  async initialize(): Promise<void> {
    await this.transaction(async query => {
      // CREATE TABLE IF NOT EXISTS alone fails when two processes start on an empty database.
      await query("SELECT pg_advisory_xact_lock(hashtextextended('glorifier_memory_schema', 1468))");
      for (const statement of memoryHistorySchema) await query(statement);
    });
  }

  private draftRecord(draft: MemoryDraft, previous: MemoryRecordV2 | null): MemoryRecordV2 {
    const now = this.clock().toISOString();
    return checkMemoryRecordV2({
      tenantId: draft.tenantId, subjectId: draft.subjectId, memoryKey: draft.memoryKey, category: draft.category,
      content: draft.content, sourceRef: draft.sourceRef, status: 'NOT VERIFIED', format: memoryV2Format,
      classification: draft.classification, sourceRevision: draft.sourceRevision ?? null,
      sourceSha256: draft.sourceSha256 ?? null, expiresAt: draft.expiresAt ?? null,
      recordId: previous?.recordId ?? `mem_${randomUUID().replaceAll('-', '')}`,
      version: (previous?.version ?? 0) + 1,
      supersedesSha256: previous && memoryRevisionSha256(previous),
      createdAt: previous?.createdAt ?? now,
      // A clock that moved back must not make a newer revision look older.
      updatedAt: previous && previous.updatedAt > now ? previous.updatedAt : now,
    });
  }

  private async current(query: MemoryQuery, scope: MemoryScope, memoryKey: string, lock = false): Promise<MemoryRecordV2 | null> {
    const values = [scope.tenantId, scope.subjectId, memoryKey];
    const headColumns = `head.version, head.revision_sha256 AS "headSha256", head.record_id AS "headRecordId"`;
    const where = 'head.tenant_id = $1 AND head.subject_id = $2 AND head.memory_key = $3';
    // Nonmutating readers use one snapshot so a concurrent erase cannot separate
    // the pointer from its revision. Writers lock the pointer before reading the
    // revision in a fresh statement snapshot (READ COMMITTED).
    const head = (await query(lock
      ? `SELECT ${headColumns} FROM glorifier_memory_heads head WHERE ${where} FOR UPDATE`
      : `SELECT ${headColumns}, revision.revision_sha256 AS "revisionSha256", revision.line
        FROM glorifier_memory_heads head LEFT JOIN glorifier_memory_revisions revision
          USING (tenant_id, subject_id, memory_key, version)
        WHERE ${where}`, values)).rows[0];
    if (!head) return null;
    const row = lock
      ? (await query(`SELECT line, revision_sha256 AS "revisionSha256" FROM glorifier_memory_revisions
        WHERE ${scopeFilter} AND memory_key = $3 AND version = $4`, [...values, head.version])).rows[0]
      : head;
    if (typeof row?.line !== 'string') throw new Error('stored memory head integrity check failed');
    const record = parseRow(row)!;
    const digest = memoryRevisionSha256(record);
    if (record.tenantId !== scope.tenantId || record.subjectId !== scope.subjectId ||
        record.memoryKey !== memoryKey || String(record.version) !== String(head.version) ||
        record.recordId !== head.headRecordId || digest !== head.headSha256 || digest !== row.revisionSha256) {
      throw new Error('stored memory head integrity check failed');
    }
    return record;
  }

  private async duplicateOf(query: MemoryQuery, record: MemoryRecordV2): Promise<MemoryRecordV2 | null> {
    // Imports preserve repeated statements. If their indexed copy moved or was erased,
    // compare the current revision of unindexed copies in the same scope as well.
    // Only a line that still has its head's digest may say that it is another statement;
    // a missing or damaged one is returned, and refused below.
    const expected = dedupSha256(record);
    const { rows } = await query(`SELECT head.memory_key AS "memoryKey", head.version,
        head.revision_sha256 AS "headSha256", head.record_id AS "headRecordId",
        head.dedup_sha256 AS "headDedupSha256", head.content AS "headContent",
        revision.revision_sha256 AS "revisionSha256", revision.line
      FROM glorifier_memory_heads head
      LEFT JOIN glorifier_memory_revisions revision USING (tenant_id, subject_id, memory_key, version)
      WHERE ${scopeFilter} AND memory_key <> $4
        AND (head.dedup_sha256 = $3 OR (head.dedup_sha256 IS NULL AND head.content = $5 AND CASE
          WHEN encode(sha256(convert_to(revision.line, 'UTF8')), 'hex') IS DISTINCT FROM head.revision_sha256 THEN true
          ELSE revision.line::jsonb ->> 'category' = $6 AND revision.line::jsonb ->> 'sourceRef' = $7 END))
      ORDER BY head.dedup_sha256 IS NULL, memory_key LIMIT 1`,
    [record.tenantId, record.subjectId, expected, record.memoryKey,
      record.content, record.category, record.sourceRef]);
    const row = rows[0];
    if (!row) return null;
    const invalid = () => new Error('stored memory duplicate integrity check failed');
    if (typeof row.line !== 'string') throw invalid();
    let other: MemoryRecordV2;
    try { other = parseMemoryLineV2(Buffer.from(row.line)); } catch { throw invalid(); }
    const digest = memoryRevisionSha256(other);
    if (other.tenantId !== record.tenantId || other.subjectId !== record.subjectId ||
        other.memoryKey === record.memoryKey || other.memoryKey !== row.memoryKey ||
        String(other.version) !== String(row.version) || other.recordId !== row.headRecordId ||
        digest !== row.headSha256 || digest !== row.revisionSha256 || other.content !== row.headContent ||
        (row.headDedupSha256 !== null && row.headDedupSha256 !== expected) || dedupSha256(other) !== expected) {
      throw invalid();
    }
    return other;
  }

  private appendRevision(query: MemoryQuery, record: MemoryRecordV2) {
    return query(`INSERT INTO glorifier_memory_revisions
      (tenant_id, subject_id, memory_key, version, revision_sha256, line) VALUES ($1, $2, $3, $4, $5, $6)`,
    [record.tenantId, record.subjectId, record.memoryKey, record.version, memoryRevisionSha256(record), canonicalMemoryLine(record)]);
  }

  /** Create only. An existing key or the same statement under another key is never overwritten. */
  async create(draft: MemoryDraft): Promise<MemoryWrite> {
    const record = this.draftRecord(draft, null);
    return this.transaction(async query => {
      const other = await this.duplicateOf(query, record);
      if (!other) {
        const inserted = await query(`INSERT INTO glorifier_memory_heads (tenant_id, subject_id, memory_key, version,
            revision_sha256, record_id, dedup_sha256, updated_at, expires_at, content)
          VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING RETURNING version`,
        [record.tenantId, record.subjectId, record.memoryKey, memoryRevisionSha256(record), record.recordId,
          dedupSha256(record), record.updatedAt, record.expiresAt, record.content]);
        if (inserted.rows.length === 1) {
          await this.appendRevision(query, record);
          return { outcome: 'stored', record };
        }
      }
      const held = await this.current(query, record, record.memoryKey);
      if (held) return { outcome: held.version === 1 && sameStatement(held, record) ? 'unchanged' : 'conflict', record: held };
      return { outcome: 'duplicate', record: other ?? await this.duplicateOf(query, record) };
    });
  }

  /** Append the next revision if expectedSha256 is still the newest. Safe to repeat after a lost reply. */
  async revise(draft: MemoryDraft, expectedSha256: string): Promise<MemoryWrite> {
    let next: MemoryRecordV2 | null = null;
    try {
      return await this.transaction(async query => {
        const held = await this.current(query, draft, draft.memoryKey, true);
        if (!held) return { outcome: 'conflict', record: null };
        next = this.draftRecord(draft, held);
        const isCurrent = memoryRevisionSha256(held) === expectedSha256;
        if (sameStatement(held, next) && (isCurrent || held.supersedesSha256 === expectedSha256)) {
          return { outcome: 'unchanged', record: held };
        }
        if (!isCurrent) return { outcome: 'conflict', record: held };
        const other = await this.duplicateOf(query, next);
        if (other) return { outcome: 'duplicate', record: other };
        await query(`UPDATE glorifier_memory_heads SET version = $4, revision_sha256 = $5, dedup_sha256 = $6,
            updated_at = $7, expires_at = $8, content = $9 WHERE ${scopeFilter} AND memory_key = $3`,
        [next.tenantId, next.subjectId, next.memoryKey, next.version, memoryRevisionSha256(next), dedupSha256(next),
          next.updatedAt, next.expiresAt, next.content]);
        await this.appendRevision(query, next);
        return { outcome: 'stored', record: next };
      });
    } catch (error) {
      // Another writer stored the same statement between the check and the update.
      if (!isUniqueViolation(error) || !next) throw error;
      const lost = next;
      const other = await this.transaction(query => this.duplicateOf(query, lost));
      if (!other) throw error;
      return { outcome: 'duplicate', record: other };
    }
  }

  /** Bring an earlier revision back as a new one. History is kept, not rewound. */
  async revert(scope: MemoryScope, memoryKey: string, toVersion: number, expectedSha256: string): Promise<MemoryWrite> {
    // Start at the pointer. A locally consistent pair at the target can still
    // belong to a detached history. Include the largest legal version.
    const [head] = await this.history(scope, memoryKey, 1);
    if (!head || !Number.isSafeInteger(toVersion) || toVersion < 1 || toVersion > head.version ||
        (memoryRevisionSha256(head) !== expectedSha256 && head.supersedesSha256 !== expectedSha256)) {
      return { outcome: 'conflict', record: head ?? null };
    }
    let earlier = head;
    while (earlier.version > toVersion) {
      // A migrated anchor can begin above version one.
      if (earlier.supersedesSha256 === null) return { outcome: 'conflict', record: head };
      const page = await this.history(scope, memoryKey, earlier.version - toVersion, earlier.version);
      // Each page has a fresh snapshot. Check its first row against the
      // previous read, even if the cursor itself was replaced in between.
      if (!page.length || !followsRevision(page[0], earlier)) {
        // An erase between two reads, also when a new record already took the key, is a
        // lost race and not damage. Only under the same head is the history broken.
        const current = await this.get(scope, memoryKey);
        if (current && memoryRevisionSha256(current) === memoryRevisionSha256(head)) throw historyDamaged();
        return { outcome: 'conflict', record: current };
      }
      earlier = page.at(-1)!;
    }
    // revise rechecks the expected digest under the head lock, including retries.
    return this.revise(earlier, expectedSha256);
  }

  get(scope: MemoryScope, memoryKey: string): Promise<MemoryRecordV2 | null> {
    return this.transaction(query => this.current(query, scope, memoryKey));
  }

  /** Newest first, at most 100 per call. */
  async history(scope: MemoryScope, memoryKey: string, limit = 25, beforeVersion?: number): Promise<MemoryRecordV2[]> {
    if (beforeVersion !== undefined && (!Number.isSafeInteger(beforeVersion) || beforeVersion < 1)) {
      throw new Error('invalid memory history cursor');
    }
    const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
    // Read the exclusive cursor row as well. Even a one-row page must
    // match its immediate successor or the current head. Read the
    // pointer and page in one snapshot so an erase cannot split the two.
    // NULL is the first-page cursor; even the largest safe integer is a real revision.
    const { rows } = await this.transaction(query => query(`SELECT page.memory_key AS "memoryKey", page.version,
        page.revision_sha256 AS "revisionSha256", page.line, head.record_id AS "headRecordId",
        head.version AS "headVersion", head.revision_sha256 AS "headSha256",
        anchor.version AS "anchorVersion", anchor.line AS "anchorLine", anchor.revision_sha256 AS "anchorSha256",
        current_revision.line AS "headLine", current_revision.revision_sha256 AS "headRevisionSha256"
      FROM (
        SELECT memory_key, version, revision_sha256, line FROM glorifier_memory_revisions
        WHERE ${scopeFilter} AND memory_key = $3 AND ($4::bigint IS NULL OR version <= $4) ORDER BY version DESC LIMIT $5
      ) page FULL JOIN (
        SELECT memory_key, record_id, version, revision_sha256 FROM glorifier_memory_heads
        WHERE ${scopeFilter} AND memory_key = $3
      ) head USING (memory_key)
      LEFT JOIN LATERAL (
        SELECT version, line, revision_sha256 FROM glorifier_memory_revisions
        WHERE page.version IS NULL AND $4::bigint IS NOT NULL
          AND ${scopeFilter} AND memory_key = $3 ORDER BY version ASC LIMIT 1
      ) anchor ON TRUE
      LEFT JOIN LATERAL (
        SELECT line, revision_sha256 FROM glorifier_memory_revisions
        WHERE page.version IS NULL AND $4::bigint IS NOT NULL
          AND ${scopeFilter} AND memory_key = $3 AND version = head.version
      ) current_revision ON TRUE
      ORDER BY page.version DESC`,
    [scope.tenantId, scope.subjectId, memoryKey, beforeVersion ?? null, bounded + 1]));
    const [first] = rows;
    if (first?.version === null && beforeVersion !== undefined && Number(first.headVersion) > beforeVersion) {
      checkEmptyHistoryPage(scope, memoryKey, first, beforeVersion);
      return [];
    }
    const records: MemoryRecordV2[] = [];
    let newer: MemoryRecordV2 | undefined;
    for (const row of rows) {
      if (records.length === bounded) break;
      const record = checkedRevision(scope, memoryKey, row.headRecordId, row.line, row.version, row.revisionSha256);
      if (row.memoryKey !== memoryKey || !fitsHistoryPage(record, row, newer, beforeVersion)) throw historyDamaged();
      newer = record;
      if (beforeVersion === undefined || record.version < beforeVersion) records.push(record);
    }
    if (records.length < bounded && newer?.supersedesSha256) throw historyDamaged();
    return records;
  }

  /**
   * Literal, case-insensitive search of current, unexpired records, newest first.
   * One call looks at no more than 500 records. Pass the cursor back to go on, so
   * a complete search is possible and every step of it is bounded.
   */
  async search(scope: MemoryScope, text: string, limit = 25, cursor: string | null = null): Promise<MemorySearchPage> {
    if (!text.trim() || Buffer.byteLength(text) > 256 || text.includes('\0')) throw new Error('invalid memory query');
    const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
    const [updatedAt = '~', memoryKey = ''] = cursor?.split(cursorSeparator) ?? [];
    return this.transaction(async query => {
      // Mixed sort directions, so the position is spelled out instead of a row comparison.
      const window = `SELECT memory_key, version, updated_at, expires_at, content, record_id, revision_sha256,
          row_number() OVER (ORDER BY updated_at DESC, memory_key) AS place
        FROM glorifier_memory_heads WHERE ${scopeFilter}
          AND (updated_at < $3 OR (updated_at = $3 AND memory_key > $4))
        ORDER BY updated_at DESC, memory_key LIMIT ${searchCandidates}`;
      const { rows } = await query(`WITH candidates AS MATERIALIZED (${window}),
          matched AS (SELECT * FROM candidates WHERE (expires_at IS NULL OR expires_at > $6)
            AND (position(lower($5) in lower(content)) > 0 OR position(lower($5) in lower(memory_key)) > 0)
            ORDER BY place LIMIT $7),
          stop AS (SELECT CASE WHEN (SELECT count(*) FROM matched) = $7 THEN (SELECT max(place) FROM matched)
            ELSE (SELECT count(*) FROM candidates) END AS place)
        SELECT revision.line, candidate.place::int AS place, candidate.updated_at AS "updatedAt", candidate.memory_key AS "memoryKey",
          matched.version AS version, matched.record_id AS "headRecordId", matched.revision_sha256 AS "headSha256",
          revision.revision_sha256 AS "revisionSha256", matched.expires_at AS "headExpiresAt", matched.content AS "headContent",
          matched.place IS NOT NULL AS matches
        FROM stop JOIN candidates candidate ON candidate.place <= stop.place
          LEFT JOIN matched ON matched.place = candidate.place
          LEFT JOIN glorifier_memory_revisions revision ON matched.place IS NOT NULL AND revision.tenant_id = $1
            AND revision.subject_id = $2 AND revision.memory_key = matched.memory_key AND revision.version = matched.version
        WHERE matched.place IS NOT NULL OR candidate.place = stop.place ORDER BY candidate.place`,
      [scope.tenantId, scope.subjectId, updatedAt, memoryKey, text, this.clock().toISOString(), bounded]);
      const records = rows.filter(row => row.matches).map(row => {
        if (typeof row.line !== 'string') throw new Error('stored memory search integrity check failed');
        const record = parseRow(row)!;
        const digest = memoryRevisionSha256(record);
        if (record.tenantId !== scope.tenantId || record.subjectId !== scope.subjectId ||
            record.memoryKey !== row.memoryKey || String(record.version) !== String(row.version) ||
            record.recordId !== row.headRecordId || digest !== row.headSha256 || digest !== row.revisionSha256 ||
            record.updatedAt !== row.updatedAt || record.expiresAt !== row.headExpiresAt || record.content !== row.headContent) {
          throw new Error('stored memory search integrity check failed');
        }
        return record;
      });
      const last = rows.at(-1);
      const scanned = last ? Number(last.place) : 0;
      const more = records.length === bounded || scanned === searchCandidates;
      return { records, scanned, cursor: last && more ? `${last.updatedAt}${cursorSeparator}${last.memoryKey}` : null };
    });
  }

  /** Remove a record and all its revisions. Backups, bundles and replicas keep their copies. */
  async erase(scope: MemoryScope, memoryKey: string, expectedSha256: string): Promise<boolean> {
    return this.transaction(async query => {
      const values = [scope.tenantId, scope.subjectId, memoryKey];
      const erased = await query(`DELETE FROM glorifier_memory_heads WHERE ${scopeFilter} AND memory_key = $3
        AND revision_sha256 = $4 RETURNING version`, [...values, expectedSha256]);
      if (erased.rows.length === 0) return false;
      await query(`DELETE FROM glorifier_memory_revisions WHERE ${scopeFilter} AND memory_key = $3`, values);
      return true;
    });
  }

  /**
   * One consistent, fully checked bundle of a scope. A scope too large for one
   * bundle continues after nextAfterKey; a key's history is never split.
   */
  async exportBundle(scope: MemoryScope, afterKey = ''): Promise<{ bundle: Buffer; sha256: string; nextAfterKey: string | null }> {
    return this.exportBundleInternal(scope, afterKey, false);
  }

  /** Ranked recall needs a complete scope snapshot with terminal revisions bound to their heads. */
  async exportRecallBundle(scope: MemoryScope): Promise<{ bundle: Buffer; sha256: string; nextAfterKey: string | null }> {
    return this.exportBundleInternal(scope, '', true);
  }

  private async exportBundleInternal(scope: MemoryScope, afterKey: string, auditHeads: boolean) {
    const { rows, deferredKey, heads } = await this.transaction(async query => {
      await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const collected: Array<Record<string, unknown>> = [];
      let bytes = 0;
      let position: [string, number] = [afterKey, Number.MAX_SAFE_INTEGER];
      let deferredKey: string | null = null;
      pages: for (;;) {
        const page = await query(`SELECT memory_key AS "memoryKey", version, revision_sha256 AS "revisionSha256", line FROM glorifier_memory_revisions
          WHERE ${scopeFilter} AND (memory_key, version) > ($3, $4) ORDER BY memory_key, version LIMIT ${exportPage}`,
        [scope.tenantId, scope.subjectId, ...position]);
        for (const row of page.rows) {
          bytes += Buffer.byteLength(String(row.line)) + 1;
          if (collected.length === maxBundleLines || bytes > maxBundleBytes) {
            if (auditHeads) throw new Error('expected one bounded memory snapshot');
            deferredKey = String(row.memoryKey);
            break pages;
          }
          collected.push(row);
        }
        const last = page.rows.at(-1);
        if (!last || page.rows.length < exportPage) break;
        position = [String(last.memoryKey), Number(last.version)];
      }
      // Take the head metadata in the SAME repeatable-read snapshot as the
      // revisions. For paginated exports, audit every key in the exported range,
      // including heads without revisions; the deferred key belongs to the next page.
      // Hash content in PostgreSQL to avoid sending it a second time.
      const heads = (await query(`SELECT tenant_id AS "tenantId", subject_id AS "subjectId",
          memory_key AS "memoryKey", record_id AS "recordId", version, revision_sha256 AS "revisionSha256",
          updated_at AS "updatedAt", expires_at AS "expiresAt", encode(sha256(convert_to(content, 'UTF8')), 'hex') AS "contentSha256"
        FROM glorifier_memory_heads WHERE ${scopeFilter}${auditHeads ? '' : ' AND memory_key > $3 AND ($4::text IS NULL OR memory_key < $4)'}
        ORDER BY memory_key LIMIT ${auditHeads ? '$3' : '$5'}`,
      auditHeads ? [scope.tenantId, scope.subjectId, maxBundleLines + 1]
        : [scope.tenantId, scope.subjectId, afterKey, deferredKey, maxBundleLines + 1])).rows;
      return { rows: collected, deferredKey, heads };
    });
    // Only the first excluded key can have an incomplete history in this bundle.
    const kept = deferredKey === null ? rows : rows.filter(row => row.memoryKey !== deferredKey);
    if (deferredKey !== null && kept.length === 0) throw new Error('one memory record is larger than a bundle');
    const bundle = Buffer.from(kept.map(row => `${String(row.line)}\n`).join(''));
    const records = parseMemoryBundle(bundle, scope.tenantId, scope.subjectId);
    // Canonical syntax and a valid chain alone cannot detect a changed first or
    // terminal line. Bind exported bytes to their stored revision identity and digest.
    if (records.length !== kept.length) throw new Error('stored memory revision integrity check failed');
    for (const [index, record] of records.entries()) {
      const row = kept[index];
      if (record.memoryKey !== row.memoryKey || String(record.version) !== String(row.version) ||
          memoryRevisionSha256(record) !== row.revisionSha256) {
        throw new Error('stored memory revision integrity check failed');
      }
    }
    const invalidHead = () => new Error(`stored memory ${auditHeads ? 'recall' : 'export'} head integrity check failed`);
    const terminal = new Map(records.map(record => [record.memoryKey, record]));
    if (heads.length !== terminal.size) throw invalidHead();
    for (const head of heads) {
      const record = terminal.get(String(head.memoryKey));
      if (!record || head.tenantId !== scope.tenantId || head.subjectId !== scope.subjectId ||
          String(head.version) !== String(record.version) || head.recordId !== record.recordId ||
          head.revisionSha256 !== memoryRevisionSha256(record) || head.updatedAt !== record.updatedAt ||
          head.expiresAt !== record.expiresAt || head.contentSha256 !== sha256(record.content)) {
        throw invalidHead();
      }
      terminal.delete(record.memoryKey);
    }
    if (terminal.size) throw invalidHead();
    return { bundle, sha256: sha256(bundle), nextAfterKey: deferredKey === null ? null : String(kept.at(-1)!.memoryKey) };
  }

  private async plan(query: MemoryQuery, scope: MemoryScope, bundle: Uint8Array, lockHeads = false) {
    const records = parseMemoryBundle(bundle, scope.tenantId, scope.subjectId);
    const owner = [scope.tenantId, scope.subjectId];
    const keys = [...new Set(records.map(record => record.memoryKey))];
    // During apply, lock in key order through the upsert so an erase cannot turn
    // an append into an insert without its earlier revisions. Preview stays read-only.
    const heads = await query(`SELECT head.memory_key AS "memoryKey", head.version, head.revision_sha256 AS "headSha256",
        head.record_id AS "recordId", revision.revision_sha256 AS "revisionSha256", revision.line FROM glorifier_memory_heads head
      LEFT JOIN glorifier_memory_revisions revision ON revision.tenant_id = head.tenant_id AND revision.subject_id = head.subject_id
        AND revision.memory_key = head.memory_key AND revision.version = head.version
      WHERE head.tenant_id = $1 AND head.subject_id = $2 AND (head.memory_key = ANY($3) OR head.record_id = ANY($4))
      ORDER BY head.memory_key${lockHeads ? ' FOR UPDATE OF head' : ''}`, [...owner, keys, [...new Set(records.map(record => record.recordId))]]);
    const stored = await query(`SELECT memory_key AS "memoryKey", version, revision_sha256 AS "revisionSha256", line
      FROM glorifier_memory_revisions JOIN unnest($3::text[], $4::bigint[]) AS wanted(memory_key, version) USING (memory_key, version)
      WHERE ${scopeFilter}`, [...owner, records.map(record => record.memoryKey), records.map(record => record.version)]);
    // Comparing only stored hashes could report an unchanged import even when
    // the canonical bytes no longer match. Validate all touched rows and heads.
    const invalid = () => new Error('stored memory import integrity check failed');
    const bound = (row: Record<string, unknown>) => {
      if (typeof row.line !== 'string') throw invalid();
      let record: MemoryRecordV2;
      try { record = parseMemoryLineV2(Buffer.from(row.line)); } catch { throw invalid(); }
      if (record.tenantId !== scope.tenantId || record.subjectId !== scope.subjectId ||
          record.memoryKey !== row.memoryKey || String(record.version) !== String(row.version) ||
          memoryRevisionSha256(record) !== row.revisionSha256) throw invalid();
      return record;
    };
    const newest = new Map(heads.rows.map(row => {
      const record = bound(row);
      if (record.recordId !== row.recordId || row.headSha256 !== row.revisionSha256) throw invalid();
      return [record.memoryKey, record] as const;
    }));
    const revisions = new Map(stored.rows.map(row => {
      const record = bound(row);
      const head = newest.get(record.memoryKey);
      if (!head || head.version < record.version || head.recordId !== record.recordId) throw invalid();
      return [`${record.memoryKey} ${record.version}`, memoryRevisionSha256(record)] as const;
    }));
    const idOwner = new Map(heads.rows.map(row => [String(row.recordId), String(row.memoryKey)]));
    const conflicts: MemoryImportPlan['conflicts'] = [];
    const additions: MemoryRecordV2[] = [];
    const blocked = new Set<string>();
    let unchangedRevisions = 0;
    for (const record of records) {
      const storedSha256 = revisions.get(`${record.memoryKey} ${record.version}`);
      if (storedSha256 === memoryRevisionSha256(record)) {
        unchangedRevisions += 1;
        continue;
      }
      if (blocked.has(record.memoryKey)) continue;
      const head = newest.get(record.memoryKey);
      let reason: string | null = null;
      if (storedSha256 !== undefined) reason = 'a stored revision is different';
      else if ((idOwner.get(record.recordId) ?? record.memoryKey) !== record.memoryKey) reason = 'the recordId belongs to another key';
      else if (!head && record.supersedesSha256 !== null) reason = 'the named predecessor is missing';
      else if (head && !followsRevision(head, record)) reason = 'it does not follow the stored newest revision';
      if (reason) {
        blocked.add(record.memoryKey);
        conflicts.push({ memoryKey: record.memoryKey, version: record.version, reason });
      } else {
        // The bundle is already in order, so only the first added revision needs the stored one.
        newest.set(record.memoryKey, record);
        additions.push(record);
      }
    }
    const add: MemoryImportPlan['add'] = [];
    for (const { memoryKey, version } of additions) {
      const last = add.at(-1);
      if (last?.memoryKey === memoryKey) last.toVersion = version;
      else add.push({ memoryKey, fromVersion: version, toVersion: version });
    }
    const change = { tenantId: scope.tenantId, subjectId: scope.subjectId, bundleSha256: sha256(bundle), add,
      unchangedRevisions, conflicts };
    const state = heads.rows.map(row => [row.memoryKey, row.headSha256]);
    const before = new Map(heads.rows.map(row => [String(row.memoryKey), String(row.headSha256)]));
    return { plan: { ...change, planSha256: sha256(JSON.stringify([change, state])) }, additions, before };
  }

  /** What an import would do. Reads only. */
  async planImport(scope: MemoryScope, bundle: Uint8Array): Promise<MemoryImportPlan> {
    return this.transaction(async query => {
      await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      return (await this.plan(query, scope, bundle)).plan;
    });
  }

  /** Apply exactly the reviewed plan, or nothing if the bundle or the stored records changed since. */
  async applyImport(scope: MemoryScope, bundle: Uint8Array, reviewedPlanSha256: string): Promise<MemoryImportPlan> {
    return this.transaction(async query => {
      // Match review's snapshot isolation before even the advisory-lock SELECT.
      // If a concurrent writer changes a locked head after this snapshot, PostgreSQL
      // aborts with 40001; let the transaction roll back, never replay an approved plan.
      await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1468))', [JSON.stringify([scope.tenantId, scope.subjectId])]);
      const { plan, additions, before } = await this.plan(query, scope, bundle, true);
      if (plan.planSha256 !== reviewedPlanSha256) throw new Error('memory import refused: the reviewed plan no longer matches');
      if (plan.conflicts.length > 0) throw new Error(`memory import refused: ${plan.conflicts.length} conflict(s)`);
      const owner = [scope.tenantId, scope.subjectId];
      const heads = [...new Map(additions.map(record => [record.memoryKey, record])).values()];
      const digests = heads.map(dedupSha256);
      const taken = await query(`SELECT dedup_sha256 AS digest FROM glorifier_memory_heads
        WHERE ${scopeFilter} AND dedup_sha256 = ANY($3) AND memory_key <> ALL($4)`, [...owner, digests, heads.map(record => record.memoryKey)]);
      const used = new Set(taken.rows.map(row => String(row.digest)));
      const unique = digests.map(digest => {
        if (used.has(digest)) return null;
        used.add(digest);
        return digest;
      });
      const inserted = await query(`INSERT INTO glorifier_memory_revisions
          (tenant_id, subject_id, memory_key, version, revision_sha256, line)
        SELECT $1, $2, * FROM unnest($3::text[], $4::bigint[], $5::text[], $6::text[]) RETURNING 1`,
      [...owner, additions.map(record => record.memoryKey), additions.map(record => record.version),
        additions.map(memoryRevisionSha256), additions.map(canonicalMemoryLine)]);
      // Free the old digests first, so records that swap statements do not collide halfway.
      await query(`UPDATE glorifier_memory_heads SET dedup_sha256 = NULL WHERE ${scopeFilter} AND memory_key = ANY($3)`,
        [...owner, heads.map(record => record.memoryKey)]);
      const pointed = await query(`INSERT INTO glorifier_memory_heads AS head (tenant_id, subject_id, memory_key, version,
          revision_sha256, record_id, dedup_sha256, updated_at, expires_at, content)
        SELECT $1, $2, memory_key, version, sha, record_id, digest, updated_at, expires_at, content
        FROM unnest($3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[])
          AS new(memory_key, version, sha, record_id, digest, updated_at, expires_at, content, before)
        ON CONFLICT (tenant_id, subject_id, memory_key) DO UPDATE SET version = excluded.version,
          revision_sha256 = excluded.revision_sha256, dedup_sha256 = excluded.dedup_sha256, updated_at = excluded.updated_at,
          expires_at = excluded.expires_at, content = excluded.content
        WHERE head.revision_sha256 = (SELECT previous FROM unnest($3::text[], $11::text[]) AS old(key, previous)
          WHERE old.key = head.memory_key)
        RETURNING 1`,
      [...owner, heads.map(record => record.memoryKey), heads.map(record => record.version), heads.map(memoryRevisionSha256),
        heads.map(record => record.recordId), unique, heads.map(record => record.updatedAt), heads.map(record => record.expiresAt),
        heads.map(record => record.content), heads.map(record => before.get(record.memoryKey) ?? null)]);
      if (inserted.rows.length !== additions.length || pointed.rows.length !== heads.length) {
        throw new Error('memory import refused: a record changed during the import');
      }
      return plan;
    }).catch((error: unknown) => {
      // An import that waited for the lock cannot see what the one before it stored: its snapshot
      // is older. The unique indexes still stop it, so say what happened. Nothing was written.
      throw isUniqueViolation(error) ? new Error('memory import refused: a record changed during the import', { cause: error }) : error;
    });
  }
}
