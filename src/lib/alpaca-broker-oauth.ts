import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { initializeAssetRegistry, registerAssetAccount, recordAssetEvidence, recordAssetHolding } from './asset-registry';
import { registerConnection, recordConnectionEvent, initializeConnectionRegistry } from './connection-registry';

const ALPACA_AUTHORIZE_URL = 'https://app.alpaca.markets/oauth/authorize';
const ALPACA_TOKEN_URL = 'https://api.alpaca.markets/oauth/token';
const ALPACA_API_BASE = 'https://api.alpaca.markets';
const ALPACA_PAPER_API_BASE = 'https://paper-api.alpaca.markets';

type BrokerEnv = 'live' | 'paper';

function validateScope(userId: string, env: BrokerEnv) {
  if (!userId || userId.trim() !== userId || (env !== 'paper' && env !== 'live')) {
    throw new Error('An exact brokerage user and environment are required');
  }
}

/** Serialize only local mutations for this principal/environment; no provider calls inside a transaction. */
async function withBrokerScope<T>(userId: string, env: BrokerEnv, operation: (db: PoolClient) => Promise<T>): Promise<T> {
  validateScope(userId, env);
  const db = await getPostgresPool().connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify(['alpaca', userId, env])]);
    const value = await operation(db);
    await db.query('COMMIT');
    return value;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { db.release(); }
}


function required(name: string): string {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured');
  return value;
}

function frontendUrl(): string {
  return String(process.env.GLORIFIER_FRONTEND_URL || 'https://glorifier.vercel.app').replace(/\/$/, '');
}

function callbackUrl(): string {
  return String(
    process.env.ALPACA_OAUTH_REDIRECT_URI ||
    ((process.env.GLORIFIER_PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/$/, '') + '/auth/broker/callback')
  );
}

function encryptionKey(): Buffer {
  const raw = required('GLORIFIER_BROKER_TOKEN_ENCRYPTION_KEY');
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  const decoded = Buffer.from(raw, 'base64');
  if (decoded.length === 32) return decoded;
  throw new Error('GLORIFIER_BROKER_TOKEN_ENCRYPTION_KEY must be 32 bytes as 64 hex characters or base64');
}

function encrypt(value: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64')
  };
}

function decrypt(payload: { ciphertext: string; iv: string; tag: string }) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(payload.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

function hashState(state: string) {
  return crypto.createHash('sha256').update(state).digest('hex');
}

export async function initializeAlpacaBrokerOAuth() {
  const db = getPostgresPool();
  await applySchema(db, `
    CREATE TABLE IF NOT EXISTS broker_oauth_states (
      state_hash TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      user_id TEXT NOT NULL,
      env TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      claimed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE broker_oauth_states ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS idx_broker_oauth_states_expiry ON broker_oauth_states(expires_at);
    CREATE TABLE IF NOT EXISTS broker_oauth_failure_audit (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      user_id TEXT NOT NULL,
      env TEXT NOT NULL,
      stage TEXT NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS broker_token_vault (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      user_id TEXT NOT NULL,
      connection_id TEXT,
      account_ref TEXT,
      env TEXT NOT NULL,
      access_ciphertext TEXT NOT NULL,
      access_iv TEXT NOT NULL,
      access_tag TEXT NOT NULL,
      refresh_ciphertext TEXT,
      refresh_iv TEXT,
      refresh_tag TEXT,
      scope TEXT,
      expires_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(provider, user_id, env)
    );
    CREATE INDEX IF NOT EXISTS idx_broker_token_vault_user ON broker_token_vault(user_id);

    CREATE TABLE IF NOT EXISTS broker_account_snapshots (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      user_id TEXT NOT NULL,
      connection_id TEXT,
      account_ref TEXT,
      env TEXT NOT NULL,
      account JSONB NOT NULL DEFAULT '{}',
      positions JSONB NOT NULL DEFAULT '[]',
      activities JSONB NOT NULL DEFAULT '[]',
      portfolio_history JSONB NOT NULL DEFAULT '{}',
      verification_status TEXT NOT NULL DEFAULT 'not_verified',
      evidence_ids JSONB NOT NULL DEFAULT '[]',
      observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_broker_account_snapshots_user ON broker_account_snapshots(user_id, observed_at DESC);
  `);
}

export async function buildAlpacaAuthorizationUrl(userId: string, env: BrokerEnv) {
  validateScope(userId, env);
  const clientId = required('ALPACA_OAUTH_CLIENT_ID');
  const redirectUri = callbackUrl();
  const state = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await withBrokerScope(userId, env, async db => {
    await db.query("DELETE FROM broker_oauth_states WHERE provider='alpaca' AND user_id=$1 AND env=$2", [userId, env]);
    await db.query(
      'INSERT INTO broker_oauth_states(state_hash,provider,user_id,env,redirect_uri,expires_at) VALUES($1,$2,$3,$4,$5,$6)',
      [hashState(state), 'alpaca', userId, env, redirectUri, expiresAt]
    );
  });

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    env
  });
  return { authorizationUrl: ALPACA_AUTHORIZE_URL + '?' + params.toString(), redirectUri, env };
}

