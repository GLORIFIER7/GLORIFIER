import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { WorkerAutopilotMissionStore } from './autopilot-worker-store.ts';

// A backup is only as good as the restore that was tried. These tests copy a small GLORIFIER
// database the way a restore does, and check the two tools the restore runbook relies on: the
// comparison that must notice anything lost, and the hold that keeps old work from running again.

const root = (path: string) => fileURLToPath(new URL('../../' + path, import.meta.url));
const suffix = randomUUID().replace(/-/g, '');
const source = 'glorifier_restore_source_' + suffix;
const workerRole = 'glorifier_worker_app_rw';
const codingMission = 'mission-coding-' + 'a'.repeat(64);
const baseSha = 'b'.repeat(40);
const copies: string[] = [];
let admin: Client;
let url: URL;
let folder: string;

const urlOf = (database: string, user = url.username) => {
  const target = new URL(url);
  target.pathname = '/' + database;
  target.username = user;
  return target.toString();
};

const within = async <T>(database: string, work: (client: Client) => Promise<T>): Promise<T> => {
  const client = new Client({ connectionString: urlOf(database) });
  await client.connect();
  try { return await work(client); } finally { await client.end(); }
};

/** A copy made by PostgreSQL itself, so that the tests need no client programs. */
const copyOfSource = async () => {
  const name = `glorifier_restore_copy_${copies.length}_${suffix}`;
  copies.push(name);
  await admin.query(`CREATE DATABASE ${name} TEMPLATE ${source}`);
  return name;
};

const check = (args: string[], databaseUrl = '') => spawnSync(process.execPath,
  [root('scripts/database-restore-check.mjs'), ...args],
  { encoding: 'utf8', env: { ...process.env, DATABASE_URL: databaseUrl }, timeout: 30_000 });

const fingerprint = (database: string, file = database) => {
  const result = check(['fingerprint'], urlOf(database));
  assert.equal(result.status, 0, result.stderr);
  const path = join(folder, file + '.json');
  writeFileSync(path, result.stdout);
  return path;
};

