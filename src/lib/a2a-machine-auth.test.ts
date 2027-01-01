import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Pool } from 'pg';
import {
  A2A_MACHINE_TOKEN_TTL_SECONDS,
  A2A_MAX_MACHINE_CLIENTS,
  type A2AMachineClientRecord,
  createA2AMachineAuthRouter,
  createA2AMachineIdentityResolver,
  createMemoryA2AMachineClientStore,
  createPostgresA2AMachineClientStore,
  deriveA2AMachineTokenKey,
  issueA2AMachineAccessToken,
  verifyA2AMachineAccessToken,
  type A2AMachineAuthDependencies,
} from './a2a-machine-auth';

const ORIGIN = 'https://glorifier.example';
const SECRET = 's'.repeat(48);
const CLIENT = 'a2a-client-123e4567-e89b-42d3-a456-426614174000';

function setup(overrides: Partial<A2AMachineAuthDependencies> = {}) {
  let now = Date.UTC(2026, 10, 27, 0, 0, 0);
  const store = createMemoryA2AMachineClientStore();
  const deps: A2AMachineAuthDependencies = {
    isEnabled: () => true,
    getStore: () => store,
    getSigningSecret: () => SECRET,
    getPublicBaseUrl: () => ORIGIN,
    requireOwner: (req, res, next) => (req.get('x-test-owner') === 'yes' ? next() : res.status(403).json({ ok: false })),
    nowMs: () => now,
    ...overrides,
  };
  return { deps, store, advance: (ms: number) => { now += ms; } };
}

async function withServer(deps: A2AMachineAuthDependencies, run: (origin: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use(createA2AMachineAuthRouter(deps));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const register = (base: string, body: unknown = { client_name: 'Partner agent' }) =>
  fetch(`${base}/api/a2a/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const tokenRequest = (base: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/a2a/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(form).toString() });
const basic = (id: string, secret: string) => 'Basic ' + Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64');

test('an agent self-registers, obtains a token and is resolved to a requester identity with no human step', async () => {
  const { deps, advance } = setup();
  const resolve = createA2AMachineIdentityResolver(deps);
  await withServer(deps, async (base) => {
    const metadata = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(metadata.issuer, ORIGIN);
    assert.equal(metadata.registration_endpoint, `${ORIGIN}/api/a2a/oauth/register`);
    assert.deepEqual(metadata.grant_types_supported, ['client_credentials']);

    for (const method of ['client_secret_basic', 'client_secret_post']) {
      const registered = await register(base, { token_endpoint_auth_method: method });
      assert.equal(registered.status, 201);
      assert.equal(registered.headers.get('cache-control'), 'no-store');
      const client = await registered.json();
      assert.match(client.client_id, /^a2a-client-/);
      assert.match(client.client_secret, /^a2as_/);
      assert.ok(client.client_secret_expires_at > client.client_id_issued_at);
      assert.equal(client.scope, 'a2a:tasks');
      const viaBasic = () => tokenRequest(base, { grant_type: 'client_credentials' }, { Authorization: basic(client.client_id, client.client_secret) });
      const viaPost = () => tokenRequest(base, { grant_type: 'client_credentials', scope: 'a2a:tasks', client_id: client.client_id, client_secret: client.client_secret });
      const correct = method === 'client_secret_basic' ? viaBasic : viaPost;
      const incorrect = method === 'client_secret_basic' ? viaPost : viaBasic;
      assert.equal((await incorrect()).status, 401);
      const response = await correct();
      assert.equal(response.status, 200);
      const token = await response.json();
      assert.equal(token.token_type, 'Bearer');
      assert.equal(token.expires_in, A2A_MACHINE_TOKEN_TTL_SECONDS);
      assert.equal(await resolve(`Bearer ${token.access_token}`), `a2a-client:${client.client_id}`);
      assert.equal(await resolve(`bearer ${token.access_token}`), `a2a-client:${client.client_id}`);
      advance(A2A_MACHINE_TOKEN_TTL_SECONDS * 1000);
      assert.equal(await resolve(`Bearer ${token.access_token}`), null);
    }
  });
});

test('registration rejects unsupported metadata and fails closed when unconfigured', async () => {
  const { deps } = setup();
  await withServer(deps, async (base) => {
    for (const body of [
      { grant_types: ['authorization_code'] },
      { grant_types: ['client_credentials', 'refresh_token'] },
      { response_types: ['code'] },
      { token_endpoint_auth_method: 'none' },
      { scope: 'admin' },
      { client_name: '' },
      { client_name: 'x'.repeat(101) },
      { client_name: 'bad\nname' },
      [],
    ]) {
      const response = await register(base, body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal((await response.json()).error, 'invalid_client_metadata');
    }
  });
  for (const override of [{ getStore: () => null }, { getSigningSecret: () => 'short' }, { getPublicBaseUrl: () => 'http://glorifier.example' }]) {
    const { deps: unconfigured } = setup(override);
    await withServer(unconfigured, async (base) => {
      assert.equal((await register(base)).status, 503);
      assert.equal((await tokenRequest(base, { grant_type: 'client_credentials' })).status, 503);
    });
  }
});

test('token endpoint enforces grant, scope and exactly one valid client authentication', async () => {
  const { deps } = setup();
  await withServer(deps, async (base) => {
    const client = await (await register(base)).json();
    const auth = { Authorization: basic(client.client_id, client.client_secret) };
    const cases: Array<[Record<string, string>, Record<string, string>, number, string]> = [
      [{ grant_type: 'password' }, auth, 400, 'unsupported_grant_type'],
      [{ grant_type: 'client_credentials', scope: 'admin' }, auth, 400, 'invalid_scope'],
      [{ grant_type: 'client_credentials' }, { Authorization: basic(client.client_id, 'a2as_' + 'x'.repeat(43)) }, 401, 'invalid_client'],
      [{ grant_type: 'client_credentials', client_id: client.client_id }, auth, 401, 'invalid_client'],
      [{ grant_type: 'client_credentials' }, { Authorization: 'Basic !!!' }, 401, 'invalid_client'],
      [{ grant_type: 'client_credentials' }, {}, 401, 'invalid_client'],
      [{ grant_type: 'client_credentials', client_id: CLIENT, client_secret: client.client_secret }, {}, 401, 'invalid_client'],
    ];
    for (const [form, headers, status, error] of cases) {
      const response = await tokenRequest(base, form, headers);
      assert.equal(response.status, status, JSON.stringify(form));
      assert.equal((await response.json()).error, error);
    }
    const lowercase = await tokenRequest(base, { grant_type: 'client_credentials' }, { Authorization: auth.Authorization.replace('Basic', 'basic') });
    assert.equal(lowercase.status, 200, 'Basic scheme is case-insensitive');
    const json = await fetch(`${base}/api/a2a/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify({ grant_type: 'client_credentials' }) });
    assert.equal(json.status, 400);
  });
});

