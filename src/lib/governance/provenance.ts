import crypto from 'node:crypto';
import { getPostgresPool } from '../db/postgres';
import { applySchema } from '../db/schema-setup';

export type ProvenanceEventType =
  | 'observation'
  | 'opportunity'
  | 'analysis'
  | 'decision'
  | 'authorization'
  | 'action'
  | 'external-result'
  | 'evidence'
  | 'verification'
  | 'economic-outcome'
  | 'trust-anchor';

export interface ProvenanceEvent {
  id: string;
  sequence: number;
  type: ProvenanceEventType;
  actorId: string;
  payload: Record<string, unknown>;
  sourceRef?: string;
  externalRef?: string;
  previousHash: string | null;
  eventHash: string;
  createdAt: string;
}

export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort((left, right) => left < right ? -1 : left > right ? 1 : 0).map(key => JSON.stringify(key) + ':' + canonicalize(record[key])).join(',') + '}';
}

function hashEvent(input: Omit<ProvenanceEvent, 'eventHash'>): string {
  return crypto.createHash('sha256').update(canonicalize(input)).digest('hex');
}

type ProvenanceRow = Record<string, any>;
const PROVENANCE_COLUMNS = 'id,sequence,event_type,actor_id,payload,source_ref,external_ref,previous_hash,event_hash,created_at';

function parseEvent(row: ProvenanceRow): ProvenanceEvent {
  return {
    id: row.id,
    sequence: Number(row.sequence),
    type: row.event_type as ProvenanceEventType,
    actorId: row.actor_id,
    payload: row.payload || {},
    sourceRef: row.source_ref || undefined,
    externalRef: row.external_ref || undefined,
    // Preserve a malformed empty persisted reference for integrity verification.
    previousHash: row.previous_hash ?? null,
    eventHash: row.event_hash,
    createdAt: new Date(row.created_at).toISOString()
  };
}

/** True when the stored event still hashes to its own recorded hash. */
export function isProvenanceEventIntact(event: ProvenanceEvent): boolean {
  const { eventHash, ...base } = event;
  return eventHash === hashEvent(base);
}

async function ensureTable() {
  await applySchema(getPostgresPool(), `
    CREATE TABLE IF NOT EXISTS glorifier_provenance_events (
      sequence BIGSERIAL PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      payload JSONB NOT NULL,
      source_ref TEXT,
      external_ref TEXT,
      previous_hash TEXT,
      event_hash TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_glorifier_provenance_created_at
      ON glorifier_provenance_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_glorifier_provenance_type
      ON glorifier_provenance_events(event_type);
  `);
}

export async function appendProvenanceEvent(
  type: ProvenanceEventType,
  actorId: string,
  payload: Record<string, unknown>,
  options: { sourceRef?: string; externalRef?: string } = {}
): Promise<ProvenanceEvent> {
  return (await appendEvent(type, actorId, payload, options, false)).event;
}

/**
 * Append an event unless one with this type and external reference exists; then return that one.
 * The check runs under the chain lock, so concurrent callers can never record it twice.
 */
export async function appendProvenanceEventOnce(
  type: ProvenanceEventType,
  actorId: string,
  payload: Record<string, unknown>,
  externalRef: string,
): Promise<{ event: ProvenanceEvent; created: boolean }> {
  if (!externalRef.trim()) throw new Error('A once-only provenance event needs an external reference.');
  return appendEvent(type, actorId, payload, { externalRef }, true);
}

export async function findProvenanceEvent(
  type: ProvenanceEventType,
  externalRef: string,
): Promise<ProvenanceEvent | null> {
  await ensureTable();
  const result = await getPostgresPool().query(
    `SELECT ${PROVENANCE_COLUMNS} FROM glorifier_provenance_events
     WHERE event_type = $1 AND external_ref = $2 ORDER BY sequence ASC LIMIT 1`,
    [type, externalRef]
  );
  return result.rows[0] ? parseEvent(result.rows[0]) : null;
}

