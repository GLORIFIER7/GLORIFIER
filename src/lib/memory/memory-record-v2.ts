import { createHash } from 'node:crypto';
import { parsePortableMemoryRecord, type MemoryRecord } from './long-term-memory.ts';
import { maxPortableLineBytes, parsePortableMemoryLine } from './portable-memory-line.ts';

/**
 * glorifier-memory-v2: one canonical line per record revision. The same record is
 * the same bytes, and has the same SHA-256, in C, TypeScript, Python and Rust.
 * A digest shows that bytes are unchanged, not that the text is true, who wrote
 * it, or that a reader may see it. No reader accepts a status other than NOT VERIFIED.
 */
export const memoryV2Format = 'glorifier-memory-v2';
export const maxBundleLines = 10_000;
export const maxBundleBytes = 64 * 1024 * 1024;

const classifications = ['unclassified', 'public', 'internal', 'confidential', 'restricted'] as const;
export type MemoryClassification = typeof classifications[number];

export interface MemoryRecordV2 extends MemoryRecord {
  format: typeof memoryV2Format;
  /** Assigned once and kept by every later revision. */
  recordId: string;
  classification: MemoryClassification;
  sourceRevision: string | null;
  sourceSha256: string | null;
  /** Digest of the revision this one replaces; null when there is none or it was not carried over. */
  supersedesSha256: string | null;
  expiresAt: string | null;
}

const v1Fields = ['tenantId', 'subjectId', 'memoryKey', 'category', 'content', 'sourceRef', 'status', 'version',
  'createdAt', 'updatedAt'] as const;
// Every field name in canonical order, which is plain ASCII order.
const fields = [...v1Fields, 'format', 'recordId', 'classification', 'sourceRevision', 'sourceSha256',
  'supersedesSha256', 'expiresAt'].sort((left, right) => (left < right ? -1 : 1)) as Array<keyof MemoryRecordV2>;
const recordIdPattern = /^mem_[0-9a-f]{32}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** The canonical line, without its line feed. */
export function canonicalMemoryLine(record: MemoryRecordV2): string {
  return JSON.stringify(record, fields);
}

export function memoryRevisionSha256(record: MemoryRecordV2): string {
  return sha256(canonicalMemoryLine(record));
}

function pickV1(record: MemoryRecordV2, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return { ...Object.fromEntries(v1Fields.map(field => [field, record[field]])), ...overrides } as MemoryRecord;
}

const optional = (value: unknown, pattern: RegExp): boolean =>
  value === null || (typeof value === 'string' && pattern.test(value));

export function checkMemoryRecordV2(value: unknown): MemoryRecordV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid memory v2 record');
  const record = value as MemoryRecordV2;
  if (Object.keys(record).length !== fields.length || fields.some(field => !Object.hasOwn(record, field)) ||
      record.format !== memoryV2Format) {
    throw new Error('invalid memory v2 fields');
  }
  // The v1 rules hold unchanged: field types first, then the text rules of its strict line reader.
  parsePortableMemoryLine(Buffer.from(JSON.stringify(parsePortableMemoryRecord(pickV1(record)))));
  if (typeof record.recordId !== 'string' || !recordIdPattern.test(record.recordId)) throw new Error('invalid recordId');
  if (!classifications.includes(record.classification)) throw new Error('invalid classification');
  if (!optional(record.sourceRevision, identifierPattern)) throw new Error('invalid sourceRevision');
  if (!optional(record.sourceSha256, sha256Pattern)) throw new Error('invalid sourceSha256');
  if (!optional(record.supersedesSha256, sha256Pattern) || (record.version === 1 && record.supersedesSha256 !== null)) {
    throw new Error('invalid supersedesSha256');
  }
  if (record.updatedAt < record.createdAt) throw new Error('invalid updatedAt: precedes createdAt');
  if (record.expiresAt !== null) {
    parsePortableMemoryRecord(pickV1(record, { updatedAt: record.expiresAt }));
    if (record.expiresAt < record.createdAt) throw new Error('invalid expiresAt: precedes createdAt');
  }
  if (Buffer.byteLength(canonicalMemoryLine(record)) + 1 > maxPortableLineBytes) {
    throw new Error('invalid memory line: exceeds 16 KiB');
  }
  return record;
}

