import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { Client } from 'pg';
import { readWorkerAppState } from './app-state-worker.ts';
import { WorkerAutopilotMissionStore } from './autopilot-worker-store.ts';
import { readNeonOperationalCounts } from './neon-worker.ts';

// A database restart, a failover or an administrator ends connections from the outside.
// These cases end real server connections, the way a restart does, and check that the
// process that held them keeps running, reports the failed work and connects again.

const database = 'glorifier_loss_test_' + randomUUID().replace(/-/g, '');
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
    throw new Error('Connection-loss tests require the isolated loopback glorifier_test database.');
  }
  admin = new Client({ connectionString });
  await admin.connect();
  // The child process gets no PGUSER, so the URL names the role that is already authenticated.
  url.username ||= (await admin.query('SELECT current_user AS name')).rows[0].name;
  await admin.query(`CREATE DATABASE ${database}`);
  url.pathname = '/' + database;
  fixture = new Client({ connectionString: url.toString() });
  await fixture.connect();
  await fixture.query('CREATE TABLE writes (id TEXT PRIMARY KEY)');
});

after(async () => {
  await fixture?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await admin?.end();
});

/** Ends every other connection to the fixture database, as a restart would. Returns how many. */
const endConnections = async (): Promise<number> => {
  const { rowCount } = await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = $1 AND pid <> $2`,
    [database, (fixture as unknown as { processID: number }).processID],
  );
  return rowCount ?? 0;
};

const untilActivity = async (condition: string): Promise<void> => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { rowCount } = await admin.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND pid <> $2 AND ${condition}`,
      [database, (fixture as unknown as { processID: number }).processID],
    );
    if (rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('The expected database activity did not appear.');
};

test('the application pool survives lost connections and connects again', { timeout: 30_000 }, async (t) => {
  // A separate process, because the failure this guards against ends the process.
  const program = `
    import { getPostgresPool } from './src/lib/db/postgres.ts';
    const pool = getPostgresPool();
    let held, running;
    const outcome = promise => promise.then(() => 'fulfilled', () => 'rejected');
    const steps = {
      'idle': () => pool.query('SELECT 1').then(() => 'ready'),
      'dropped': async () => {
        while (pool.totalCount) await new Promise(resolve => setTimeout(resolve, 5));
        return 'dropped';
      },
      'hold': async () => {
        held = await pool.connect();
        await held.query('BEGIN');
        await held.query("INSERT INTO writes VALUES ('uncommitted')");
        return 'ready';
      },
      'commit-held': async () => {
        // When FATAL arrives as a query error before the socket ends, pg has not
        // necessarily marked the checked-out client unqueryable yet. Release
        // with the error so the connection is discarded, never reissued.
        try {
          await held.query('COMMIT');
          held.release();
          return 'fulfilled';
        } catch (error) {
          held.release(error);
          return 'rejected';
        }
      },
      'start-long': async () => { running = outcome(pool.query('SELECT pg_sleep(20)')); return 'ready'; },
      'finish-long': () => running,
      'write': () => outcome(pool.query("INSERT INTO writes VALUES ('after')")),
    };
    process.on('message', async step => {
      try { process.send(await steps[step]()); } catch (error) { process.send('failed: ' + error.message); }
    });
    process.on('disconnect', async () => { await pool.end(); process.exit(0); });
    process.send('started');
  `;
  const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', program], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: url.toString() },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let errors = '';
  child.stderr!.on('data', (chunk) => { errors += chunk; });
  t.after(() => { child.kill('SIGKILL'); });

  const next = async (step?: string): Promise<string> => {
    const finished = new AbortController();
    const signal = AbortSignal.any([finished.signal, AbortSignal.timeout(10_000)]);
    try {
      const answer = once(child, 'message', { signal }).then(([message]) => String(message));
      const stopped = once(child, 'exit', { signal }).then(([code]) => {
        throw new Error(`The process stopped with code ${code}: ${errors}`);
      });
      if (step) child.send(step);
      return await Promise.race([answer, stopped]);
    } finally { finished.abort(); }
  };

  assert.equal(await next(), 'started');

  assert.equal(await next('idle'), 'ready');
  assert.equal(await endConnections(), 1, 'the idle pooled connection was open');
  assert.equal(await next('dropped'), 'dropped', 'the pool does not keep the lost connection');
  assert.equal(await next('idle'), 'ready', 'the next query opens a new one');
  await endConnections();
  await next('dropped');

  assert.equal(await next('hold'), 'ready');
  assert.ok(await endConnections());
  assert.equal(await next('commit-held'), 'rejected', 'a transaction whose connection is gone is never reported as committed');
  assert.equal(await next('idle'), 'ready', 'discarding a failed checked-out client allows a fresh query without retry');

  assert.equal(await next('start-long'), 'ready');
  await untilActivity("query LIKE '%pg_sleep%' AND state = 'active'");
  assert.ok(await endConnections());
  assert.equal(await next('finish-long'), 'rejected', 'the interrupted query is reported to its caller');

  assert.equal(await next('write'), 'fulfilled');
  assert.deepEqual((await fixture.query('SELECT id FROM writes')).rows, [{ id: 'after' }],
    'only the committed write is stored');
  assert.match(errors, /connection lost: 57P01/, 'each loss is logged with its reason');
});

test('Worker database clients report a lost connection instead of ending the process', { timeout: 30_000 }, async (t) => {
  // An unhandled 'error' event would surface here as an uncaught exception and fail the test.
  const uncaught: unknown[] = [];
  const record = (error: unknown) => { uncaught.push(error); };
  process.on('uncaughtException', record);
  t.after(() => { process.off('uncaughtException', record); });

  await fixture.query(`
    CREATE TABLE public.glorifier_autopilot_missions (id TEXT PRIMARY KEY, payload JSONB);
    CREATE TABLE public.glorifier_worker_operational_counts (table_name TEXT, row_count BIGINT);
    CREATE TABLE public.app_policies (user_reference TEXT PRIMARY KEY, policy JSONB);
  `);
  const binding = { connectionString: url.toString() };
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid', allowAll: false });
  const reads: Array<[string, string, () => Promise<unknown>]> = [
    ['Autopilot missions', 'glorifier_autopilot_missions', () => store.get('mission-1')],
    ['operational counts', 'glorifier_worker_operational_counts', () => readNeonOperationalCounts(binding)],
    ['app state', 'app_policies', () => readWorkerAppState(binding, 'user-1')],
  ];
  for (const [name, table, read] of reads) {
    // The lock keeps the client's query running until its connection is ended.
    await fixture.query('BEGIN');
    await fixture.query(`LOCK TABLE public.${table} IN ACCESS EXCLUSIVE MODE`);
    const interrupted = assert.rejects(read(), /terminat|connection|rolled back/i, name);
    await untilActivity("wait_event_type = 'Lock'");
    await endConnections();
    await interrupted;
    await fixture.query('ROLLBACK');
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(uncaught, []);
});
