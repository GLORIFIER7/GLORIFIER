import crypto from 'node:crypto';
import express, { type Request, type RequestHandler, type Response } from 'express';
import type { Pool } from 'pg';
import { A2A_JSONRPC_PATH, A2A_MACHINE_SCOPE, buildA2AOAuthMetadata, validatedA2AOrigin } from './a2a-v1';

// Self-service machine identity for A2A agents: OAuth 2.0 dynamic client registration
// (RFC 7591) plus the client credentials grant (RFC 6749 section 4.4). A machine token
// is accepted only on the A2A JSON-RPC endpoint and grants only requester-scoped task
// intake; submitted tasks still wait for human-owner approval before execution.
export const A2A_MACHINE_TOKEN_TTL_SECONDS = 600;
export const A2A_MACHINE_SUBJECT_PREFIX = 'a2a-client:';
export const A2A_MAX_MACHINE_CLIENTS = 10_000;
const MIN_SIGNING_SECRET_CHARS = 32;
const CLOCK_SKEW_SECONDS = 60;
const CLIENT_ID_PATTERN = /^a2a-client-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SECRET_PATTERN = /^a2as_[A-Za-z0-9_-]{43}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const TOKEN_TYPE = 'at+jwt';

type A2AClientAuthMethod = 'client_secret_basic' | 'client_secret_post';
const A2A_CLIENT_SECRET_TTL_SECONDS = 30 * 24 * 60 * 60;
const A2A_GLOBAL_REGISTRATION_LIMIT = 100;
const A2A_REGISTRATION_WINDOW_MS = 60 * 60 * 1000;
const A2A_RETIRED_CLIENT_RETENTION_MS = 24 * 60 * 60 * 1000;
// Bound retained rows separately from active client capacity.
const A2A_MAX_RETAINED_CLIENTS = A2A_MAX_MACHINE_CLIENTS + 24 * A2A_GLOBAL_REGISTRATION_LIMIT;

export interface A2AMachineClientRecord {
  clientId: string;
  clientName: string;
  secretSha256: string;
  createdAt: string;
  revokedAt: string | null;
  authMethod: A2AClientAuthMethod | null;
  expiresAt: string | null;
}

function activeUntilMs(client: A2AMachineClientRecord): number {
  return client.revokedAt === null &&
    (client.authMethod === 'client_secret_basic' || client.authMethod === 'client_secret_post') &&
    client.expiresAt !== null ? Date.parse(client.expiresAt) : Number.NEGATIVE_INFINITY;
}

function isActiveClient(client: A2AMachineClientRecord, now: number): boolean {
  return activeUntilMs(client) > now * 1000;
}

export interface A2AMachineClientStore {
  admit(record: A2AMachineClientRecord): Promise<boolean>;
  get(clientId: string): Promise<A2AMachineClientRecord | null>;
  revoke(clientId: string, revokedAt: string): Promise<boolean>;
}

export function createMemoryA2AMachineClientStore(): A2AMachineClientStore {
  // Parse timestamps only when a record changes. Keep the same bounded scan
  // for admission so out-of-order clocks still get an exact count.
  const entry = (record: A2AMachineClientRecord) => ({
    record,
    createdAt: Date.parse(record.createdAt),
    retiredAt: Date.parse(record.revokedAt ?? record.expiresAt ?? record.createdAt),
    activeUntil: activeUntilMs(record),
  });
  const clients = new Map<string, ReturnType<typeof entry>>();
  return {
    async admit(record) {
      if (clients.has(record.clientId)) throw new Error('A2A client already exists.');
      const candidate = entry({ ...record });
      const now = candidate.createdAt;
      const cutoff = now - A2A_REGISTRATION_WINDOW_MS;
      let active = 0, recent = 0;
      for (const [id, client] of clients) {
        if (client.retiredAt <= now - A2A_RETIRED_CLIENT_RETENTION_MS) { clients.delete(id); continue; }
        if (client.activeUntil > now) active++;
        if (client.createdAt > cutoff) recent++;
      }
      if (active >= A2A_MAX_MACHINE_CLIENTS || clients.size >= A2A_MAX_RETAINED_CLIENTS ||
          recent >= A2A_GLOBAL_REGISTRATION_LIMIT) return false;
      clients.set(record.clientId, candidate);
      return true;
    },
    async get(clientId) { const c = clients.get(clientId); return c ? { ...c.record } : null; },
    async revoke(clientId, revokedAt) {
      const c = clients.get(clientId)?.record;
      if (!c || c.revokedAt) return false;
      clients.set(clientId, entry({ ...c, revokedAt }));
      return true;
    },
  };
}