async function exchangeCode(code: string, redirectUri: string) {
  const response = await fetch(ALPACA_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: required('ALPACA_OAUTH_CLIENT_ID'),
      client_secret: required('ALPACA_OAUTH_CLIENT_SECRET'),
      redirect_uri: redirectUri
    }),
    signal: AbortSignal.timeout(15_000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error('Alpaca OAuth token exchange failed: HTTP ' + response.status);
  return body as { access_token: string; refresh_token?: string; expires_in?: number; scope?: string };
}

async function alpacaGet(token: string, env: BrokerEnv, path: string, query?: Record<string, string>) {
  const url = new URL((env === 'paper' ? ALPACA_PAPER_API_BASE : ALPACA_API_BASE) + path);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, value);
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error('Alpaca read request failed: HTTP ' + response.status);
  return body;
}

async function saveToken(userId: string, env: BrokerEnv, token: { access_token: string; refresh_token?: string; expires_in?: number; scope?: string }, connectionId: string, db: PoolClient) {
  const access = encrypt(token.access_token);
  const refresh = token.refresh_token ? encrypt(token.refresh_token) : null;
  const expiresAt = token.expires_in ? new Date(Date.now() + Number(token.expires_in) * 1000) : null;
  const id = 'broker-token-' + crypto.randomUUID();
  const result = await db.query(
    `INSERT INTO broker_token_vault
      (id,provider,user_id,connection_id,env,access_ciphertext,access_iv,access_tag,refresh_ciphertext,refresh_iv,refresh_tag,scope,expires_at)
     VALUES($1,'alpaca',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT(provider,user_id,env) DO UPDATE SET
       id=EXCLUDED.id, connection_id=EXCLUDED.connection_id, account_ref=NULL,
       access_ciphertext=EXCLUDED.access_ciphertext, access_iv=EXCLUDED.access_iv, access_tag=EXCLUDED.access_tag,
       refresh_ciphertext=EXCLUDED.refresh_ciphertext, refresh_iv=EXCLUDED.refresh_iv, refresh_tag=EXCLUDED.refresh_tag,
       scope=EXCLUDED.scope, expires_at=EXCLUDED.expires_at, revoked_at=NULL, updated_at=NOW()
     RETURNING id`,
    [id,userId,connectionId || null,env,access.ciphertext,access.iv,access.tag,refresh?.ciphertext || null,refresh?.iv || null,refresh?.tag || null,reportedProviderScopes(token.scope)?.join(' ') ?? null,expiresAt]
  );
  return result.rows[0].id as string;
}

async function getToken(userId: string, env: BrokerEnv) {
  const r = await getPostgresPool().query(
    'SELECT id,connection_id,account_ref,access_ciphertext,access_iv,access_tag,expires_at FROM broker_token_vault WHERE provider=$1 AND user_id=$2 AND env=$3 AND revoked_at IS NULL',
    ['alpaca',userId,env]
  );
  if (!r.rows[0]) return null;
  const row = r.rows[0];
  return {
    id: row.id as string,
    connectionId: row.connection_id as string | null,
    accountRef: row.account_ref as string | null,
    token: decrypt({ ciphertext: row.access_ciphertext, iv: row.access_iv, tag: row.access_tag }),
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null
  };
}

