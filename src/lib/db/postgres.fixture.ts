import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { getPostgresPool } from './postgres';
import { forgetAppliedSchema, SCHEMA_LOCKS } from './schema-setup';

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
  sqlite.function('jsonb_typeof', value => {
    if (value == null) return null;
    const parsed = JSON.parse(String(value));
    return parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed;
  });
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
    // Apply the supported PostgreSQL additive migrations in order, rather than
    // silently dropping them. Reject unsupported ALTER syntax explicitly.
    let cursor = 0;
    for (const migration of sql.matchAll(/\bALTER TABLE\b[^;]*(?:;|$)/gi)) {
      const offset = migration.index!;
      sqlite.exec(translate(sql.slice(cursor, offset)));
      const match = /^ALTER TABLE\s+([A-Za-z_]\w*)\s+([^;]+);?$/i.exec(migration[0].trim());
      if (!match) throw new Error('Unsupported fixture ALTER TABLE statement');
      const [, table, clauses] = match;
      const getColumn = (column: string) => sqlite.prepare(`PRAGMA table_info("${table}")`).all().find(row => row.name === column);
      for (const clause of clauses.split(/,\s*(?=(?:ADD COLUMN|ALTER COLUMN)\b)/i)) {
        const add = /^ADD COLUMN IF NOT EXISTS\s+([A-Za-z_]\w*)\s+(.+)$/is.exec(clause.trim());
        if (add) {
          const [, column, definition] = add;
          if (!getColumn(column)) sqlite.exec(translate(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`));
          continue;
        }
        // SQLite does not implement ALTER COLUMN. A fresh fixture may already
        // satisfy the exact constraint, but a genuinely missing migration is an error.
        const alter = /^ALTER COLUMN\s+([A-Za-z_]\w*)\s+SET (NOT NULL|DEFAULT\s+(.+))$/is.exec(clause.trim());
        if (!alter) throw new Error('Unsupported fixture ALTER TABLE statement');
        const column = getColumn(alter[1]);
        if (!column || (alter[2].toUpperCase() === 'NOT NULL' ? column.notnull !== 1 : String(column.dflt_value) !== translate(alter[3]))) {
          throw new Error('Fixture cannot apply missing PostgreSQL column constraint');
        }
      }
      cursor = offset + migration[0].length;
    }
    sqlite.exec(translate(sql.slice(cursor)));
  };
  definitions.forEach(define);
  const bound = (value: string | number | boolean | Date | object | null) => {
    if (typeof value === 'boolean') return Number(value);
    if (value instanceof Date) return timestamp(value);
    // Like pg, which sends an object as JSON.
    return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
  };
  const query = async (statement: string, values: Array<string | number | boolean | Date | object | null> = []) => {
    // One connection has nothing to lock against, so only the schema statements themselves run.
    const sql = statement.startsWith(SCHEMA_LOCKS) ? statement.slice(SCHEMA_LOCKS.length) : statement;
    if (fixture.rejects(sql, values)) throw new Error('connection lost');
    // The SQLite single-connection fixture cannot model PostgreSQL lock timeouts.
    if (sql === "SET LOCAL lock_timeout = '5s'") return { rows: [], rowCount: 0 };
    // SQLite models catalog existence only. Exact PostgreSQL schema metadata,
    // invalid indexes and relation-lock behavior are covered by real PG acceptance.
    if (sql.includes('FROM expected e') && sql.includes('LEFT JOIN pg_class c')) {
      const expected = JSON.parse(String(values[0])) as Array<{ name: string; kind: string }>;
      const rows = expected.map(({ name, kind }) => ({
        name,
        present: Boolean(sqlite.prepare('SELECT 1 FROM sqlite_master WHERE name=? AND type=?').get(name, kind === 'r' ? 'table' : 'index')),
        valid: true,
      }));
      return { rows, rowCount: rows.length };
    }
    if (/^\s*(?:CREATE|ALTER)\s/i.test(sql)) {
      define(sql);
      definitions.add(sql);
      return { rows: [], rowCount: 0 };
    }
    const named = Object.fromEntries(values.map((value, index) => [`$${index + 1}`, bound(value)]));
    const prepared = sqlite.prepare(translate(sql));
    if (prepared.columns().length === 0) {
      const result = prepared.run(named);
      return { rows: [], rowCount: /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i.test(sql) ? Number(result.changes) : 0 };
    }
    const rows = prepared.all(named).map((row) => Object.fromEntries(
      Object.entries(row).map(([name, value]) => [name, jsonColumns.has(name) && typeof value === 'string' ? JSON.parse(value) : value]),
    ));
    return { rows, rowCount: rows.length };
  };
  forgetAppliedSchema(getPostgresPool());
  t.mock.method(getPostgresPool(), 'query', query);
  t.mock.method(getPostgresPool(), 'connect', async () => ({ query, release() {} }));
  return fixture;
}