test('owner revocation disables new tokens and already issued tokens', async () => {
  const { deps } = setup();
  const resolve = createA2AMachineIdentityResolver(deps);
  await withServer(deps, async (base) => {
    const client = await (await register(base)).json();
    const auth = { Authorization: basic(client.client_id, client.client_secret) };
    const token = (await (await tokenRequest(base, { grant_type: 'client_credentials' }, auth)).json()).access_token;
    const revokeUrl = `${base}/api/a2a/oauth/clients/${client.client_id}/revoke`;
    assert.equal((await fetch(revokeUrl, { method: 'POST' })).status, 403, 'revocation is owner-only');
    assert.equal((await fetch(revokeUrl, { method: 'POST', headers: { 'x-test-owner': 'yes' } })).status, 200);
    assert.equal((await fetch(revokeUrl, { method: 'POST', headers: { 'x-test-owner': 'yes' } })).status, 404);
    assert.equal(await resolve(`Bearer ${token}`), null);
    assert.equal((await tokenRequest(base, { grant_type: 'client_credentials' }, auth)).status, 401);
  });
});

test('token verification rejects tampering, wrong key, wrong audience and malformed tokens', () => {
  const key = deriveA2AMachineTokenKey(SECRET)!;
  const now = 1_800_000_000;
  const token = issueA2AMachineAccessToken(key, ORIGIN, CLIENT, now);
  assert.equal(verifyA2AMachineAccessToken(key, ORIGIN, token, now), CLIENT);
  const [h, p, s] = token.split('.');
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...payload, client_id: 'a2a-client-00000000-0000-4000-8000-000000000000' })).toString('base64url');
  const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'at+jwt' })).toString('base64url');
  for (const candidate of [`${h}.${forged}.${s}`, `${none}.${p}.`, `${none}.${p}.${s}`, `${h}.${p}`, `${h}.${p}.${s}x`, '', 'a.b.c']) {
    assert.equal(verifyA2AMachineAccessToken(key, ORIGIN, candidate, now), null, candidate);
  }
  assert.equal(verifyA2AMachineAccessToken(deriveA2AMachineTokenKey('t'.repeat(48))!, ORIGIN, token, now), null);
  assert.equal(verifyA2AMachineAccessToken(key, 'https://other.example', token, now), null);
  assert.equal(verifyA2AMachineAccessToken(key, ORIGIN, token, now - 120), null, 'tokens from the future are rejected');
  assert.equal(deriveA2AMachineTokenKey('short'), null);
});

