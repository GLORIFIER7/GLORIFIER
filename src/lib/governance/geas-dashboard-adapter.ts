type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : null;
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const textFields = <K extends string>(value: RecordValue, keys: readonly K[]): Record<K, string> | null => {
  const entries = keys.map(key => [key, value[key]] as const);
  return entries.every(([, field]) => nonempty(field)) ? Object.fromEntries(entries) as Record<K, string> : null;
};

// Each list names its own identity field; one field never substitutes for another.
function decodeList<T>(value: unknown, parse: (row: RecordValue) => T | null, idKey: 'id' | 'sourceId' = 'id'): T[] | null {
  if (!Array.isArray(value)) return null;
  const rows: T[] = [];
  const ids = new Set<string>();
  for (const entry of value) {
    const item = record(entry);
    if (!item) return null;
    const row = parse(item);
    if (row === null) return null;
    const id = item[idKey];
    if (!nonempty(id) || ids.has(id)) return null;
    ids.add(id);
    rows.push(row);
  }
  return rows;
}

function evidenceLink(value: unknown): string | null {
  if (!nonempty(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

const parsePattern = (row: RecordValue) => {
  const fields = textFields(row, ['id', 'title', 'domain', 'pattern']);
  return fields && { ...fields, evidenceUrl: evidenceLink(row.evidenceUrl) };
};
// The reported status is preserved as-is, so one unfamiliar value cannot hide every finding.
const parseFinding = (row: RecordValue) => {
  const fields = textFields(row, ['id', 'controlId', 'recommendation', 'status', 'severity']);
  if (!fields || !['low', 'medium', 'high', 'critical'].includes(fields.severity)) return null;
  return fields;
};

// A complete UTC date-time, as the scanner's toISOString() produces, that names a real instant.
// Date.parse alone accepts "0", date-only values and normalizes impossible dates.
const UTC_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?Z$/;
const utcTimestamp = (value: unknown): string | null => {
  if (!nonempty(value)) return null;
  const match = UTC_TIMESTAMP.exec(value);
  const time = Date.parse(value);
  return match && Number.isFinite(time) && new Date(time).toISOString().startsWith(match[1]) ? value : null;
};

export type GeasDashboardSnapshot = NonNullable<ReturnType<typeof decodeGeasDashboard>>;

/** Accepts the existing same-origin, authenticated server response, not a runtime attestation. */
export function decodeGeasDashboard(httpSuccess: boolean, payload: unknown) {
  const body = record(payload);
  const model = record(body?.model);
  if (!httpSuccess || body?.ok !== true || !model) return null;
  const patterns = decodeList(model.patterns, parsePattern);
  const controls = decodeList(model.controls, row => textFields(row, ['id']));
  const scan = record(body.latestScan);
  const completedAt = utcTimestamp(scan?.completedAt);
  const sources = completedAt ? decodeList(scan?.sources, row =>
    typeof row.ok === 'boolean' ? { ok: row.ok } : null, 'sourceId') : null;
  const findings = completedAt ? decodeList(scan?.drift, parseFinding) : null;
  return {
    patterns,
    controlCount: controls?.length ?? null,
    scan: completedAt ? {
      completedAt, findings,
      sourceResponses: sources ? { responding: sources.filter(row => row.ok).length, total: sources.length } : null,
    } : null,
  };
}