export async function handleAlpacaCallback(code: string, state: string) {
  await initializeAlpacaBrokerOAuth();
  await initializeConnectionRegistry();
  await initializeAssetRegistry();
  // An atomic claim is committed before the external exchange. A duplicate callback cannot exchange twice.
  const stateHash = hashState(state);
  const claimed = await getPostgresPool().query(
    "UPDATE broker_oauth_states SET claimed_at=NOW() WHERE state_hash=$1 AND provider='alpaca' AND env IN ('paper','live') AND expires_at>NOW() AND claimed_at IS NULL RETURNING user_id,env,redirect_uri",
    [stateHash],
  );
  const row = claimed.rows[0] as {user_id:string; env:BrokerEnv; redirect_uri:string} | undefined;
  if (!row) throw new Error('OAuth state is invalid or expired');
  validateScope(row.user_id, row.env);
  let failureStage = 'token_exchange';
  try {
    const token = await exchangeCode(code, row.redirect_uri);
    if (!token.access_token) throw new Error('Alpaca did not return an access token');
    failureStage = 'state_recheck';
    const currentState = await getPostgresPool().query(
      "SELECT state_hash FROM broker_oauth_states WHERE state_hash=$1 AND provider='alpaca' AND claimed_at IS NOT NULL AND expires_at>NOW()", [stateHash],
    );
    if (!currentState.rows[0]) throw new Error('OAuth state was revoked, expired or superseded');
    failureStage = 'verification_read';
    const snapshot = await readVerificationSnapshot(row.env, token.access_token);
    const accountRef = String(snapshot.account?.id || '').trim();
    if (!accountRef) throw new Error('Alpaca account response did not contain an account id');
    failureStage = 'local_commit';
    return await withBrokerScope(row.user_id, row.env, async db => {
      const consumed = await db.query(
        "DELETE FROM broker_oauth_states WHERE state_hash=$1 AND provider='alpaca' AND user_id=$2 AND env=$3 AND claimed_at IS NOT NULL AND expires_at>NOW() RETURNING state_hash",
        [stateHash, row.user_id, row.env],
      );
      if (consumed.rowCount !== 1) throw new Error('OAuth state was revoked, expired or superseded');
      const earlier = await db.query(
        "SELECT connection_id FROM broker_token_vault WHERE provider='alpaca' AND user_id=$1 AND env=$2", [row.user_id,row.env],
      );
      const connection = await registerConnection({
        id: earlier.rows[0]?.connection_id || undefined,
        provider: 'alpaca',
        displayName: row.env === 'live' ? 'Alpaca Brokerage (Live, read-only)' : 'Alpaca Brokerage (Paper, read-only)',
        authType: 'oauth2',
        status: 'authorized',
        scopes: ['read-only'],
        risk: 'high',
        accountRef,
        lastVerifiedAt: new Date().toISOString(),
        requiresHumanApproval: true,
        metadata: { environment: row.env, tradingEnabled: false, fundMovementEnabled: false, tokenVault: 'encrypted', providerGrantedScopes: reportedProviderScopes(token.scope) }
      }, db);
      const vaultId = await saveToken(row.user_id, row.env, token, connection.id, db);
      await db.query('UPDATE broker_token_vault SET account_ref=$2,updated_at=NOW() WHERE id=$1', [vaultId,accountRef]);
      await persistVerificationSnapshot(row.user_id, row.env, connection.id, accountRef, snapshot, db);
      await recordConnectionEvent(connection.id,'verified','oauth-callback',{accountRef,environment:row.env,readOnly:true},db);
      return { userId: row.user_id, env: row.env, connectionId: connection.id };
    });
  } catch (error) {
    // A failed callback cannot retry an exchanged/claimed state or publish stale authorization.
    try { await withBrokerScope(row.user_id, row.env, async db => {
      await db.query("DELETE FROM broker_oauth_states WHERE state_hash=$1 AND provider='alpaca' AND user_id=$2 AND env=$3", [stateHash,row.user_id,row.env]);
      // Bound to the already-claimed durable state, not to untrusted callback parameters.
      // Record a fixed stage only: no code, state, token, exchange body or exception text.
      await db.query(
        "INSERT INTO broker_oauth_failure_audit(id,provider,user_id,env,stage) VALUES($1,'alpaca',$2,$3,$4)",
        ['broker-failure-' + crypto.randomUUID(),row.user_id,row.env,failureStage]
      );
    }); } catch {
      // Claimed state remains unusable if database failure prevents cleanup/audit.
      throw new Error('Broker authorization failed; failure audit could not be persisted');
    }
    throw error;
  }
}

