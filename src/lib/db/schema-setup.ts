import type { Pool } from 'pg';

type SchemaDatabase = Pick<Pool, 'query'>;

// Keep this prefix and the DDL in one parameterless simple-query message. PostgreSQL
// executes them in one implicit transaction on the same connection. Set the timeout
// first so that it covers both the advisory lock and the subsequent table locks.
export const SCHEMA_LOCKS = `SET LOCAL lock_timeout = '5s';
SELECT pg_advisory_xact_lock(hashtext('glorifier_schema_setup')::bigint);
`;

const applied = new WeakMap<SchemaDatabase, Map<string, Promise<void>>>();

/**
 * Runs a module's idempotent schema statements once per process and database pool.
 *
 * `CREATE ... IF NOT EXISTS` is neither free nor safe to repeat on every request. Two first
 * requests on an empty database collide in the PostgreSQL catalog, and `CREATE INDEX` and
 * `ALTER TABLE` take a table lock even when nothing is left to do, so they wait for open writes
 * or a running backup and hold up everything that arrives after them.
 *
 * Callers in this process share one run. Processes that start together take turns on the
 * advisory lock. A table lock that is not free within five seconds fails the setup, and a
 * failed setup runs again on the next call. The statements form one transaction.
 */
export const applySchema = (db: SchemaDatabase, statements: string): Promise<void> => {
  let setups = applied.get(db);
  if (!setups) applied.set(db, setups = new Map());
  let setup = setups.get(statements);
  if (!setup) {
    const current = setups;
    setup = Promise.resolve()
      .then(() => db.query(SCHEMA_LOCKS + statements))
      .then(() => undefined, (error) => {
        current.delete(statements);
        throw error;
      });
    setups.set(statements, setup);
  }
  return setup;
};

/** For a pool whose database was replaced by an empty one, as between two tests. */
export const forgetAppliedSchema = (db: SchemaDatabase): void => { applied.delete(db); };
