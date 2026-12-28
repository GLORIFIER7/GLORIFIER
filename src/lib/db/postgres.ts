import { readFileSync } from 'node:fs';
import { Pool } from 'pg';

const loadDatabaseCa = (path: string): string => {
  try {
    const ca = readFileSync(path, 'utf8');
    if (!ca.trim()) throw new Error('CA bundle is empty');
    return ca;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown file-read error';
    throw new Error(`DATABASE_SSL_CA is configured but its CA bundle could not be read at "${path}": ${detail}`);
  }
};

let pool: Pool | null = null;

const getDatabaseConnection = (): { connectionString: string; sslnegotiation?: 'postgres' | 'direct' } => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not configured');

  // pg parses connectionString after the explicit Pool options. TLS URI
  // parameters can therefore replace the central SSL object, not just augment it.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL URL');
  }
  // Certificate paths must come from explicitly governed configuration, not
  // the connection URL (pg would otherwise read the named files).
  for (const name of ['sslcert', 'sslkey', 'sslrootcert']) {
    if (parsed.searchParams.has(name)) {
      throw new Error('DATABASE_URL TLS certificate options are not supported; use DATABASE_SSL_CA for the trusted CA bundle');
    }
  }
  const negotiation = parsed.searchParams.get('sslnegotiation');
  if (negotiation !== null && negotiation !== 'postgres' && negotiation !== 'direct') {
    throw new Error('DATABASE_URL TLS negotiation mode is invalid');
  }
  if (parsed.searchParams.getAll('sslnegotiation').length > 1) {
    throw new Error('DATABASE_URL TLS negotiation mode must not be repeated');
  }
  // Direct PostgreSQL negotiation can be retained as a separate Pool option;
  // leaving it in the URL makes pg set ssl=true and discard the custom CA.
  for (const name of ['ssl', 'sslmode', 'uselibpqcompat', 'sslnegotiation']) {
    parsed.searchParams.delete(name);
  }
  return { connectionString: parsed.toString(), ...(negotiation ? { sslnegotiation: negotiation } : {}) };
};

const getDatabaseSslMode = (): 'disabled' | 'required' | 'invalid' => {
  // The disable switch is permitted only for isolated non-production databases.
  if (process.env.NODE_ENV !== 'production') return 'disabled';
  if (process.env.DATABASE_SSL === 'disable') return 'invalid';
  return 'required';
};

const getDatabaseCaOptions = (): { ca?: string } => {
  const caPath = process.env.DATABASE_SSL_CA;
  if (!caPath) return {};
  return { ca: loadDatabaseCa(caPath) };
};

const getDatabaseSsl = () => {
  const mode = getDatabaseSslMode();
  if (mode === 'invalid') {
    throw new Error('DATABASE_SSL=disable is not permitted in production');
  }
  if (mode === 'disabled') return false;

  // Production TLS must validate the server certificate to prevent MITM attacks.
  // DATABASE_SSL_CA may point to a trusted CA bundle for private database certificates.
  return {
    rejectUnauthorized: true,
    ...getDatabaseCaOptions(),
  };
};

/**
 * A server restart, a failover or a cut network ends pooled connections from the outside.
 * pg reports that as an 'error' event, on the pool for an idle connection and on the client
 * for one that a transaction holds. Without a listener Node ends the whole process.
 * The query that was running still rejects, and pg never hands out the lost client again,
 * so there is nothing to retry here: the outcome of a write is the caller's to reconcile.
 */
const surviveLostConnections = (created: Pool): Pool => {
  created.on('connect', (client) => {
    client.on('error', (error: Error & { code?: string }) => {
      // Messages can contain server, account or query details. Limit diagnostics to
      // five-character SQLSTATE values and known socket error names.
      const code = typeof error.code === 'string' && /^(?:[0-9A-Z]{5}|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)$/.test(error.code)
        ? error.code : 'unknown';
      console.warn('[PostgreSQL] connection lost:', code);
    });
  });
  // The client's listener above has already reported it.
  created.on('error', () => undefined);
  return created;
};

const createPostgresPool = (): Pool => surviveLostConnections(new Pool({
  ...getDatabaseConnection(),
  max: Number(process.env.DB_POOL_MAX || 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  // A cut network sends no reset. Without probes a query that is waiting for its answer waits forever.
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
  ssl: getDatabaseSsl(),
}));

export const getPostgresPool = (): Pool => {
  if (!pool) pool = createPostgresPool();
  return pool;
};

/**
 * Return the shared PostgreSQL pool when DATABASE_URL is configured.
 * Optional persistence modules can preserve memory-only behavior without
 * creating a separate pool or weakening the central TLS policy.
 */
export const getOptionalPostgresPool = (): Pool | null =>
  process.env.DATABASE_URL ? getPostgresPool() : null;

export const checkPostgres = async (): Promise<{ ok: boolean; database?: string; latencyMs?: number; error?: string }> => {
  const started = Date.now();
  try {
    const result = await getPostgresPool().query('SELECT current_database() AS database');
    return { ok: true, database: result.rows[0]?.database, latencyMs: Date.now() - started };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, error: error instanceof Error ? error.message : 'PostgreSQL connection failed' };
  }
};
