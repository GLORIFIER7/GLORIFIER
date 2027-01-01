import type { Pool } from 'pg';
import { getOptionalPostgresPool } from '../db/postgres';
import { PostgresLongTermMemoryStore } from './long-term-memory';
import { PostgresMemoryHistoryStore, type MemoryTransaction } from './postgres-memory-history';

/** Node-only, opt-in adapter. Reuses the existing shared PostgreSQL TLS/pool policy. */
export function createOptionalPostgresLongTermMemoryStore(): PostgresLongTermMemoryStore | null {
  const pool = getOptionalPostgresPool();
  if (!pool) return null;
  return new PostgresLongTermMemoryStore(async (sql, values = []) => {
    const result = await pool.query(sql, values);
    return { rows: result.rows as Array<Record<string, unknown>>, rowCount: result.rowCount };
  });
}

/** Commit if the work resolves, otherwise roll back and drop a connection that cannot. */
export function createPostgresMemoryTransaction(pool: Pick<Pool, 'connect'>): MemoryTransaction {
  return async work => {
    const client = await pool.connect();
    let broken: Error | undefined;
    let rolledBack = false;
    // The pool listens only to idle clients. Without this, a connection lost during
    // the work is an unhandled 'error' event, which stops the whole Node process.
    const onLost = (failure: Error): void => { broken = failure; };
    client.on('error', onLost);
    try {
      await client.query('BEGIN');
      const result = await work(async (sql, values = []) => {
        const { rows, rowCount } = await client.query(sql, values);
        return { rows: rows as Array<Record<string, unknown>>, rowCount };
      });
      // A statement error caught by work can leave the transaction aborted.
      // PostgreSQL acknowledges COMMIT in that state with a ROLLBACK tag.
      const { command } = await client.query('COMMIT');
      rolledBack = command === 'ROLLBACK';
      if (command !== 'COMMIT') throw new Error('memory transaction did not commit');
      return result;
    } catch (error) {
      if (!rolledBack) await client.query('ROLLBACK').catch(onLost);
      throw error;
    } finally {
      client.off('error', onLost);
      client.release(broken);
    }
  };
}

/** Memory v2 with history, or null without DATABASE_URL. Never a volatile fallback. */
export function createOptionalPostgresMemoryHistoryStore(): PostgresMemoryHistoryStore | null {
  const pool = getOptionalPostgresPool();
  return pool && new PostgresMemoryHistoryStore(createPostgresMemoryTransaction(pool));
}
