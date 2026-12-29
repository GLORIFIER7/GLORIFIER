import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { Client } from 'pg';
import type { AutopilotMission } from './autopilot-mission-control.ts';
import { cancelAutopilotMission } from './autopilot-mission-closeout.ts';
import { WorkerAutopilotMissionStore, type WorkerAutopilotPgClientFactory } from './autopilot-worker-store.ts';
// CI runs only the database test files its workflow names, so this one brings its neighbour along.
import './database-restore.postgres.integration.test.ts';

// Both mission stores against real PostgreSQL. The Cloudflare Worker's store runs on the reviewed
// migration, signed in as the role that migration grants, so its row-level security applies too.

const database = 'glorifier_mission_test_' + randomUUID().replace(/-/g, '');
const role = 'glorifier_worker_app_rw';
const requester = 'glorifier-internal-service';
let admin: Client;
let fixture: Client;
let url: URL;

before(async () => {
  const connectionString = process.env.AGENT_STATE_TEST_DATABASE_URL;
  if (!connectionString || connectionString === process.env.DATABASE_URL) {
    throw new Error('AGENT_STATE_TEST_DATABASE_URL is required and must be separate from DATABASE_URL.');
  }
  url = new URL(connectionString);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/glorifier_test' || url.search) {
    throw new Error('Mission store tests require the isolated loopback glorifier_test database.');
  }
  admin = new Client({ connectionString });
  await admin.connect();
  url.username ||= (await admin.query('SELECT current_user AS name')).rows[0].name;
  // Another test file of this run may create the role at the same moment, and may still use it at
  // the end, so it stays. The server is thrown away with the run.
  await admin.query(`DO $$ BEGIN CREATE ROLE ${role} LOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
  await admin.query(`CREATE DATABASE ${database}`);
  url.pathname = '/' + database;
  fixture = new Client({ connectionString: url.toString() });
  await fixture.connect();
  await fixture.query(readFileSync(new URL('../../database/migrations/20261115_001_glorifier_autopilot_missions.sql', import.meta.url), 'utf8'));
});

after(async () => {
  await fixture?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await admin?.end();
});

const mission = (overrides: Partial<AutopilotMission> = {}): AutopilotMission => {
  const id = 'mission-' + randomUUID();
  const at = new Date().toISOString();
  return {
    id, requester, idempotencyKey: id, title: 'Recovery test', objective: 'Survive a failure.', status: 'queued',
    verificationState: 'not-started', version: 1, evidenceRefs: [], createdAt: at, updatedAt: at,
    steps: [{ id: 'step-1', capability: 'research', objective: 'Read.', effect: 'read', status: 'queued', attemptCount: 0 } as unknown as AutopilotMission['steps'][number]],
    ...overrides,
  };
};

const workerStore = (as = requester, factory?: WorkerAutopilotPgClientFactory) => {
  const binding = new URL(url);
  binding.username = role;
  return new WorkerAutopilotMissionStore(
    { connectionString: binding.toString() },
    as === requester ? { requester: as, source: 'internal-service' } : { requester: as },
    ...(factory ? [factory] : []),
  );
};

/** The commit reaches PostgreSQL, and the connection is lost before its answer comes back. */
const losesCommitAnswer: WorkerAutopilotPgClientFactory = (connectionString, options) => {
  const client = new Client({ connectionString, ...options });
  return {
    connect: () => client.connect(),
    end: () => client.end(),
    query: async (sql, values) => {
      const result = await client.query(sql, values);
      if (sql === 'COMMIT') throw new Error('Connection terminated unexpectedly');
      return result;
    },
  };
};

const expireLease = (id: string) => fixture.query(
  `UPDATE glorifier_autopilot_missions
   SET lease_expires_at = NOW() - INTERVAL '1 second',
       payload = payload || jsonb_build_object('leaseExpiresAt', NOW() - INTERVAL '1 second')
   WHERE id = $1`, [id]);

test('simultaneous submissions of one Worker mission store it once', { timeout: 30_000 }, async () => {
  // A coding mission derives its id from the idempotency key, so a duplicate can meet either
  // unique index first. That is a matter of microseconds, hence the rounds.
  for (let round = 0; round < 50; round += 1) {
    const wanted = mission({ status: 'blocked' });
    const results = await Promise.all(Array.from({ length: 8 }, (_, caller) =>
      workerStore().createWithOutcome(round % 2 ? wanted : { ...wanted, id: `${wanted.id}-${caller}` })));
    assert.equal(results.filter(result => result.outcome === 'inserted').length, 1);
    assert.equal(new Set(results.map(result => result.mission.id)).size, 1, 'every caller is given the stored mission');
    assert.equal((await fixture.query('SELECT 1 FROM glorifier_autopilot_missions WHERE idempotency_key = $1', [wanted.idempotencyKey])).rowCount, 1);
  }
  const taken = mission({ status: 'blocked' });
  await workerStore().create(taken);
  await assert.rejects(workerStore().create({ ...taken, idempotencyKey: 'other-' + randomUUID() }), /idempotency conflict could not be reconciled/,
    'an id that belongs to another mission is refused');
});

test('competing Workers never claim the same mission, or one of another requester', { timeout: 30_000 }, async () => {
  const missions = Array.from({ length: 12 }, () => mission());
  for (const entry of missions) await workerStore().create(entry);
  const foreign = mission({ requester: 'someone-else' });
  await workerStore('someone-else').create(foreign);

  const claimed = (await Promise.all(Array.from({ length: 6 }, async (_, worker) => {
    const ids: string[] = [];
    for (let next; (next = await workerStore().claimNext('worker-' + worker, 60_000, ''));) {
      assert.equal(next.leaseOwner, 'worker-' + worker);
      ids.push(next.id);
    }
    return ids;
  }))).flat();
  assert.deepEqual(claimed.sort(), missions.map(entry => entry.id).sort());

  assert.equal(await workerStore().get(foreign.id), null, 'row-level security hides the other requester');
  assert.equal((await workerStore('someone-else').get(foreign.id))?.status, 'queued');
});

test('a Worker whose lease has ended can no longer write, and its mission waits for reconciliation', { timeout: 30_000 }, async () => {
  const created = await workerStore().create(mission());
  const claimed = (await workerStore().claimNext('stopped-worker', 60_000, '', [created.id]))!;
  const running = { ...claimed, steps: claimed.steps.map(step => ({ ...step, status: 'running' as const })) };
  const lease = { owner: 'stopped-worker', expiresAt: claimed.leaseExpiresAt!, expectedStatus: 'executing' as const };
  const started = (await workerStore().save(running, claimed.version, lease))!;
  assert.equal(started.version, claimed.version + 1);
  assert.equal(await workerStore().recoverExpired(''), 0, 'a current lease is left alone');

  await expireLease(created.id);
  const recoveries = await Promise.all(Array.from({ length: 4 }, () => workerStore().recoverExpired('')));
  assert.deepEqual(recoveries.sort(), [0, 0, 0, 1]);

  assert.equal(await workerStore().renewLease(created.id, 'stopped-worker', 60_000, ''), null);
  assert.equal(await workerStore().save({ ...started, status: 'completed' }, started.version, lease), null);
  assert.equal(await workerStore().claimNext('next-worker', 60_000, '', [created.id]), null, 'it is never run a second time by itself');
  const stored = (await workerStore().get(created.id))!;
  assert.equal(stored.status, 'reconciliation-required');
  assert.equal(stored.steps[0].status, 'reconciliation-required');
  assert.equal(stored.leaseOwner ?? null, null);
});

test('a cancellation and a Worker that claims or finishes at that moment never both succeed', { timeout: 30_000 }, async () => {
  const binding = new URL(url);
  binding.username = role;
  const owner = new WorkerAutopilotMissionStore({ connectionString: binding.toString() }, { requester: 'owner', allowAll: true, source: 'owner' });
  const cancel = (missionId: string) => cancelAutopilotMission(owner, { missionId, actorId: 'owner', reason: 'Stop.' });
  const claim = (id: string) => workerStore().claimNext('worker-a', 60_000, '', [id]);
  const finish = (held: AutopilotMission) => workerStore().save({ ...held, status: 'completed' }, held.version,
    { owner: 'worker-a', expiresAt: held.leaseExpiresAt!, expectedStatus: 'executing' });
  const status = async (id: string) => (await workerStore().get(id))?.status;
  const outcomes = new Set<string>();

  for (let round = 0; round < 30; round += 1) {
    // What a write that already ran did is unknown, so stopping it is not the end of it.
    const [effect, stopped] = round % 2 ? ['write', 'reconciliation-required'] : ['read-only', 'cancelled'];
    const running = () => mission({
      steps: [{ id: 'step-1', capability: 'research', objective: 'Read.', effect, status: 'running', attemptCount: 1 } as unknown as AutopilotMission['steps'][number]],
    });

    const queued = await workerStore().create(running());
    const [claimed] = await Promise.all([claim(queued.id), cancel(queued.id)]);
    assert.equal(await status(queued.id), stopped);
    assert.equal(await claim(queued.id), null, 'nobody claims it afterwards');
    if (claimed) assert.equal(await finish(claimed), null, 'a claim that came first can no longer finish');

    const held = (await claim((await workerStore().create(running())).id))!;
    const [finished, cancelled] = await Promise.all([finish(held), cancel(held.id).then(() => true, (error: Error) => {
      assert.match(error.message, /completed mission cannot be cancelled/);
      return false;
    })]);
    assert.equal(cancelled, !finished, 'only one of the two is told that it succeeded');
    assert.equal(await status(held.id), finished ? 'completed' : stopped);
    outcomes.add(`${claimed ? 'claim' : 'cancel'} first, ${finished ? 'finish' : 'cancel'} first`);
  }
  assert.ok([...outcomes].some(outcome => outcome.endsWith('finish first')), 'the race that could lose a result took place');
});

test('a commit whose answer is lost is found again and never applied twice', { timeout: 30_000 }, async () => {
  const wanted = mission();
  await assert.rejects(workerStore(requester, losesCommitAnswer).createWithOutcome(wanted), /terminated unexpectedly/);
  const retried = await workerStore().createWithOutcome({ ...wanted, id: 'mission-' + randomUUID() });
  assert.equal(retried.outcome, 'existing');
  assert.equal(retried.mission.id, wanted.id);

  await assert.rejects(workerStore(requester, losesCommitAnswer).claimNext('worker-a', 60_000, '', [wanted.id]), /terminated unexpectedly/);
  assert.equal(await workerStore().claimNext('worker-b', 60_000, '', [wanted.id]), null, 'the unheard claim still holds its lease');

  const held = (await workerStore().get(wanted.id))!;
  const lease = { owner: 'worker-a', expiresAt: held.leaseExpiresAt!, expectedStatus: 'executing' as const };
  const finished = { ...held, status: 'completed' as const, leaseOwner: undefined, leaseExpiresAt: undefined };
  await assert.rejects(workerStore(requester, losesCommitAnswer).save(finished, held.version, lease), /terminated unexpectedly/);
  assert.equal(await workerStore().save(finished, held.version, lease), null, 'the repeated save is refused');
  assert.equal((await workerStore().get(wanted.id))?.version, held.version + 1);
});

test('a Worker transaction cut off before its commit leaves the mission unchanged', { timeout: 30_000 }, async () => {
  const created = await workerStore('interrupted-owner').create(mission({ requester: 'interrupted-owner' }));
  const store = workerStore('interrupted-owner', (connectionString, options) => {
    const client = new Client({ connectionString, ...options });
    client.on('error', () => undefined);
    return client as unknown as ReturnType<WorkerAutopilotPgClientFactory>;
  });
  await fixture.query('BEGIN');
  await fixture.query('SELECT 1 FROM glorifier_autopilot_missions WHERE id = $1 FOR UPDATE', [created.id]);
  const interrupted = assert.rejects(store.save({ ...created, status: 'cancelled' }, 1), /terminat|connection/i);
  let ended = 0;
  for (let attempt = 0; attempt < 200 && !ended; attempt += 1) {
    ended = (await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND usename = $2 AND wait_event_type = 'Lock'",
      [database, role])).rowCount ?? 0;
    if (!ended) await new Promise(resolve => setTimeout(resolve, 25));
  }
  await interrupted;
  await fixture.query('COMMIT');
  assert.deepEqual(await store.get(created.id), created);
  assert.equal((await store.save({ ...created, status: 'cancelled' }, 1))?.version, 2, 'the same write works on a new connection');
});

test('server processes that claim from one queue at the same moment never share a mission', { timeout: 60_000 }, async t => {
  const program = `
    import { claimNextAutopilotMission, getAutopilotMissionStore, initializeAutopilotMissionControl } from './src/lib/autopilot-mission-control.ts';
    import { getPostgresPool } from './src/lib/db/postgres.ts';
    await initializeAutopilotMissionControl();
    const store = getAutopilotMissionStore();
    const steps = {
      create: missions => Promise.all(missions.map(mission => store.create({ ...mission, id: mission.id + '-' + process.pid }))).then(stored => stored.map(mission => mission.id)),
      claim: async () => {
        const claims = [];
        const work = async lane => { for (let next; (next = await claimNextAutopilotMission(store, process.pid + '-' + lane, 60_000));) claims.push(next.id); };
        await Promise.all([1, 2, 3].map(work));
        return claims;
      },
    };
    process.on('message', async ([step, input]) => process.send(await steps[step](input)));
    process.on('disconnect', async () => { await getPostgresPool().end(); process.exit(0); });
    process.send('started');
  `;
  // The server's own table lives in its own schema, beside the Worker's in public.
  await fixture.query('CREATE SCHEMA server');
  const serverUrl = new URL(url);
  serverUrl.searchParams.set('options', '-c search_path=server');
  const children = [1, 2, 3].map(() => spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', program], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: serverUrl.toString() },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  }));
  t.after(() => { for (const child of children) child.kill('SIGKILL'); });
  const answers = () => Promise.all(children.map(async child =>
    (await once(child, 'message', { signal: AbortSignal.timeout(30_000) }))[0] as string[]));
  const all = (step: string, input?: unknown) => { const pending = answers(); for (const child of children) child.send([step, input]); return pending; };
  await answers();

  const missions = Array.from({ length: 30 }, () => mission());
  const [stored, ...others] = await all('create', missions);
  for (const ids of others) assert.deepEqual(ids, stored, 'every process is given the mission that was stored first');
  const claims = await all('claim');
  assert.deepEqual(claims.flat().sort(), [...stored].sort(), 'every mission is claimed exactly once');
  assert.ok(claims.filter(ids => ids.length).length > 1, 'more than one process took part');
});