const TABLE = 'glorifier_a2a_machine_clients';
const SCHEMA_LOCK_KEY = 'glorifier_a2a_machine_clients_schema_v1';

export function createPostgresA2AMachineClientStore(getPool: () => Pool): A2AMachineClientStore {
  // The readiness promise owns the pool it initialized. Never return a later
  // factory result whose schema was not initialized by this store.
  let ready: Promise<Pool> | null = null;
  const pool = () => {
    ready ??= Promise.resolve().then(async () => {
      const p = getPool();
      const connection = await p.connect();
      let discard = false;
      try {
        await connection.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await connection.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [SCHEMA_LOCK_KEY]);
        await connection.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL, secret_sha256 TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ, auth_method TEXT, expires_at TIMESTAMPTZ)`);
        await connection.query(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS auth_method TEXT, ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`);
        await connection.query('COMMIT');
      } catch (error) {
        try { await connection.query('ROLLBACK'); } catch { discard = true; }
        throw error;
      } finally {
        connection.release(discard);
      }
      return p;
    }).catch((error) => { ready = null; throw error; });
    return ready;
  };
  const toRecord = (row: Record<string, unknown>): A2AMachineClientRecord => ({
    clientId: String(row.client_id),
    clientName: String(row.client_name),
    secretSha256: String(row.secret_sha256),
    createdAt: new Date(row.created_at as string).toISOString(),
    revokedAt: row.revoked_at ? new Date(row.revoked_at as string).toISOString() : null,
    authMethod: row.auth_method === 'client_secret_basic' || row.auth_method === 'client_secret_post' ? row.auth_method : null,
    expiresAt: row.expires_at ? new Date(row.expires_at as string).toISOString() : null,
  });
  return {
    async admit(c) {
      const connection = await (await pool()).connect();
      let discard = false;
      try {
        await connection.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        await connection.query(`LOCK TABLE ${TABLE} IN SHARE ROW EXCLUSIVE MODE`);
        await connection.query(`DELETE FROM ${TABLE} WHERE COALESCE(revoked_at, expires_at, created_at) <= $1::timestamptz - interval '1 day'`, [c.createdAt]);
        const r = await connection.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE revoked_at IS NULL AND auth_method IN ('client_secret_basic', 'client_secret_post') AND expires_at > $1::timestamptz)::int AS active, COUNT(*) FILTER (WHERE created_at > $1::timestamptz - interval '1 hour')::int AS recent FROM ${TABLE}`, [c.createdAt]);
        const { total, active, recent } = r.rows[0];
        if (active >= A2A_MAX_MACHINE_CLIENTS || total >= A2A_MAX_RETAINED_CLIENTS || recent >= A2A_GLOBAL_REGISTRATION_LIMIT) {
          await connection.query('COMMIT');
          return false;
        }
        await connection.query(`INSERT INTO ${TABLE} (client_id, client_name, secret_sha256, created_at, revoked_at, auth_method, expires_at) VALUES ($1, $2, $3, $4, NULL, $5, $6)`, [c.clientId, c.clientName, c.secretSha256, c.createdAt, c.authMethod, c.expiresAt]);
        await connection.query('COMMIT');
        return true;
      } catch (error) {
        try { await connection.query('ROLLBACK'); } catch { discard = true; }
        throw error;
      } finally { connection.release(discard); }
    },
    async get(clientId) {
      const r = await (await pool()).query(`SELECT client_id, client_name, secret_sha256, created_at, revoked_at, auth_method, expires_at FROM ${TABLE} WHERE client_id = $1`, [clientId]);
      return r.rows[0] ? toRecord(r.rows[0]) : null;
    },
    async revoke(clientId, revokedAt) {
      const r = await (await pool()).query(`UPDATE ${TABLE} SET revoked_at = $2 WHERE client_id = $1 AND revoked_at IS NULL`, [clientId, revokedAt]);
      return (r.rowCount ?? 0) === 1;
    },
  };
}

const sha256Hex = (value: string) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const b64urlJson = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Domain-separated HMAC key; null (fail closed) when the server secret is missing or weak. */
export function deriveA2AMachineTokenKey(signingSecret: string): Buffer | null {
  const secret = signingSecret.trim();
  if (secret.length < MIN_SIGNING_SECRET_CHARS) return null;
  return crypto.createHmac('sha256', secret).update('glorifier-a2a-machine-access-token-v1').digest();
}

export function issueA2AMachineAccessToken(key: Buffer, origin: string, clientId: string, nowSeconds: number): string {
  const header = b64urlJson({ alg: 'HS256', typ: TOKEN_TYPE });
  const payload = b64urlJson({
    iss: origin,
    aud: new URL(A2A_JSONRPC_PATH, origin).toString(),
    sub: A2A_MACHINE_SUBJECT_PREFIX + clientId,
    client_id: clientId,
    scope: A2A_MACHINE_SCOPE,
    iat: nowSeconds,
    exp: nowSeconds + A2A_MACHINE_TOKEN_TTL_SECONDS,
    jti: crypto.randomUUID(),
  });
  const signature = crypto.createHmac('sha256', key).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

/** Returns the client ID of a structurally valid, unexpired, correctly signed token, else null. */
export function verifyA2AMachineAccessToken(key: Buffer, origin: string, token: string, nowSeconds: number): string | null {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) return null;
  const expected = crypto.createHmac('sha256', key).update(`${parts[0]}.${parts[1]}`).digest('base64url');
  if (!safeEqual(expected, parts[2])) return null;
  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(header) || Object.keys(header).length !== 2 || header.alg !== 'HS256' || header.typ !== TOKEN_TYPE) return null;
  if (!isRecord(payload)) return null;
  const { iss, aud, sub, client_id: clientId, scope, iat, exp } = payload;
  if (iss !== origin || aud !== new URL(A2A_JSONRPC_PATH, origin).toString() || scope !== A2A_MACHINE_SCOPE) return null;
  if (typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId) || sub !== A2A_MACHINE_SUBJECT_PREFIX + clientId) return null;
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return null;
  const issuedAt = iat as number;
  const expiresAt = exp as number;
  if (expiresAt - issuedAt !== A2A_MACHINE_TOKEN_TTL_SECONDS || issuedAt > nowSeconds + CLOCK_SKEW_SECONDS || expiresAt <= nowSeconds) return null;
  return clientId;
}

export interface A2AMachineAuthDependencies {
  isEnabled?(): boolean;
  getStore(): A2AMachineClientStore | null;
  getSigningSecret(): string;
  getPublicBaseUrl(): string;
  /** Owner-only guard for revocation; never public. */
  requireOwner: RequestHandler;
  nowMs?(): number;
}

interface ResolvedConfig { store: A2AMachineClientStore; key: Buffer; origin: string }

function resolveConfig(deps: A2AMachineAuthDependencies): ResolvedConfig | null {
  const store = deps.getStore();
  const key = deriveA2AMachineTokenKey(deps.getSigningSecret());
  let origin: string;
  try {
    origin = validatedA2AOrigin(deps.getPublicBaseUrl().trim());
  } catch {
    return null;
  }
  return store && key ? { store, key, origin } : null;
}

const nowSeconds = (deps: A2AMachineAuthDependencies) => Math.floor((deps.nowMs?.() ?? Date.now()) / 1000);

/**
 * Resolve the requester identity for a machine bearer token on the A2A endpoint.
 * Returns null for anything that is not a valid, unrevoked machine token so the caller
 * can fall back to user authentication.
 */
export function createA2AMachineIdentityResolver(deps: A2AMachineAuthDependencies) {
  return async (authorization: string | undefined): Promise<string | null> => {
    if (deps.isEnabled?.() !== true) return null;
    const match = /^Bearer +([A-Za-z0-9_.-]{1,2048})$/i.exec(authorization ?? '');
    if (!match) return null;
    const config = resolveConfig(deps);
    if (!config) return null;
    const clientId = verifyA2AMachineAccessToken(config.key, config.origin, match[1], nowSeconds(deps));
    if (!clientId) return null;
    try {
      const client = await config.store.get(clientId);
      return client && isActiveClient(client, nowSeconds(deps)) ? A2A_MACHINE_SUBJECT_PREFIX + clientId : null;
    } catch {
      return null;
    }
  };
}

const noStore = (res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
};
const oauthError = (res: Response, status: number, error: string, description: string) =>
  res.status(status).json({ error, error_description: description });

function parseBasicCredentials(header: string | undefined): { clientId: string; clientSecret: string } | null | 'invalid' {
  if (!header) return null;
  const match = /^Basic +([A-Za-z0-9+/]+={0,2})$/i.exec(header);
  if (!match) return 'invalid';
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return 'invalid';
  try {
    return {
      clientId: decodeURIComponent(decoded.slice(0, separator).replace(/\+/g, ' ')),
      clientSecret: decodeURIComponent(decoded.slice(separator + 1).replace(/\+/g, ' ')),
    };
  } catch {
    return 'invalid';
  }
}

export function createA2AMachineAuthRouter(deps: A2AMachineAuthDependencies) {
  const router = express.Router();

  router.get('/.well-known/oauth-authorization-server', (_req: Request, res: Response) => {
    noStore(res);
    if (deps.isEnabled?.() !== true || !resolveConfig(deps)) return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine authentication is disabled or not configured.');
    try {
      return res.json(buildA2AOAuthMetadata(deps.getPublicBaseUrl().trim()));
    } catch {
      return res.status(503).json({ ok: false, code: 'A2A_PUBLIC_URL_NOT_CONFIGURED' });
    }
  });

  router.post('/api/a2a/oauth/register', async (req: Request, res: Response) => {
    noStore(res);
    if (deps.isEnabled?.() !== true) return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine authentication is disabled.');
    const config = resolveConfig(deps);
    if (!config) return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine registration is not configured.');
    if (!req.is('application/json')) return oauthError(res, 400, 'invalid_client_metadata', 'Content-Type must be application/json.');
    const body: unknown = req.body ?? {};
    if (!isRecord(body)) return oauthError(res, 400, 'invalid_client_metadata', 'Client metadata must be a JSON object.');
    const name = body.client_name === undefined ? 'A2A agent' : body.client_name;
    if (typeof name !== 'string' || !/^[\x20-\x7E]{1,100}$/.test(name)) return oauthError(res, 400, 'invalid_client_metadata', 'client_name must be 1-100 printable ASCII characters.');
    if (body.grant_types !== undefined && !(Array.isArray(body.grant_types) && body.grant_types.length === 1 && body.grant_types[0] === 'client_credentials')) {
      return oauthError(res, 400, 'invalid_client_metadata', 'Only the client_credentials grant is supported.');
    }
    if (body.response_types !== undefined && !(Array.isArray(body.response_types) && body.response_types.length === 0)) {
      return oauthError(res, 400, 'invalid_client_metadata', 'No response types are supported.');
    }
    const method = body.token_endpoint_auth_method === undefined ? 'client_secret_basic' : body.token_endpoint_auth_method;
    if (method !== 'client_secret_basic' && method !== 'client_secret_post') return oauthError(res, 400, 'invalid_client_metadata', 'Unsupported token_endpoint_auth_method.');
    if (body.scope !== undefined && body.scope !== A2A_MACHINE_SCOPE) return oauthError(res, 400, 'invalid_client_metadata', `Only the ${A2A_MACHINE_SCOPE} scope is available.`);
    try {
      const clientId = `a2a-client-${crypto.randomUUID()}`;
      const clientSecret = `a2as_${crypto.randomBytes(32).toString('base64url')}`;
      const issuedAt = nowSeconds(deps);
      const expiresAt = issuedAt + A2A_CLIENT_SECRET_TTL_SECONDS;
      const admitted = await config.store.admit({ clientId, clientName: name, secretSha256: sha256Hex(clientSecret), createdAt: new Date(issuedAt * 1000).toISOString(), revokedAt: null, authMethod: method, expiresAt: new Date(expiresAt * 1000).toISOString() });
      if (!admitted) return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine client capacity reached.');
      return res.status(201).json({
        client_id: clientId,
        client_secret: clientSecret,
        client_id_issued_at: issuedAt,
        client_secret_expires_at: expiresAt,
        client_name: name,
        grant_types: ['client_credentials'],
        response_types: [],
        token_endpoint_auth_method: method,
        scope: A2A_MACHINE_SCOPE,
      });
    } catch {
      return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine client storage is unavailable.');
    }
  });

  router.post('/api/a2a/oauth/token', express.urlencoded({ extended: false, limit: '4kb', parameterLimit: 10 }), async (req: Request, res: Response) => {
    noStore(res);
    if (deps.isEnabled?.() !== true) return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine authentication is disabled.');
    const config = resolveConfig(deps);
    if (!config) return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine token issuance is not configured.');
    if (!req.is('application/x-www-form-urlencoded')) return oauthError(res, 400, 'invalid_request', 'Content-Type must be application/x-www-form-urlencoded.');
    const form: Record<string, unknown> = isRecord(req.body) ? req.body : {};
    const basic = parseBasicCredentials(req.get('authorization'));
    const usesBody = form.client_id !== undefined || form.client_secret !== undefined;
    const challenge = () => { if (basic) res.setHeader('WWW-Authenticate', 'Basic realm="glorifier-a2a"'); };
    if (basic === 'invalid' || (basic && usesBody)) {
      challenge();
      return oauthError(res, 401, 'invalid_client', 'Use exactly one valid client authentication method.');
    }
    if (form.grant_type !== 'client_credentials') return oauthError(res, 400, 'unsupported_grant_type', 'Only grant_type=client_credentials is supported.');
    if (form.scope !== undefined && form.scope !== A2A_MACHINE_SCOPE) return oauthError(res, 400, 'invalid_scope', `Only the ${A2A_MACHINE_SCOPE} scope is available.`);
    const clientId = basic ? basic.clientId : form.client_id;
    const clientSecret = basic ? basic.clientSecret : form.client_secret;
    if (typeof clientId !== 'string' || typeof clientSecret !== 'string' || !CLIENT_ID_PATTERN.test(clientId) || !SECRET_PATTERN.test(clientSecret)) {
      challenge();
      return oauthError(res, 401, 'invalid_client', 'Client authentication failed.');
    }
    let client: A2AMachineClientRecord | null;
    try {
      client = await config.store.get(clientId);
    } catch {
      return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine client storage is unavailable.');
    }
    const now = nowSeconds(deps);
    const method = basic ? 'client_secret_basic' : 'client_secret_post';
    if (!client || !isActiveClient(client, now) || client.authMethod !== method || !client.expiresAt || Date.parse(client.expiresAt) < (now + A2A_MACHINE_TOKEN_TTL_SECONDS) * 1000 || !safeEqual(client.secretSha256, sha256Hex(clientSecret))) {
      challenge();
      return oauthError(res, 401, 'invalid_client', 'Client authentication failed.');
    }
    return res.json({
      access_token: issueA2AMachineAccessToken(config.key, config.origin, clientId, now),
      token_type: 'Bearer',
      expires_in: A2A_MACHINE_TOKEN_TTL_SECONDS,
      scope: A2A_MACHINE_SCOPE,
    });
  });

  router.post('/api/a2a/oauth/clients/:clientId/revoke', deps.requireOwner, async (req: Request, res: Response) => {
    noStore(res);
    const config = resolveConfig(deps);
    if (!config) return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine registration is not configured.');
    const clientId = String(req.params.clientId ?? '');
    if (!CLIENT_ID_PATTERN.test(clientId)) return res.status(400).json({ ok: false, code: 'INVALID_A2A_CLIENT_ID' });
    try {
      const revoked = await config.store.revoke(clientId, new Date(nowSeconds(deps) * 1000).toISOString());
      return revoked ? res.json({ ok: true, clientId, revoked: true }) : res.status(404).json({ ok: false, code: 'A2A_CLIENT_NOT_ACTIVE' });
    } catch {
      return oauthError(res, 503, 'temporarily_unavailable', 'A2A machine client storage is unavailable.');
    }
  });

  return router;
}