test('identity resolver ignores non-machine credentials and unknown clients', async () => {
  const { deps } = setup();
  const resolve = createA2AMachineIdentityResolver(deps);
  const key = deriveA2AMachineTokenKey(SECRET)!;
  const unknown = issueA2AMachineAccessToken(key, ORIGIN, CLIENT, Math.floor(Date.UTC(2026, 10, 27) / 1000));
  for (const header of [undefined, '', 'Basic abc', 'Bearer ', `Bearer ${unknown}`, 'Bearer firebase-id-token']) {
    assert.equal(await resolve(header), null, String(header));
  }
});

test('concurrent registrations cannot exceed the global hourly quota', async () => {
  const { deps } = setup();
  await withServer(deps, async (base) => {
    const responses = await Promise.all(Array.from({ length: 101 }, () => register(base)));
    assert.equal(responses.filter((r) => r.status === 201).length, 100);
    assert.equal(responses.filter((r) => r.status === 503).length, 1);
    await Promise.all(responses.map((r) => r.text()));
  });
});

test('expired client secrets cannot obtain tokens', async () => {
  const { deps, advance } = setup();
  await withServer(deps, async (base) => {
    const client = await (await register(base)).json();
    const headers = { Authorization: basic(client.client_id, client.client_secret) };
    advance(30 * 24 * 60 * 60 * 1000);
    assert.equal((await tokenRequest(base, { grant_type: 'client_credentials' }, headers)).status, 401);
  });
});

test('machine authentication is disabled by default, including discovery', async () => {
  const { deps } = setup({ isEnabled: undefined });
  await withServer(deps, async (base) => {
    assert.equal((await fetch(`${base}/.well-known/oauth-authorization-server`)).status, 503);
    assert.equal((await register(base)).status, 503);
    assert.equal((await tokenRequest(base, { grant_type: 'client_credentials' })).status, 503);
  });
});

test('expired and revoked credentials release active capacity without removing retained records', async () => {
  const store = createMemoryA2AMachineClientStore();
  const start = Date.UTC(2026, 10, 20), hour = 3600_000;
  const finalTime = start + Math.ceil(A2A_MAX_MACHINE_CLIENTS / 100) * hour;
  const make = (n: number | string, at: number, expires = finalTime + 30 * 24 * hour): A2AMachineClientRecord => ({
    clientId: `client-${n}`, clientName: 'Test', secretSha256: '0'.repeat(64),
    createdAt: new Date(at).toISOString(), revokedAt: null, authMethod: 'client_secret_basic',
    expiresAt: new Date(expires).toISOString(),
  });
  for (let n = 0; n < A2A_MAX_MACHINE_CLIENTS; n++) {
    assert.equal(await store.admit(make(n, start + Math.floor(n / 100) * hour, n === 0 ? finalTime : undefined)), true);
  }
  assert.equal(await store.admit(make('replacement', finalTime)), true, 'expired record releases an active slot');
  assert.ok(await store.get('client-0'), 'recently expired record remains retained');
  assert.equal(await store.admit(make('over-capacity', finalTime)), false);
  assert.equal(await store.revoke('client-1', new Date(finalTime).toISOString()), true);
  assert.equal(await store.admit(make('revoked-replacement', finalTime)), true);
  assert.ok((await store.get('client-1'))?.revokedAt);
});