async function appendEvent(
  type: ProvenanceEventType,
  actorId: string,
  payload: Record<string, unknown>,
  options: { sourceRef?: string; externalRef?: string },
  once: boolean,
): Promise<{ event: ProvenanceEvent; created: boolean }> {
  // Hash exactly what a later read returns. JSON storage drops undefined values and turns dates
  // into strings, and an empty reference is stored as NULL; hashing the raw input would make an
  // untouched event look tampered with.
  const storedPayload = JSON.parse(JSON.stringify(payload ?? {})) as Record<string, unknown>;
  const createdAt = new Date().toISOString();
  await ensureTable();

  const pool = getPostgresPool();
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('glorifier:provenance-chain'))");
    if (once) {
      const existing = await client.query(
        `SELECT ${PROVENANCE_COLUMNS} FROM glorifier_provenance_events
         WHERE event_type = $1 AND external_ref = $2 ORDER BY sequence ASC LIMIT 1`,
        [type, options.externalRef]
      );
      if (existing.rows[0]) {
        await client.query('COMMIT');
        return { event: parseEvent(existing.rows[0]), created: false };
      }
    }
    const previous = await client.query(
      'SELECT sequence, event_hash FROM glorifier_provenance_events ORDER BY sequence DESC LIMIT 1'
    );
    const sequence = Number(previous.rows[0]?.sequence || 0) + 1;
    const previousHash = previous.rows[0]?.event_hash || null;
    const base = {
      id: 'pev-' + crypto.randomUUID(),
      sequence,
      type,
      actorId,
      payload: storedPayload,
      sourceRef: options.sourceRef || undefined,
      externalRef: options.externalRef || undefined,
      previousHash,
      createdAt
    };
    const eventHash = hashEvent(base);
    await client.query(
      `INSERT INTO glorifier_provenance_events
       (id,sequence,event_type,actor_id,payload,source_ref,external_ref,previous_hash,event_hash,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [base.id, base.sequence, base.type, base.actorId, JSON.stringify(base.payload),
       base.sourceRef || null, base.externalRef || null, base.previousHash, eventHash, base.createdAt]
    );
    await client.query('COMMIT');
    return { event: { ...base, eventHash }, created: true };
  } catch (error) {
    // Keep the original failure and never reuse a client whose rollback failed.
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}

// Rows one read may return; verification uses it to tell a full window from the whole ledger.
const provenanceReadLimit = (limit: number): number => Math.min(Math.max(limit, 1), 1000);

export async function listProvenanceEvents(limit = 100): Promise<ProvenanceEvent[]> {
  await ensureTable();
  const result = await getPostgresPool().query(
    `SELECT ${PROVENANCE_COLUMNS}
     FROM glorifier_provenance_events ORDER BY sequence DESC LIMIT $1`,
    [provenanceReadLimit(limit)]
  );
  return result.rows.map(parseEvent);
}

export async function verifyProvenanceChain(limit = 1000) {
  const events = (await listProvenanceEvents(limit)).sort((a, b) => a.sequence - b.sequence);
  let previousHash: string | null = events[0]?.previousHash ?? null;
  const failures: Array<{ id: string; sequence: number; reason: string }> = [];
  let previousSequence: number | undefined;
  for (const event of events) {
    const failure = (reason: string) => failures.push({ id: event.id, sequence: event.sequence, reason });
    if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) failure('invalid_sequence');
    if (event.sequence === 1 && event.previousHash !== null) failure('genesis_previous_hash_invalid');
    if (previousSequence === undefined && event.sequence > 1) {
      if (event.previousHash === null) failure('missing_window_predecessor');
      else if (!/^[a-f0-9]{64}$/.test(event.previousHash)) failure('invalid_window_predecessor');
      // A read that is not full reached the oldest stored row, so the ledger's beginning is gone.
      if (events.length < provenanceReadLimit(limit)) failure('missing_genesis');
    }
    if (previousSequence !== undefined && event.sequence !== previousSequence + 1) failure('sequence_discontinuity');
    if (event.previousHash !== previousHash) failures.push({ id: event.id, sequence: event.sequence, reason: 'previous_hash_mismatch' });
    if (!isProvenanceEventIntact(event)) failures.push({ id: event.id, sequence: event.sequence, reason: 'event_hash_mismatch' });
    previousHash = event.eventHash;
    previousSequence = event.sequence;
  }
  return {
    ok: failures.length === 0,
    checked: events.length,
    // A mismatch-free window is not independent proof of the chain, its
    // historical completeness, or the truth of the recorded claims.
    scope: events.length === 0 ? 'empty' as const
      : events[0].sequence === 1 ? 'genesis-start' as const : 'recent-window' as const,
    firstCheckedSequence: events[0]?.sequence ?? null,
    independentlyAnchored: false as const,
    failures,
    latestSequence: events.at(-1)?.sequence || 0,
    latestHash: events.at(-1)?.eventHash || null
  };
}

export async function getProvenanceArchitecture() {
  return {
    model: 'cryptographic-provenance',
    databaseAuthority: 'Neon',
    anchoring: 'optional-external-blockchain',
    privateDataOnChain: false,
    revenueTruth: 'external-evidence-plus-verification-policy',
    invariants: [
      'Blockchain is never the primary private-data store.',
      'Hashes prove record integrity, not factual truth by themselves.',
      'External blockchain transactions are trust anchors, not revenue proof.',
      'Verified revenue requires qualifying external payment evidence.',
      'Human authority remains required for irreversible external actions.',
      'Provider and network implementations remain replaceable through adapters.'
    ],
    capabilities: [
      'append-only hash chain',
      'tamper detection',
      'source and external reference provenance',
      'optional public timestamp anchoring',
      'audit-ready event history'
    ]
  };
}
