/** Maximum row count per multi-row upsert (not a byte-size guarantee). */
export const UPSERT_BATCH_ROWS = 500;

/**
 * Group rows for multi-row upserts, so a large index costs a few database round trips
 * instead of one per row.
 *
 * PostgreSQL rejects a statement that touches the same row twice, so only the last row for
 * each key is kept: the same result as writing the rows one at a time. Rows are sorted by
 * key to make batching deterministic. SQL statements also explicitly order their rows
 * by the conflict key to reduce lock-order contention.
 */
export function toUpsertBatches<T>(rows: readonly T[], keyOf: (row: T) => string, size = UPSERT_BATCH_ROWS): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('The upsert batch size must be a positive integer.');
  const latest = new Map<string, T>();
  for (const row of rows) latest.set(keyOf(row), row);
  const ordered = [...latest].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row);
  const batches: T[][] = [];
  for (let start = 0; start < ordered.length; start += size) batches.push(ordered.slice(start, start + size));
  return batches;
}