test('retention follows the stored revocation, expiry or legacy creation time exactly', async () => {
  const store = createMemoryA2AMachineClientStore();
  const start = Date.UTC(2026, 10, 27), day = 86_400_000;
  const at = (offset: number) => new Date(start + offset).toISOString();
  const make = (clientId: string, offset = 0): A2AMachineClientRecord => ({
    clientId, clientName: 'Test', secretSha256: '0'.repeat(64),
    createdAt: at(offset), revokedAt: null, authMethod: 'client_secret_basic', expiresAt: at(30 * day),
  });
  const original = make('revoked');
  await store.admit(original);
  await store.admit({ ...make('legacy'), authMethod: null, expiresAt: null });
  await store.admit({ ...make('expired'), expiresAt: at(1) });
  assert.equal(await store.revoke('revoked', at(2)), true);
  original.revokedAt = at(0);
  const copy = (await store.get('revoked'))!;
  assert.deepEqual({ ...copy }, { ...make('revoked'), revokedAt: at(2) });
  copy.revokedAt = null;
  assert.equal(await store.revoke('revoked', at(3)), false);
  await store.admit(make('at-limit', day));
  assert.equal(await store.get('legacy'), null);
  assert.ok(await store.get('expired'));
  await store.admit(make('after-expiry', day + 1));
  assert.equal(await store.get('expired'), null);
  assert.equal((await store.get('revoked'))?.revokedAt, at(2));
  await store.admit(make('after-revocation', day + 2));
  assert.equal(await store.get('revoked'), null);
});

test('revocation does not refund the hourly registration budget', async () => {
  const store = createMemoryA2AMachineClientStore();
  const now = new Date(Date.UTC(2026, 10, 27)).toISOString();
  const expiresAt = new Date(Date.parse(now) + 30 * 86400_000).toISOString();
  const make = (n: number): A2AMachineClientRecord => ({
    clientId: `quota-client-${n}`, clientName: 'Test', secretSha256: '0'.repeat(64),
    createdAt: now, revokedAt: null, authMethod: 'client_secret_post', expiresAt,
  });
  for (let n = 0; n < 100; n++) assert.equal(await store.admit(make(n)), true);
  assert.equal(await store.revoke('quota-client-0', now), true);
  assert.equal(await store.admit(make(100)), false);
});

