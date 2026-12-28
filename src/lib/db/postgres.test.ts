import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

type ClosablePool = EventEmitter & { end: () => Promise<void> };

const restoreDatabaseUrl = (value: string | undefined): void => {
  if (value === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = value;
};

const restoreDatabaseSsl = (value: string | undefined): void => {
  if (value === undefined) delete process.env.DATABASE_SSL;
  else process.env.DATABASE_SSL = value;
};

const restoreNodeEnv = (value: string | undefined): void => {
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
};

const closePools = async (first: ClosablePool | null, second: ClosablePool | null): Promise<void> => {
  if (first) await first.end();
  if (second && second !== first) await second.end();
};

const postgresModule = await import('./postgres') as unknown as {
  getOptionalPostgresPool: () => ClosablePool | null;
  getPostgresPool: () => ClosablePool;
};

test('intelligence persistence uses the centralized TLS-verified PostgreSQL pool', () => {
  const intelligenceSource = readFileSync(new URL('../intelligence.ts', import.meta.url), 'utf8');

  assert.doesNotMatch(
    intelligenceSource,
    /rejectUnauthorized\s*:\s*false/,
    'intelligence persistence must never disable PostgreSQL TLS certificate validation',
  );
  assert.match(
    intelligenceSource,
    /getOptionalPostgresPool/,
    'intelligence persistence must reuse the centralized PostgreSQL pool policy',
  );
});

test('optional PostgreSQL access preserves memory-only mode without DATABASE_URL', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;

  try {
    delete process.env.DATABASE_URL;
    assert.equal(
      postgresModule.getOptionalPostgresPool(),
      null,
      'optional PostgreSQL access must remain unavailable when DATABASE_URL is not configured',
    );
  } finally {
    restoreDatabaseUrl(originalDatabaseUrl);
  }
});

test('optional PostgreSQL access reuses the shared pool when DATABASE_URL is configured', async t => {
  const originalEnvironment = {
    databaseUrl: process.env.DATABASE_URL,
    databaseSsl: process.env.DATABASE_SSL,
    nodeEnv: process.env.NODE_ENV,
  };
  let optionalPool: ClosablePool | null = null;
  let sharedPool: ClosablePool | null = null;

  try {
    process.env.NODE_ENV = 'test';
    delete process.env.DATABASE_SSL;
    process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/glorifier_test';

    optionalPool = postgresModule.getOptionalPostgresPool();
    assert.ok(optionalPool, 'configured optional PostgreSQL access must return a pool');
    sharedPool = postgresModule.getPostgresPool();
    assert.equal(
      optionalPool,
      sharedPool,
      'optional database consumers must reuse the shared PostgreSQL pool and its centralized TLS policy',
    );

    const pool = sharedPool;
    await t.test('connection losses log only bounded diagnostic codes', t => {
      const warnings = t.mock.method(console, 'warn', () => {});
      const client = new EventEmitter();
      pool.emit('connect', client);
      for (const code of ['57P01', 'ECONNRESET', 'private detail', undefined]) {
        client.emit('error', Object.assign(new Error('private detail'), { code }));
      }
      pool.emit('error', new Error('private detail'), client);
      assert.deepEqual(warnings.mock.calls.map(call => call.arguments),
        ['57P01', 'ECONNRESET', 'unknown', 'unknown'].map(code => ['[PostgreSQL] connection lost:', code]));
    });
  } finally {
    await closePools(optionalPool, sharedPool);
    restoreDatabaseUrl(originalEnvironment.databaseUrl);
    restoreDatabaseSsl(originalEnvironment.databaseSsl);
    restoreNodeEnv(originalEnvironment.nodeEnv);
  }
});

// Exercise pg's actual effective client configuration without opening a connection.
// A fresh child per case avoids polluting the shared singleton or process environment.
function checkEffectiveTls(query: string, expected: 'verified' | 'rejected' | 'disabled', nodeEnv = 'production') {
  const moduleUrl = new URL('./postgres.ts', import.meta.url).href;
  const caPath = new URL('./postgres.test.ts', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { Client } from 'pg';
    const [moduleUrl, expected] = process.argv.slice(1);
    const { getPostgresPool } = await import(moduleUrl);
    if (expected === 'rejected') {
      assert.throws(() => getPostgresPool(), /DATABASE_URL.*TLS/);
    } else {
      const pool = getPostgresPool();
      const client = new Client(pool.options);
      const ssl = client.connectionParameters.ssl;
      if (expected === 'disabled') assert.equal(ssl, false);
      else {
        assert.equal(ssl.rejectUnauthorized, true);
        assert.equal(ssl.ca, readFileSync(process.env.DATABASE_SSL_CA, 'utf8'));
      }
      assert.equal(client.connectionParameters.application_name, 'tls-fixture');
      if (process.env.DATABASE_URL.includes('sslnegotiation=direct')) assert.equal(client.connectionParameters.sslnegotiation, 'direct');
      await pool.end();
    }
  `, moduleUrl, expected], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: nodeEnv,
      PGSSLMODE: 'no-verify',
      DATABASE_SSL_CA: fileURLToPath(caPath),
      DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:5432/fixture?application_name=tls-fixture&' + query,
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
}

test('PostgreSQL URI options cannot replace the central certificate verification policy', () => {
  for (const query of [
    'sslmode=require',
    'ssl=false',
    'ssl=0',
    'ssl=no-verify',
    'ssl=true',
    'sslmode=no-verify&uselibpqcompat=true',
    '%73sl=no-verify&ssl=false',
    'sslnegotiation=direct',
  ]) checkEffectiveTls(query, 'verified');
});

test('URI certificate file options are refused before pg reads them', () => {
  for (const query of ['sslcert=missing', 'sslkey=missing', 'sslrootcert=missing']) {
    checkEffectiveTls(query, 'rejected');
  }
});

test('isolated non-production SSL policy cannot be replaced by the URL or environment', () => {
  checkEffectiveTls('ssl=no-verify&sslmode=require', 'disabled', 'test');
});