function reportedProviderScopes(scope: unknown): string[] | null {
  if (typeof scope !== 'string' || !scope || scope.length > 2048) return null;
  const tokens = scope.split(' ');
  // Preserve bounded, syntactically valid provider-reported scopes separately from allowed actions.
  // Missing/malformed reports remain unknown rather than being described as a read-only grant.
  if (tokens.some(token => !/^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/.test(token))) return null;
  return [...new Set(tokens)];
}

async function retireBrokerAccounts(db: PoolClient, connectionId: string, exceptId?: string) {
  const predicate = exceptId ? "connection_id=$1 AND provider='alpaca' AND id<>$2" : "connection_id=$1 AND provider='alpaca'";
  const values = exceptId ? [connectionId,exceptId] : [connectionId];
  await db.query(
    "UPDATE asset_holdings SET verification_status='not_verified',updated_at=NOW() WHERE asset_account_id IN (SELECT id FROM asset_account_registry WHERE " + predicate + ")", values
  );
  await db.query("UPDATE asset_account_registry SET status='revoked',updated_at=NOW() WHERE " + predicate, values);
}

async function readVerificationSnapshot(env: BrokerEnv, token: string) {
  const [account, positions, activities, portfolioHistory] = await Promise.all([
    alpacaGet(token, env, '/v2/account'),
    alpacaGet(token, env, '/v2/positions'),
    alpacaGet(token, env, '/v2/account/activities', { activity_types: 'TRANS', page_size: '100', direction: 'desc' }),
    alpacaGet(token, env, '/v2/account/portfolio/history', { period: '1M', timeframe: '1D' })
  ]);
  return { account, positions, activities, portfolioHistory };
}

async function persistVerificationSnapshot(userId: string, env: BrokerEnv, connectionId: string, accountRef: string, snapshot: Awaited<ReturnType<typeof readVerificationSnapshot>>, db: PoolClient) {
  const {account, positions, activities, portfolioHistory} = snapshot;
  const scopedId = 'asset-account-alpaca-' + crypto.createHash('sha256').update(JSON.stringify([userId, env, accountRef])).digest('hex');
  // Retire only obsolete rows tied to the same exact connection; never assign an ambiguous legacy row to another scope.
  await retireBrokerAccounts(db, connectionId, scopedId);
  const evidenceIds: string[] = [];
  const baseDetails = { provider: 'alpaca', accountRef, environment: env, readOnly: true, observedAt: new Date().toISOString() };
  const evidence = await recordAssetEvidence({
    evidenceType: 'broker_account_snapshot',
    source: 'alpaca-oauth',
    sourceRef: accountRef,
    details: { ...baseDetails, account: { id: account.id, status: account.status, cash: account.cash, portfolio_value: account.portfolio_value } }
  }, db);
  evidenceIds.push(String(evidence.id));

  const assetAccount = await registerAssetAccount({
    id: scopedId,
    provider: 'alpaca',
    displayName: 'Alpaca Brokerage — ' + (env === 'live' ? 'Live' : 'Paper'),
    assetClass: 'stock',
    status: 'authorized',
    accountRef,
    connectionId,
    custody: 'custodial',
    capabilities: ['account-read','cash-read','positions-read','activity-read','transfers-read','portfolio-history-read'],
    scopes: ['read:account','read:cash','read:positions','read:activities','read:transfers','read:portfolio'],
    priority: 100,
    risk: 'high',
    requiresHumanApproval: true,
    lastVerifiedAt: new Date().toISOString(),
    metadata: { environment: env, tradingEnabled: false, fundMovementEnabled: false, source: 'alpaca-oauth' }
  }, db);

  for (const position of Array.isArray(positions) ? positions : []) {
    await recordAssetHolding({
      assetAccountId: assetAccount.id,
      symbol: String(position.symbol || ''),
      instrumentType: 'stock',
      name: position.symbol ? String(position.symbol) : undefined,
      quantity: position.qty != null ? Number(position.qty) : null,
      currency: 'USD',
      costBasis: position.cost_basis != null ? Number(position.cost_basis) : null,
      marketPrice: position.current_price != null ? Number(position.current_price) : null,
      marketValue: position.market_value != null ? Number(position.market_value) : null,
      valuationTime: new Date().toISOString(),
      source: 'alpaca-oauth',
      evidenceRef: String(evidence.id),
      verificationStatus: 'verified',
      metadata: { accountRef, environment: env }
    }, db);
  }

  await db.query(
    `INSERT INTO broker_account_snapshots
      (id,provider,user_id,connection_id,account_ref,env,account,positions,activities,portfolio_history,verification_status,evidence_ids)
     VALUES($1,'alpaca',$2,$3,$4,$5,$6,$7,$8,$9,'verified',$10)`,
    ['broker-snapshot-' + crypto.randomUUID(),userId,connectionId,accountRef,env,JSON.stringify(account),JSON.stringify(positions),JSON.stringify(activities),JSON.stringify(portfolioHistory),JSON.stringify(evidenceIds)]
  );

  return { account, positions, activities, portfolioHistory, evidenceIds };
}