test('postgres schema initialization uses a transaction-scoped advisory lock, rolls back on failure, and retries', async () => {
  const events: string[] = [];
  let failAlter = true;
  let failRollback = false;
  let connectCount = 0;

  const fakePool = {
    async connect() {
      connectCount += 1;
      const id = connectCount;
      return {
        async query(sql: string) {
          events.push(`c${id}:${sql.split(' ').slice(0, 4).join(' ')}`);
          if (sql.includes('ALTER TABLE') && failAlter) throw new Error('alter failed');
          if (sql === 'ROLLBACK' && failRollback) throw new Error('rollback failed');
          return { rows: [], rowCount: 0 };
        },
        release(discard?: boolean) {
          events.push(`c${id}:release:${Boolean(discard)}`);
        },
      };
    },
    async query(sql: string) {
      events.push(`pool:${sql.split(' ').slice(0, 3).join(' ')}`);
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;

  const store = createPostgresA2AMachineClientStore(() => fakePool);

  await assert.rejects(() => store.get(CLIENT), /alter failed/);
  assert.deepEqual(events, [
    'c1:BEGIN ISOLATION LEVEL READ',
    'c1:SELECT pg_advisory_xact_lock(hashtext($1)::bigint)',
    'c1:CREATE TABLE IF NOT',
    'c1:ALTER TABLE glorifier_a2a_machine_clients ADD',
    'c1:ROLLBACK',
    'c1:release:false',
  ]);

  events.length = 0;
  failRollback = true;
  await assert.rejects(() => store.get(CLIENT), /alter failed/);
  assert.ok(events.includes('c2:release:true'), 'broken rollback must discard the connection');

  events.length = 0;
  failAlter = false;
  failRollback = false;
  const [first, second] = await Promise.all([store.get(CLIENT), store.get(CLIENT)]);
  assert.equal(first, null);
  assert.equal(second, null);
  assert.equal(connectCount, 3, 'concurrent callers on one store share a single schema init transaction');
  assert.ok(events.includes('c3:COMMIT'));
  assert.ok(events.includes('c3:release:false'));
  assert.equal(events.filter((e) => e.startsWith('pool:SELECT')).length, 2);
});

test('postgres store retries a failed pool and subsequently uses only the initialized pool', async () => {
  let factoryCalls = 0;
  const calls: string[] = [];
  const makePool = (number: number) => {
    let initialized = false;
    return {
      async connect() {
        calls.push(`connect:${number}`);
        return {
          async query(sql: string) {
            if (number === 1 && sql.startsWith('ALTER TABLE')) throw new Error('first pool initialization failed');
            if (sql === 'COMMIT') initialized = true;
            return { rows: [], rowCount: 0 };
          },
          release() {},
        };
      },
      async query(sql: string) {
        assert.equal(initialized, true, `pool ${number} lacks an initialized schema`);
        calls.push(`query:${number}:${sql.split(' ')[0]}`);
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;
  };
  const store = createPostgresA2AMachineClientStore(() => makePool(++factoryCalls));

  await assert.rejects(() => store.get(CLIENT), { message: 'first pool initialization failed' });
  const [first, second] = await Promise.all([store.get(CLIENT), store.get(CLIENT)]);
  assert.equal(first, null);
  assert.equal(second, null);
  assert.equal(await store.revoke(CLIENT, '2026-11-27T00:00:00.000Z'), false);
  assert.equal(factoryCalls, 2, 'only the failed initialization and its successful replacement request pools');
  assert.deepEqual(calls, ['connect:1', 'connect:2', 'query:2:SELECT', 'query:2:SELECT', 'query:2:UPDATE']);
});

test('postgres admit serializes with SHARE ROW EXCLUSIVE lock, rejects over-capacity without insert, and rolls back on failure', async () => {
  const queries: string[] = [];
  const releases: boolean[] = [];
  let countRow = { total: 0, active: 0, recent: 0 };
  let failInsert = false;

  const fakePool = {
    async connect() {
      return {
        async query(sql: string) {
          queries.push(sql);
          if (sql.startsWith('SELECT COUNT(*)')) return { rows: [countRow], rowCount: 1 };
          if (sql.startsWith('INSERT INTO') && failInsert) throw new Error('insert failed');
          return { rows: [], rowCount: 1 };
        },
        release(discard?: boolean) {
          releases.push(Boolean(discard));
        },
      };
    },
    async query() {
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;

  const record: A2AMachineClientRecord = {
    clientId: CLIENT,
    clientName: 'PG test',
    secretSha256: '0'.repeat(64),
    createdAt: new Date(Date.UTC(2026, 10, 27)).toISOString(),
    revokedAt: null,
    authMethod: 'client_secret_basic',
    expiresAt: new Date(Date.UTC(2026, 11, 27)).toISOString(),
  };

  const store = createPostgresA2AMachineClientStore(() => fakePool);
  assert.equal(await store.admit(record), true);
  assert.ok(queries.some((q) => q.includes('LOCK TABLE glorifier_a2a_machine_clients IN SHARE ROW EXCLUSIVE MODE')));
  assert.ok(queries.some((q) => q.startsWith('INSERT INTO')));
  assert.equal(queries.at(-1), 'COMMIT');

  queries.length = 0;
  countRow = { total: 0, active: A2A_MAX_MACHINE_CLIENTS, recent: 0 };
  assert.equal(await store.admit(record), false);
  assert.equal(queries.some((q) => q.startsWith('INSERT INTO')), false);
  assert.equal(queries.at(-1), 'COMMIT');

  queries.length = 0;
  countRow = { total: 0, active: 0, recent: 0 };
  failInsert = true;
  await assert.rejects(() => store.admit(record), /insert failed/);
  assert.equal(queries.at(-1), 'ROLLBACK');
  assert.equal(releases.at(-1), false);
});

// Model the two PostgreSQL transaction-scoped locks, not just the store's
// shared ready promise. The first transaction is paused while the second
// independently attempts the lock. This is a SQL-contract fake, not a real DB.
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function beforeDeadline(promise: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<void>((_, reject) => {
      timer = setTimeout(() => reject(new Error('concurrent transaction did not reach its barrier')), 2000);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function overlappingPostgresPool(mode: 'schema' | 'admit', failFirstRollback = false) {
  const entered = deferred();
  const attempted = deferred();
  const resume = deferred();
  const events: string[] = [];
  const committed = new Set<string>();
  const releases: Array<{ id: number; discard: boolean }> = [];
  let owner: number | undefined;
  let unlocked = deferred();
  let nextId = 0;
  let attempts = 0;
  let firstId: number | undefined;
  const unlock = (id: number) => {
    if (owner === id) {
      owner = undefined;
      unlocked.resolve();
      unlocked = deferred();
    }
  };
  const pool = {
    async connect() {
      const id = ++nextId;
      let transaction = false;
      let pending: string | undefined;
      return {
        async query(sql: string, params: unknown[] = []) {
          if (sql.startsWith('BEGIN')) {
            transaction = true;
          } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
            if (failFirstRollback && sql === 'ROLLBACK' && id === firstId) {
              events.push(`rollback-failed:${id}`);
              throw new Error('rollback failed');
            }
            if (sql === 'COMMIT' && pending !== undefined) committed.add(pending);
            pending = undefined;
            transaction = false;
            if (owner === id) events.push(`end:${id}:${sql}`);
            unlock(id);
          } else if ((mode === 'schema' && sql.startsWith('SELECT pg_advisory_xact_lock')) ||
                     (mode === 'admit' && sql.startsWith('LOCK TABLE'))) {
            assert.equal(transaction, true);
            if (mode === 'schema') {
              assert.equal(sql, 'SELECT pg_advisory_xact_lock(hashtext($1)::bigint)');
              assert.deepEqual(params, ['glorifier_a2a_machine_clients_schema_v1']);
            } else {
              assert.equal(sql, 'LOCK TABLE glorifier_a2a_machine_clients IN SHARE ROW EXCLUSIVE MODE');
            }
            attempts++;
            events.push(`attempt:${id}`);
            if (attempts === 2) attempted.resolve();
            while (owner !== undefined) await unlocked.promise;
            owner = id;
            firstId ??= id;
            events.push(`acquired:${id}`);
          } else if (mode === 'schema' && (sql.startsWith('CREATE TABLE') || sql.startsWith('ALTER TABLE'))) {
            assert.equal(owner, id, 'DDL must hold the advisory lock');
            if (sql.startsWith('CREATE TABLE')) {
              events.push(`ddl:${id}`);
              if (id === firstId) {
                entered.resolve();
                await resume.promise;
                if (failFirstRollback) throw new Error('schema initialization failed');
              }
            }
          } else if (mode === 'admit' && sql.startsWith('SELECT COUNT(*)')) {
            assert.equal(owner, id, 'quota read must hold the table lock');
            events.push(`count:${id}`);
            if (id === firstId) {
              entered.resolve();
              await resume.promise;
            }
            const active = A2A_MAX_MACHINE_CLIENTS - 1 + committed.size;
            return { rows: [{ total: active, active, recent: 0 }], rowCount: 1 };
          } else if (mode === 'admit' && sql.startsWith('INSERT INTO')) {
            assert.equal(owner, id, 'insert must hold the table lock');
            pending = String(params[0]);
          }
          return { rows: [], rowCount: 0 };
        },
        release(discard?: boolean) {
          releases.push({ id, discard: Boolean(discard) });
          if (discard) events.push(`discard:${id}`);
          // A broken transaction releases its server-side lock only when
          // its connection is destroyed; a normal release cannot do that.
          if (transaction && !discard) return;
          unlock(id);
        },
      };
    },
    async query() { return { rows: [], rowCount: 0 }; },
  } as unknown as Pool;
  return { pool, entered, attempted, resume, events, committed, releases };
}

test('independent postgres stores overlap schema initialization under the same advisory lock', { timeout: 5000 }, async () => {
  const fake = overlappingPostgresPool('schema');
  const first = createPostgresA2AMachineClientStore(() => fake.pool);
  const second = createPostgresA2AMachineClientStore(() => fake.pool);
  const both = Promise.all([first.get(CLIENT), second.get(CLIENT)]);
  // Attach rejection handling immediately, even if a barrier fails first.
  void both.catch(() => {});
  try {
    await beforeDeadline(fake.entered.promise);
    await beforeDeadline(fake.attempted.promise);
    assert.deepEqual([...fake.events].sort(), ['acquired:1', 'attempt:1', 'attempt:2', 'ddl:1']);
  } finally {
    fake.resume.resolve();
    await both;
  }
  assert.deepEqual(fake.events.slice(4), ['end:1:COMMIT', 'acquired:2', 'ddl:2', 'end:2:COMMIT']);
  assert.deepEqual(await both, [null, null]);
  assert.deepEqual(fake.releases, [{ id: 1, discard: false }, { id: 2, discard: false }]);
});

test('overlapping postgres admissions cannot both consume the last active client slot', { timeout: 5000 }, async () => {
  const fake = overlappingPostgresPool('admit');
  const first = createPostgresA2AMachineClientStore(() => fake.pool);
  const second = createPostgresA2AMachineClientStore(() => fake.pool);
  // Complete independent schema transactions before testing quota contention.
  await first.get(CLIENT);
  await second.get(CLIENT);
  const record: A2AMachineClientRecord = {
    clientId: CLIENT, clientName: 'PG contention test', secretSha256: '0'.repeat(64),
    createdAt: '2026-11-27T00:00:00.000Z', revokedAt: null,
    authMethod: 'client_secret_basic', expiresAt: '2026-12-27T00:00:00.000Z',
  };
  const both = Promise.all([
    first.admit(record),
    second.admit({ ...record, clientId: 'a2a-client-00000000-0000-4000-8000-000000000099' }),
  ]);
  void both.catch(() => {});
  try {
    await beforeDeadline(fake.entered.promise);
    await beforeDeadline(fake.attempted.promise);
    assert.deepEqual([...fake.events].sort(), ['acquired:3', 'attempt:3', 'attempt:4', 'count:3']);
  } finally {
    fake.resume.resolve();
    await both;
  }
  assert.deepEqual(await both, [true, false]);
  assert.deepEqual([...fake.committed], [CLIENT]);
  assert.deepEqual(fake.events.slice(4), ['end:3:COMMIT', 'acquired:4', 'count:4', 'end:4:COMMIT']);
  assert.deepEqual(fake.releases, [1, 2, 3, 4].map((id) => ({ id, discard: false })));
});

test('overlapping postgres schema initialization discards a broken rollback before the next initializer runs', { timeout: 5000 }, async () => {
  const fake = overlappingPostgresPool('schema', true);
  const first = createPostgresA2AMachineClientStore(() => fake.pool);
  const second = createPostgresA2AMachineClientStore(() => fake.pool);
  const both = Promise.allSettled([first.get(CLIENT), second.get(CLIENT)]);
  try {
    await beforeDeadline(fake.entered.promise);
    await beforeDeadline(fake.attempted.promise);
    assert.deepEqual([...fake.events].sort(), ['acquired:1', 'attempt:1', 'attempt:2', 'ddl:1']);
  } finally {
    fake.resume.resolve();
  }
  await beforeDeadline(both.then(() => {}));
  const [failed, succeeded] = await both;
  assert.equal(failed.status, 'rejected');
  if (failed.status === 'rejected') assert.equal(failed.reason.message, 'schema initialization failed');
  assert.deepEqual(succeeded, { status: 'fulfilled', value: null });
  assert.deepEqual(fake.events.slice(4), [
    'rollback-failed:1', 'discard:1', 'acquired:2', 'ddl:2', 'end:2:COMMIT',
  ]);
  assert.deepEqual(fake.releases, [{ id: 1, discard: true }, { id: 2, discard: false }]);
});

test('legacy records lacking authMethod or expiresAt fail closed for issuance and already-issued tokens', async () => {
  const secret = 'a2as_' + 'z'.repeat(43);
  const { createHash } = await import('node:crypto');
  const secretSha256 = createHash('sha256').update(secret, 'utf8').digest('hex');
  const nowMs = Date.UTC(2026, 10, 27, 0, 0, 0);
  const legacyRows: Array<Partial<A2AMachineClientRecord>> = [
    { authMethod: null, expiresAt: new Date(nowMs + 86400_000).toISOString() },
    { authMethod: 'client_secret_basic', expiresAt: null },
    { authMethod: null, expiresAt: null },
  ];

  for (const patch of legacyRows) {
    const legacyRecord: A2AMachineClientRecord = {
      clientId: CLIENT,
      clientName: 'Legacy client',
      secretSha256,
      createdAt: new Date(nowMs - 3600_000).toISOString(),
      revokedAt: null,
      authMethod: null,
      expiresAt: null,
      ...patch,
    };
    const { deps } = setup({
      getStore: () => ({
        admit: async () => true,
        get: async (id) => (id === CLIENT ? legacyRecord : null),
        revoke: async () => false,
      }),
    });
    const resolve = createA2AMachineIdentityResolver(deps);
    const key = deriveA2AMachineTokenKey(SECRET)!;
    const token = issueA2AMachineAccessToken(key, ORIGIN, CLIENT, Math.floor(nowMs / 1000));
    assert.equal(await resolve(`Bearer ${token}`), null);

    await withServer(deps, async (base) => {
      assert.equal((await tokenRequest(base, { grant_type: 'client_credentials' }, { Authorization: basic(CLIENT, secret) })).status, 401);
      assert.equal((await tokenRequest(base, { grant_type: 'client_credentials', client_id: CLIENT, client_secret: secret })).status, 401);
    });
  }
});

test('near-expiry secrets deny new tokens and already-issued tokens stop resolving at secret expiry', async () => {
  const { deps, store, advance } = setup();
  const resolve = createA2AMachineIdentityResolver(deps);
  await withServer(deps, async (base) => {
    const client = await (await register(base)).json();
    const headers = { Authorization: basic(client.client_id, client.client_secret) };
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const ttlMs = A2A_MACHINE_TOKEN_TTL_SECONDS * 1000;

    advance(thirtyDaysMs - ttlMs);
    assert.equal((await tokenRequest(base, { grant_type: 'client_credentials' }, headers)).status, 200, 'secret with exact token TTL remaining can mint a token');

    advance(1000);
    assert.equal((await tokenRequest(base, { grant_type: 'client_credentials' }, headers)).status, 401, 'secret with < token TTL remaining cannot mint a new token');

    const nowSec = Math.floor((deps.nowMs?.() ?? 0) / 1000);
    const shortSecretExpiresAt = (nowSec + 10) * 1000;
    const shortClientId = 'a2a-client-00000000-0000-4000-8000-000000000099';
    await store.admit({
      clientId: shortClientId,
      clientName: 'Short-lived secret client',
      secretSha256: '0'.repeat(64),
      createdAt: new Date(nowSec * 1000).toISOString(),
      revokedAt: null,
      authMethod: 'client_secret_basic',
      expiresAt: new Date(shortSecretExpiresAt).toISOString(),
    });
    const key = deriveA2AMachineTokenKey(SECRET)!;
    const token = issueA2AMachineAccessToken(key, ORIGIN, shortClientId, nowSec);

    advance(9_000);
    assert.equal(await resolve(`Bearer ${token}`), `a2a-client:${shortClientId}`, 'token remains valid 1s before secret expiry');
    advance(1_000);
    assert.equal(await resolve(`Bearer ${token}`), null, 'token is denied at exact secret expiry even though token exp is still in the future');
  });
});

test('registration rejects null metadata and token endpoint rejects duplicate form fields and cross-method Basic auth', async () => {
  const { deps } = setup();
  await withServer(deps, async (base) => {
    for (const body of [{ client_name: null }, { token_endpoint_auth_method: null }]) {
      const response = await register(base, body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal((await response.json()).error, 'invalid_client_metadata');
    }

    const postClient = await (await register(base, { token_endpoint_auth_method: 'client_secret_post' })).json();
    const wrongBasic = await tokenRequest(base, { grant_type: 'client_credentials' }, { Authorization: basic(postClient.client_id, postClient.client_secret) });
    assert.equal(wrongBasic.status, 401);
    assert.equal(wrongBasic.headers.get('www-authenticate'), 'Basic realm="glorifier-a2a"');

    const dupGrant = await fetch(`${base}/api/a2a/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=client_credentials&grant_type=client_credentials&client_id=${postClient.client_id}&client_secret=${postClient.client_secret}`,
    });
    assert.equal(dupGrant.status, 400);

    const dupClientId = await fetch(`${base}/api/a2a/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=client_credentials&client_id=${postClient.client_id}&client_id=${CLIENT}&client_secret=${postClient.client_secret}`,
    });
    assert.equal(dupClientId.status, 401);

    const dupSecret = await fetch(`${base}/api/a2a/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=client_credentials&client_id=${postClient.client_id}&client_secret=${postClient.client_secret}&client_secret=${postClient.client_secret}`,
    });
    assert.equal(dupSecret.status, 401);
  });
});