before(async () => {
  // Two suites bring this file along, so that it runs on both PostgreSQL versions of the CI job.
  const connectionString = process.env.AGENT_STATE_TEST_DATABASE_URL || process.env.BRAND_MONITOR_TEST_DATABASE_URL;
  if (!connectionString || connectionString === process.env.DATABASE_URL) {
    throw new Error('AGENT_STATE_TEST_DATABASE_URL or BRAND_MONITOR_TEST_DATABASE_URL is required and must be separate from DATABASE_URL.');
  }
  url = new URL(connectionString);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/glorifier_test' || url.search) {
    throw new Error('Restore tests require the isolated loopback glorifier_test database.');
  }
  folder = mkdtempSync(join(tmpdir(), 'glorifier-restore-'));
  admin = new Client({ connectionString });
  await admin.connect();
  url.username ||= (await admin.query('SELECT current_user AS name')).rows[0].name;
  // Another test file of this run may create the role at the same moment, and may still use it at
  // the end, so it stays. The server is thrown away with the run.
  await admin.query(`DO $$ BEGIN CREATE ROLE ${workerRole} LOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
  await admin.query(`CREATE DATABASE ${source}`);
  await within(source, async client => {
    for (const migration of [
      '20261115_001_glorifier_autopilot_missions.sql',
      '20261127_001_digital_me_dispatcher_grants.sql',
      '20261203_001_digital_me_standing_repair_policy.sql',
    ]) await client.query(readFileSync(root('database/migrations/' + migration), 'utf8'));
    await client.query(`
      CREATE TABLE payments (id BIGSERIAL PRIMARY KEY, amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0), paid_at TIMESTAMPTZ NOT NULL, note TEXT);
      CREATE INDEX payments_paid_at ON payments (paid_at);
      INSERT INTO payments (amount, paid_at, note) SELECT n, TIMESTAMPTZ '2026-12-28 10:00:00.123456+07' + n * INTERVAL '1 minute', 'line' || chr(10) || n FROM generate_series(1, 25) AS n;
      INSERT INTO digital_me_standing_repair_policy (generation, starts_at, expires_at) VALUES (repeat('c', 32), NOW(), NOW() + INTERVAL '1 day');`);
    const add = (id: string, status: string, overrides: Record<string, unknown> = {}, lease = false) => client.query(
      `INSERT INTO glorifier_autopilot_missions (id, requester, idempotency_key, status, payload, lease_owner, lease_expires_at, created_at, updated_at)
       VALUES ($1, $2, $1, $3, $4, $5, $6, NOW(), NOW())`,
      [id, overrides.requester ?? 'glorifier-internal-service', status, JSON.stringify({
        id, requester: 'glorifier-internal-service', idempotencyKey: id, title: 'Restore test', objective: 'Survive a restore.', status,
        verificationState: 'not-started', version: 1, evidenceRefs: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        steps: [
          { id: 'step-1', capability: 'research', objective: 'Read.', effect: 'read', status: 'completed', attemptCount: 1 },
          { id: 'step-2', capability: 'research', objective: 'Read.', effect: 'read', status: status === 'executing' ? 'running' : 'queued', attemptCount: 0 },
        ],
        ...(lease ? { leaseOwner: 'worker-1', leaseExpiresAt: new Date(Date.now() + 600_000).toISOString() } : {}), ...overrides,
      }), lease ? 'worker-1' : null, lease ? new Date(Date.now() + 600_000) : null]);
    await add('mission-queued', 'queued');
    await add('mission-executing', 'executing', {}, true);
    await add('mission-completed', 'completed', { verificationState: 'verified' });
    await add(codingMission, 'blocked', { requester: 'github:32674233' });
    await client.query(`INSERT INTO digital_me_dispatcher_grants (mission_id, base_sha, envelope, expires_at) VALUES ($1, $2, '{"once": true}', NOW() + INTERVAL '1 hour')`, [codingMission, baseSha]);
  });
});

after(async () => {
  for (const name of [...copies, source]) await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin?.end();
  if (folder) rmSync(folder, { recursive: true, force: true });
});

test('a complete restore passes the check, and every kind of loss is named', { timeout: 60_000 }, async () => {
  const original = fingerprint(source);
  const copy = await copyOfSource();
  const complete = check(['compare', original, fingerprint(copy)]);
  assert.equal(complete.status, 0, complete.stdout + complete.stderr);
  assert.doesNotMatch(readFileSync(original, 'utf8'), /Survive a restore|line\\n/, 'no stored content is written out');

  for (const [damage, named] of [
    [`DELETE FROM payments WHERE id = 7`, /rows public\.payments/],
    [`UPDATE payments SET amount = amount + 0.01 WHERE id = 8`, /content public\.payments/],
    [`SELECT setval('payments_id_seq', 1)`, /sequence public\.payments_id_seq/],
    [`DROP INDEX payments_paid_at`, /index public\.payments\.payments_paid_at/],
    [`ALTER TABLE payments DROP CONSTRAINT payments_amount_check`, /constraint public\.payments\.payments_amount_check/],
    [`ALTER TABLE payments ALTER COLUMN note SET NOT NULL`, /column public\.payments\.note/],
    [`DROP POLICY glorifier_autopilot_missions_worker_scope ON glorifier_autopilot_missions`, /policy public\.glorifier_autopilot_missions\.glorifier_autopilot_missions_worker_scope/],
    [`ALTER TABLE glorifier_autopilot_missions DISABLE ROW LEVEL SECURITY`, /table public\.glorifier_autopilot_missions/],
    [`REVOKE UPDATE ON glorifier_autopilot_missions FROM ${workerRole}`, /grant table public\.glorifier_autopilot_missions to glorifier_worker_app_rw/],
    [`DROP FUNCTION read_digital_me_dispatcher_grant(text, text)`, /function public\.read_digital_me_dispatcher_grant/],
    [`GRANT SELECT ON payments TO PUBLIC`, /grant table public\.payments to PUBLIC/],
    [`DROP TABLE digital_me_standing_repair_policy`, /table public\.digital_me_standing_repair_policy/],
  ] as Array<[string, RegExp]>) {
    const damaged = await copyOfSource();
    await within(damaged, client => client.query(damage));
    const result = check(['compare', original, fingerprint(damaged)]);
    assert.equal(result.status, 1, `not noticed: ${damage}`);
    assert.match(result.stdout, named, damage);
  }
});

test('a role that lost its way to a right, or gained one, is named', { timeout: 30_000 }, async () => {
  // Roles belong to the whole server, so a dump leaves them out, and a copy on it shares them.
  const [reader, person] = ['reader', 'person'].map(name => `glorifier_restore_${name}_${suffix}`);
  await admin.query(`CREATE ROLE ${reader}; CREATE ROLE ${person} LOGIN IN ROLE ${reader}`);
  const copy = await copyOfSource();
  try {
    await within(copy, client => client.query(`GRANT SELECT ON payments TO ${reader}`));
    const original = fingerprint(copy, 'original');
    for (const [damage, repair] of [
      [`REVOKE ${reader} FROM ${person}`, `GRANT ${reader} TO ${person}`],
      [`ALTER ROLE ${person} BYPASSRLS`, `ALTER ROLE ${person} NOBYPASSRLS`],
      [`GRANT pg_read_all_data TO ${person}`, `REVOKE pg_read_all_data FROM ${person}`],
    ]) {
      await admin.query(damage);
      const result = check(['compare', original, fingerprint(copy)]);
      assert.equal(result.status, 1, `not noticed: ${damage}`);
      assert.match(result.stdout, new RegExp(`role ${person}`), damage);
      await admin.query(repair);
      assert.equal(check(['compare', original, fingerprint(copy)]).status, 0, repair);
    }
  } finally {
    await within(copy, client => client.query(`DROP OWNED BY ${reader}`));
    await admin.query(`DROP ROLE ${person}; DROP ROLE ${reader}`);
  }
});

test('the check refuses to count a table whose rows are partly hidden from it', { timeout: 30_000 }, async () => {
  const hidden = check(['fingerprint'], urlOf(source, workerRole));
  assert.notEqual(hidden.status, 0);
  assert.match(hidden.stderr, /row-level security|permission denied/);
  assert.equal(hidden.stdout, '');
});

test('a pg_dump backup restores everything', { timeout: 60_000 }, async t => {
  const major = (text: string) => /\b(\d+)(?:\.\d+)?\b/.exec(text)?.[1];
  const dumper = spawnSync('pg_dump', ['--version'], { encoding: 'utf8' });
  const server = (await admin.query('SHOW server_version')).rows[0].server_version;
  if (dumper.error || major(dumper.stdout) !== major(server)) {
    return t.skip(`needs pg_dump ${major(server)}, found ${dumper.error ? 'none' : dumper.stdout.trim()}`);
  }
  const archive = join(folder, 'backup.dump');
  const dumped = spawnSync('pg_dump', ['-Fc', '-f', archive, '-d', urlOf(source)], { encoding: 'utf8' });
  assert.equal(dumped.status, 0, dumped.stderr);
  const name = `glorifier_restore_copy_dump_${suffix}`;
  copies.push(name);
  await admin.query(`CREATE DATABASE ${name}`);
  const restored = spawnSync('pg_restore', ['--exit-on-error', '--single-transaction', '-d', urlOf(name), archive], { encoding: 'utf8' });
  assert.equal(restored.status, 0, restored.stderr);
  const result = check(['compare', fingerprint(source), fingerprint(name)]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('work that a backup brings back waits for reconciliation instead of running again', { timeout: 60_000 }, async () => {
  const hold = readFileSync(root('docs/operations/database-restore-hold.sql'), 'utf8');
  const store = (database: string) => new WorkerAutopilotMissionStore(
    { connectionString: urlOf(database, workerRole) }, { requester: 'glorifier-internal-service', source: 'internal-service' });
  const lease = (database: string) => store(database).claimNext('worker-2', 60_000, new Date().toISOString());
  const grant = (client: Client) => client.query('SELECT read_digital_me_dispatcher_grant($1, $2) AS grant', [codingMission, baseSha])
    .then(result => result.rows[0]?.grant ?? null);

  const unheld = await copyOfSource();
  assert.equal((await lease(unheld))?.id, 'mission-queued', 'without the hold a Worker runs the old mission');
  assert.deepEqual(await within(unheld, grant), { once: true }, 'without the hold a used permission counts again');

  const held = await copyOfSource();
  await within(held, client => client.query(hold));
  assert.equal(await lease(held), null);
  await within(held, async client => {
    assert.equal(await grant(client), null);
    const rows = (await client.query('SELECT id, status, version, lease_owner, lease_expires_at, payload FROM glorifier_autopilot_missions')).rows;
    const mission = (id: string) => rows.find(row => row.id === id);
    for (const id of ['mission-queued', 'mission-executing']) {
      const row = mission(id);
      assert.equal(row.status, 'reconciliation-required');
      assert.equal(row.payload.status, 'reconciliation-required');
      assert.match(row.payload.lastError, /restored from a backup/i);
      assert.deepEqual([Number(row.version), row.payload.version, row.lease_owner, row.lease_expires_at], [2, 2, null, null]);
    }
    assert.deepEqual(mission('mission-executing').payload.steps.map((step: { status: string }) => step.status), ['completed', 'reconciliation-required']);
    assert.deepEqual([mission('mission-completed').status, Number(mission('mission-completed').version)], ['completed', 1]);
    assert.equal(mission(codingMission).status, 'blocked');
    assert.equal((await client.query('SELECT 1 FROM digital_me_standing_repair_policy WHERE revoked_at IS NULL')).rowCount, 0);

    await client.query(hold);
    assert.equal(Number((await client.query(`SELECT version FROM glorifier_autopilot_missions WHERE id = 'mission-queued'`)).rows[0].version), 2, 'a second run changes nothing');
  });
  assert.equal((await store(held).get('mission-queued'))?.status, 'reconciliation-required', 'the Worker still reads a held mission');
});