export async function verifyAlpacaBrokerAccount(userId: string, env: BrokerEnv) {
  validateScope(userId, env);
  await initializeConnectionRegistry();
  await initializeAssetRegistry();
  const token = await getToken(userId, env);
  if (!token) throw new Error('No authorized Alpaca connection for this user and environment');
  if (token.expiresAt && new Date(token.expiresAt).getTime() < Date.now()) {
    throw new Error('Alpaca OAuth access token is expired; reconnect authorization');
  }
  const snapshot = await readVerificationSnapshot(env, token.token);
  if (!token.connectionId || !token.accountRef || String(snapshot.account?.id || '').trim() !== token.accountRef) {
    throw new Error('Broker account identity changed; reconnect authorization');
  }
  return withBrokerScope(userId, env, async db => {
    const current = await db.query("SELECT id FROM broker_token_vault WHERE id=$1 AND provider='alpaca' AND user_id=$2 AND env=$3 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>NOW())", [token.id,userId,env]);
    if (!current.rows[0]) throw new Error('Broker authorization was revoked or superseded');
    return persistVerificationSnapshot(userId,env,token.connectionId!,token.accountRef!,snapshot,db);
  });
}

export async function getAlpacaBrokerStatus(userId: string) {
  const r = await getPostgresPool().query(
    `SELECT id,provider,user_id,connection_id,account_ref,env,scope AS provider_scope,expires_at,revoked_at,created_at,updated_at
       FROM broker_token_vault WHERE provider='alpaca' AND user_id=$1 ORDER BY updated_at DESC`,
    [userId]
  );
  return r.rows.map((row: any) => ({
    id: row.id, provider: row.provider, connectionId: row.connection_id, accountRef: row.account_ref,
    environment: row.env, scope: reportedProviderScopes(row.provider_scope)?.join(' ') ?? null, expiresAt: row.expires_at, revoked: Boolean(row.revoked_at),
    readOnly: true, tradingEnabled: false, fundMovementEnabled: false
  }));
}

export async function revokeAlpacaBrokerConnection(userId: string, env: BrokerEnv) {
  validateScope(userId, env);
  await initializeAlpacaBrokerOAuth();
  await initializeConnectionRegistry();
  await initializeAssetRegistry();
  return withBrokerScope(userId, env, async db => {
    await db.query("DELETE FROM broker_oauth_states WHERE provider='alpaca' AND user_id=$1 AND env=$2", [userId,env]);
    const token = await db.query(
      "UPDATE broker_token_vault SET revoked_at=COALESCE(revoked_at,NOW()),updated_at=NOW() WHERE provider='alpaca' AND user_id=$1 AND env=$2 RETURNING connection_id",
      [userId,env]
    );
    const connectionId = token.rows[0]?.connection_id;
    if (connectionId) {
      await retireBrokerAccounts(db, connectionId);
      await db.query("UPDATE connection_registry SET status='revoked',updated_at=NOW() WHERE id=$1", [connectionId]);
      await recordConnectionEvent(connectionId,'revoked','account-holder',{environment:env,localOnly:true},db);
    }
    return { revoked: true, provider: 'alpaca', environment: env, scope: 'local-only', upstreamRevocationVerified: false };
  });
}

export function brokerCallbackSuccessUrl(params: { env: string; connectionId: string }) {
  const url = new URL(frontendUrl());
  url.searchParams.set('broker', 'alpaca');
  url.searchParams.set('status', 'connected');
  url.searchParams.set('environment', params.env);
  url.searchParams.set('connection', params.connectionId);
  return url.toString();
}
