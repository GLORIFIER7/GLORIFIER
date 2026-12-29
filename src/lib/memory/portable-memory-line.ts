import { parsePortableMemoryRecord, type MemoryRecord } from './long-term-memory.ts';

/**
 * Strict JSON Lines reading for glorifier-memory-v1, with the limits and
 * verdicts of the C importer, Python validator and Rust reader. JSON.parse alone keeps
 * the last of two repeated fields, so an ambiguous line would be read here and
 * refused elsewhere. Reading is not authorization: the caller supplies the
 * scope it is allowed to see.
 */
export const maxPortableLineBytes = 16_384;
export const maxPortableRecords = 1_000;
export const maxPortableBytes = 16 * 1024 * 1024;

const recordFieldCount = 10;
// Python's str.strip() also removes U+001C-U+001F and U+0085. parsePortableMemoryRecord
// already refuses text that JavaScript trims to nothing, so both rules hold here.
const visibleToPython = /[^\t-\r\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u;
const loneSurrogate = /\p{Surrogate}/u;
const jsonString = /"(?:[^"\\]|\\.)*"/gs;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** One complete JSON text in valid UTF-8. The error never repeats the text. */
export function parseJsonBytes(bytes: Uint8Array): { text: string; value: unknown } {
  try {
    const text = utf8.decode(bytes);
    return { text, value: JSON.parse(text) };
  } catch {
    throw new Error('invalid memory line: not one UTF-8 JSON value');
  }
}

/** The text rules that JSON.parse and trim() do not cover. */
export function checkPortableText(record: MemoryRecord): void {
  for (const field of ['content', 'sourceRef'] as const) {
    if (loneSurrogate.test(record[field]) || !visibleToPython.test(record[field])) {
      throw new Error(`invalid memory line: ${field} is blank or not well-formed`);
    }
  }
}

/** Parse one line, with or without its line feed. Errors never repeat record text. */
export function parsePortableMemoryLine(bytes: Uint8Array): MemoryRecord {
  if (bytes.byteLength > maxPortableLineBytes) throw new Error('invalid memory line: exceeds 16 KiB');
  const { text, value } = parseJsonBytes(bytes);
  const record = parsePortableMemoryRecord(value);
  // Every value is a scalar by now, so each colon outside a string is one field.
  if (text.replace(jsonString, '').split(':').length - 1 !== recordFieldCount) {
    throw new Error('invalid memory line: repeated field');
  }
  checkPortableText(record);
  return record;
}

/** Read one authorized scope completely, or nothing at all. */
export function parsePortableMemoryJsonl(
  bytes: Uint8Array, tenantId: string, subjectId: string,
): MemoryRecord[] {
  if (bytes.byteLength > maxPortableBytes) throw new Error('invalid memory export: exceeds 16 MiB');
  const records = new Map<string, MemoryRecord>();
  for (let start = 0; start < bytes.byteLength;) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline === -1 ? bytes.byteLength : newline + 1;
    const line = bytes.subarray(start, end);
    start = end;
    if (line.byteLength > maxPortableLineBytes) throw new Error('invalid memory line: exceeds 16 KiB');
    if (line.every(byte => byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a)) continue;
    if (records.size === maxPortableRecords) throw new Error('invalid memory export: exceeds 1,000 records');
    const record = parsePortableMemoryLine(line);
    if (record.tenantId !== tenantId || record.subjectId !== subjectId) {
      throw new Error('invalid memory export: record outside the expected scope');
    }
    if (records.has(record.memoryKey)) throw new Error('invalid memory export: repeated memoryKey');
    records.set(record.memoryKey, record);
  }
  return [...records.values()];
}