/** Accept exactly the canonical bytes, with or without the line feed. */
export function parseMemoryLineV2(bytes: Uint8Array): MemoryRecordV2 {
  const body = bytes.at(-1) === 0x0a ? bytes.subarray(0, -1) : bytes;
  if (body.byteLength + 1 > maxPortableLineBytes) throw new Error('invalid memory line: exceeds 16 KiB');
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body));
  } catch {
    throw new Error('invalid memory line: not one UTF-8 JSON value');
  }
  const record = checkMemoryRecordV2(value);
  // Comparing bytes also refuses repeated fields, spaces and other spellings of the same text.
  if (!Buffer.from(canonicalMemoryLine(record)).equals(body)) throw new Error('invalid memory line: not canonical');
  return record;
}

/** Carry a v1 record over without inventing what it never said. */
export function upgradeMemoryRecord(value: unknown): MemoryRecordV2 {
  const record = parsePortableMemoryRecord(value);
  const name = ['glorifier-memory-v1', record.tenantId, record.subjectId, record.memoryKey, record.createdAt].join('\0');
  return checkMemoryRecordV2({
    ...record, format: memoryV2Format, recordId: `mem_${sha256(name).slice(0, 32)}`, classification: 'unclassified',
    sourceRevision: null, sourceSha256: null, supersedesSha256: null, expiresAt: null,
  });
}

/** True if record is the next revision of exactly this previous one. */
export function followsRevision(previous: MemoryRecordV2, record: MemoryRecordV2): boolean {
  return record.recordId === previous.recordId && record.memoryKey === previous.memoryKey &&
    record.version === previous.version + 1 && record.createdAt === previous.createdAt &&
    record.updatedAt >= previous.updatedAt && record.supersedesSha256 === memoryRevisionSha256(previous);
}

/** Read every revision of one authorized scope, in key and version order, or nothing at all. */
export function parseMemoryBundle(bytes: Uint8Array, tenantId: string, subjectId: string): MemoryRecordV2[] {
  if (!identifierPattern.test(tenantId) || !identifierPattern.test(subjectId)) throw new Error('invalid bundle scope');
  if (bytes.byteLength > maxBundleBytes) throw new Error('invalid memory bundle: exceeds its budget');
  const records: MemoryRecordV2[] = [];
  const owners = new Set<string>();
  for (let start = 0; start < bytes.byteLength;) {
    if (records.length === maxBundleLines) throw new Error('invalid memory bundle: exceeds its budget');
    const newline = bytes.indexOf(0x0a, start);
    if (newline === -1) throw new Error('invalid memory bundle: truncated line');
    const record = parseMemoryLineV2(bytes.subarray(start, newline + 1));
    start = newline + 1;
    if (record.tenantId !== tenantId || record.subjectId !== subjectId) {
      throw new Error('invalid memory bundle: record outside the expected scope');
    }
    const previous = records.at(-1);
    if (previous?.memoryKey === record.memoryKey) {
      if (!followsRevision(previous, record)) throw new Error('invalid memory bundle: revision does not follow');
    } else {
      if (previous && record.memoryKey < previous.memoryKey) throw new Error('invalid memory bundle: keys not ordered');
      if (owners.has(record.recordId)) throw new Error('invalid memory bundle: one recordId for two keys');
      owners.add(record.recordId);
    }
    records.push(record);
  }
  return records;
}

export function formatMemoryBundle(records: readonly MemoryRecordV2[]): Buffer {
  const ordered = [...records].sort((left, right) =>
    left.memoryKey === right.memoryKey ? left.version - right.version : left.memoryKey < right.memoryKey ? -1 : 1);
  return Buffer.from(ordered.map(record => `${canonicalMemoryLine(checkMemoryRecordV2(record))}\n`).join(''));
}
