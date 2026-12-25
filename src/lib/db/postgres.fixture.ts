import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { getPostgresPool } from './postgres';

/** Translates the PostgreSQL syntax that the tested statements use. */
const translate = (sql: string) => sql
  .replace(/^BEGIN ISOLATION LEVEL READ COMMITTED$/, 'BEGIN')
  .replace(/::\w+/g, '')
  .replaceAll(' FOR UPDATE', '')
  .replaceAll('BIGSERIAL PRIMARY KEY', 'INTEGER PRIMARY KEY')
  .replaceAll('jsonb_array_length', 'json_array_length')
  .replaceAll('CURRENT_DATE', 'date(NOW())')
  .replaceAll('DEFAULT NOW()', 'DEFAULT (NOW())')
  .replace(/(\w+\([\w.]*\)|[\w.]+) ([+-]) INTERVAL '([^']+)'/g, "datetime($1, '$2$3')")
  .replace(/(\w+) ?= ?\1 \|\| (\$\d+)/g, '$1=json_join($1, $2)')
  .replace(/(\w+) @> (\$\d+)/g, 'json_contains($1, $2)');

/** A time in the form that NOW() has here, so that the two compare as text. */
const timestamp = (time: Date) => time.toISOString().slice(0, 19).replace('T', ' ');

/** Table definitions of earlier tests. Some modules create their tables only once per process. */
const definitions = new Set<string>();

/**
 * Replaces PostgreSQL with in-memory SQLite for one test. The application's own statements run, so
 * its real conflict, lookup and balance rules decide. Sessions share one connection: this shows what
 * is saved, not how two sessions interleave.
 */
export function postgresFixture(t: TestContext) {
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => {
    sqlite.close();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  const fixture = {
    /** Days by which the database clock is ahead. */
    daysLater: 0,
    /** A statement for which this returns true is rejected, like a dropped connection. */
    rejects: (_sql: string, _values: unknown[]): boolean => false,
    exec: (sql: string) => sqlite.exec(sql),
    rows: (sql: string) => sqlite.prepare(sql).all().map((row) => ({ ...row })),
  };
  sqlite.function('NOW', () => timestamp(new Date(Date.now() + fixture.daysLater * 86_400_000)));
  sqlite.function('hashtext', (key) => key);
  sqlite.function('jsonb_typeof', value => value == null ? null : typeof JSON.parse(String(value)));
  sqlite.function('pg_advisory_xact_lock', (_key) => null);
  sqlite.function('json_contains', (stored, wanted) => {
    const values = JSON.parse(String(stored)) as unknown[];
    return (JSON.parse(String(wanted)) as unknown[]).every((value) => values.includes(value)) ? 1 : 0;
  });
  // Like jsonb ||, which joins two arrays and merges two objects.
  sqlite.function('json_join', (left, right) => {
    const [a, b] = [JSON.parse(String(left)), JSON.parse(String(right))];
    return JSON.stringify(Array.isArray(a) ? [...a, ...b] : { ...a, ...b });
  });

  const jsonColumns = new Set<string>();
  const define = (sql: string) => {
    for (const [, column] of sql.matchAll(/(\w+) JSONB/g)) jsonColumns.add(column);
    // SQLite has no ADD COLUMN IF NOT EXISTS; a new table already has every added column.
    sqlite.exec(translate(sql.replace(/ALTER TABLE [^;]*;?/g, '')));
  };
  definitions.forEach(define);
  const bound = (value: string | number | boolean | Date | null) => {
    if (typeof value === 'boolean') return Number(value);
    return value instanceof Date ? timestamp(value) : value;
  };
  const query = async (sql: string, values: Array<string | number | boolean | Date | null> = []) => {
    if (fixture.rejects(sql, values)) throw new Error('connection lost');
    // The SQLite single-connection fixture cannot model PostgreSQL lock timeouts.
    if (sql === "SET LOCAL lock_timeout = '5s'") return { rows: [], rowCount: 0 };
    if (/^\s*CREATE TABLE/.test(sql)) {
      define(sql);
      definitions.add(sql);
      return { rows: [], rowCount: 0 };
    }
    const named = Object.fromEntries(values.map((value, index) => [`$${index + 1}`, bound(value)]));
    const rows = sqlite.prepare(translate(sql)).all(named).map((row) => Object.fromEntries(
      Object.entries(row).map(([name, value]) => [name, jsonColumns.has(name) && typeof value === 'string' ? JSON.parse(value) : value]),
    ));
    return { rows, rowCount: rows.length };
  };
  t.mock.method(getPostgresPool(), 'query', query);
  t.mock.method(getPostgresPool(), 'connect', async () => ({ query, release() {} }));
  return fixture;
}
