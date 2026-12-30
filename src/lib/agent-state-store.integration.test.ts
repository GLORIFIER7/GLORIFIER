import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { Client, Pool } from 'pg';
import { PostgresAgentStateStore, type AgentStateQuery } from './agent-state-store.ts';
// CI runs only the database test files its workflow names, so this one brings its neighbour along.
import './database-connection-loss.postgres.integration.test.ts';
import './ai/model-trust.postgres.integration.test.ts';

let adminPool: Pool | undefined;
let pool: Pool | undefined;
let store: PostgresAgentStateStore;
let peerStore: PostgresAgentStateStore;
let schemaName: string;

before(async () => {
  const connectionString = process.env.AGENT_STATE_TEST_DATABASE_URL;
  if (!connectionString) {
    throw new Error('AGENT_STATE_TEST_DATABASE_URL is required; refusing to use DATABASE_URL.');
  }
  if (connectionString === process.env.DATABASE_URL) {
    throw new Error('AGENT_STATE_TEST_DATABASE_URL must be separate from DATABASE_URL.');
  }

  const testUrl = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(testUrl.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(testUrl.hostname) ||
      testUrl.pathname !== '/glorifier_test' || testUrl.search || testUrl.hash) {
    throw new Error('Integration tests require the isolated loopback glorifier_test database.');
  }
  schemaName = 'agent_state_test_' + randomUUID().replace(/-/g, '');
  adminPool = new Pool({ connectionString, max: 2 });
  await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
  pool = new Pool({ connectionString, max: 4, options: '-c search_path=' + schemaName });
  const query: AgentStateQuery = async (sql, values) => {
    const result = values ? await pool!.query(sql, values) : await pool!.query(sql);
    return { rows: result.rows as Array<Record<string, unknown>>, rowCount: result.rowCount };
  };
  store = new PostgresAgentStateStore(query);
  peerStore = new PostgresAgentStateStore(query);

  // Concurrent initialization exercises schema setup against a fresh isolated schema.
  await Promise.all([store.initialize(), peerStore.initialize()]);
});

after(async () => {
  await pool?.end();
  if (adminPool && schemaName) {
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
    await adminPool.end();
  }
});

function createSession(id: string) {
  return {
    id,
    agentId: 'integration-test',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    turnCount: 0,
    contextTokens: 0,
    maxContextTokens: 10_000,
    status: 'active',
    compactionRecommended: false,
  };
}

test('upserts sessions and applies kind, ordering, and limit filters', async () => {
  const session = createSession('session-' + randomUUID());
  await store.save('session', session);
  await store.save('session', { ...session, agentId: 'integration-test-upsert' });
  assert.equal(
    (await store.get<typeof session>('session', session.id))?.agentId,
    'integration-test-upsert',
    'save must exercise the SQL upsert path',
  );

  const newestSession = {
    ...session,
    id: 'session-newest-' + randomUUID(),
    updatedAt: new Date(Date.now() + 1_000).toISOString(),
  };
  await store.save('session', newestSession);
  assert.deepEqual(
    (await store.list<typeof session>('session', 1, undefined, true)).map((entry) => entry.id),
    [newestSession.id],
    'list must filter by kind, order by updated_at, and honor its limit',
  );
  assert.deepEqual(await store.list('task', 10), [], 'unscoped task listing must fail closed');
  assert.deepEqual(await store.list('task', 10, undefined, true), [], 'explicit all-task access must still respect the task kind');
});

test('increments concurrent session turns atomically and supports BIGINT counters', async () => {
  const session = createSession('session-increment-' + randomUUID());
  await store.save('session', session);
  const increments = await Promise.all([
    store.incrementSessionTurn<typeof session>(session.id, 100),
    peerStore.incrementSessionTurn<typeof session>(session.id, 200),
  ]);
  assert.deepEqual(
    increments.map((entry) => entry?.turnCount).sort(),
    [1, 2],
    'concurrent database increments must each receive a unique turn count',
  );
  const persistedSession = await store.get<typeof session>('session', session.id);
  assert.equal(persistedSession?.turnCount, 2);
  const largeCounterSession = await store.incrementSessionTurn<typeof session>(session.id, 2_147_483_648);
  assert.equal(largeCounterSession?.contextTokens, 2_147_483_648, 'BIGINT-backed context counters must exceed int32');
  assert.ok(
    persistedSession?.contextTokens === 100 || persistedSession?.contextTokens === 200,
    'the final context token count must come from one complete atomic update',
  );
});

test('refreshes running-task leases and refuses late heartbeats after completion', async () => {
  const olderAt = new Date(Date.now() - 60_000).toISOString();
  const peerAt = new Date(Date.now() - 30_000).toISOString();
  const recentTask = {
    id: 'task-heartbeat-' + randomUUID(),
    status: 'running',
    createdAt: olderAt,
    updatedAt: olderAt,
  };
  const peerTask = {
    ...recentTask,
    id: 'task-peer-' + randomUUID(),
    updatedAt: peerAt,
  };
  await store.save('task', recentTask);
  await store.save('task', peerTask);
  assert.equal(await store.heartbeatRunningTask(recentTask.id), true);
  assert.deepEqual(
    (await store.list<typeof recentTask>('task', 1, undefined, true)).map((entry) => entry.id),
    [recentTask.id],
    'heartbeat must refresh updated_at so the task becomes the newest row',
  );

  await store.save('task', { ...recentTask, status: 'completed', updatedAt: new Date().toISOString() });
  assert.equal(await store.heartbeatRunningTask(recentTask.id), false, 'late heartbeat must not revive a completed task');
});

test('only one worker can start the unchanged approved task', async () => {
  const task = {
    id: 'task-approval-' + randomUUID(),
    status: 'awaiting-approval',
    approvalQuota: { kind: 'customer', uid: 'alice' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await store.save('task', task);
  const altered = { ...task, approvalQuota: { kind: 'owner' } };
  assert.equal(await store.claimApprovedAgentTask(altered), false);
  const claims = await Promise.all([store.claimApprovedAgentTask(task), peerStore.claimApprovedAgentTask(task)]);
  assert.equal(claims.filter(Boolean).length, 1);
  const running = await store.get<typeof task>('task', task.id);
  assert.equal(running?.status, 'running');
  assert.deepEqual(running?.approvalQuota, task.approvalQuota);
  assert.equal(await store.claimApprovedAgentTask(task), false);
});

test('isolates task queries by requester before applying the limit', async () => {
  const baseTask = {
    id: 'task-requester-' + randomUUID(),
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const aliceTask = { ...baseTask, id: 'task-alice-' + randomUUID(), requester: 'alice-uid' };
  const bobTask = {
    ...baseTask,
    id: 'task-bob-' + randomUUID(),
    requester: 'bob-uid',
    updatedAt: new Date(Date.now() + 2_000).toISOString(),
  };
  await store.save('task', aliceTask);
  await store.save('task', bobTask);
  assert.deepEqual(await store.list('task', 10), [], 'unscoped PostgreSQL task listing must return no tenants');
  assert.deepEqual(await store.list('task', 10, ''), [], 'blank PostgreSQL requester must return no tenants');
  assert.deepEqual(
    (await store.list<typeof aliceTask>('task', 1, 'alice-uid')).map((entry) => entry.id),
    [aliceTask.id],
    'requester filter must be applied before LIMIT',
  );
});

test('recovers stale running tasks without replaying them or interrupting fresh tasks', async () => {
  const staleAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const staleTask = {
    id: 'task-stale-' + randomUUID(),
    status: 'running',
    createdAt: staleAt,
    updatedAt: staleAt,
  };
  const recentTask = {
    id: 'task-recent-' + randomUUID(),
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const recentlyRunningTask = {
    id: 'task-fresh-' + randomUUID(),
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const completedTask = {
    id: 'task-completed-' + randomUUID(),
    status: 'completed',
    createdAt: staleAt,
    updatedAt: staleAt,
  };
  await store.save('task', staleTask);
  await store.save('task', recentTask);
  await store.save('task', recentlyRunningTask);
  await store.save('task', completedTask);

  assert.equal(await store.recoverInterruptedTasks(30), 1);
  const recovered = await store.get<typeof staleTask & { error?: string }>('task', staleTask.id);
  assert.equal(recovered?.status, 'failed');
  assert.match(recovered?.error || '', /automatic replay is disabled/);
  assert.ok(Date.parse(recovered?.updatedAt || '') > Date.parse(staleAt));
  assert.equal((await store.get<typeof recentTask>('task', recentTask.id))?.status, 'running');
  assert.equal(
    (await store.get<typeof recentlyRunningTask>('task', recentlyRunningTask.id))?.status,
    'running',
    'a fresh running task must remain running when startup recovery uses the 30-minute grace period',
  );
  assert.equal(
    (await store.get<typeof completedTask>('task', completedTask.id))?.status,
    'completed',
    'startup recovery must not change an already completed task',
  );
});

test('a task interrupted shortly before a restart is failed once its grace period ends, without another restart', async () => {
  const { getAgentTask, initializeAgentRuntimePersistence, recoverInterruptedAgentTasks } = await import('./agent-runtime.ts');
  const interruptedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  const interrupted = { id: 'task-interrupted-' + randomUUID(), status: 'running', createdAt: interruptedAt, updatedAt: interruptedAt };
  const live = { ...interrupted, id: 'task-live-' + randomUUID() };
  await store.save('task', interrupted);
  await store.save('task', live);
  assert.equal(await initializeAgentRuntimePersistence(store), true);
  assert.equal((await getAgentTask(interrupted.id))?.status, 'running', 'the restart itself is inside the grace period');

  // The rest of the grace period passes; only the task whose process is alive has a heartbeat.
  await pool!.query("UPDATE glorifier_agent_state SET updated_at = updated_at - INTERVAL '26 minutes' WHERE id = ANY($1)", [[interrupted.id, live.id]]);
  assert.equal(await store.heartbeatRunningTask(live.id), true);
  assert.equal(await recoverInterruptedAgentTasks(), 1);
  const recovered = await getAgentTask(interrupted.id);
  assert.equal(recovered?.status, 'failed');
  assert.match(recovered?.error || '', /automatic replay is disabled/);
  assert.equal((await getAgentTask(live.id))?.status, 'running');
});

// CI runs only the database test files its workflow names, so this one brings the mission stores along.
import './autopilot-mission-store.postgres.integration.test.ts';

// CI runs only the database test files its workflow names, so these cases share this one.
// They use the application's own pool, pointed at an empty schema: a new installation.
test('features work on a database where nothing has been used yet', async t => {
  const schema = 'new_installation_test_' + randomUUID().replace(/-/g, '');
  const url = new URL(process.env.AGENT_STATE_TEST_DATABASE_URL!);
  url.searchParams.set('options', '-c search_path=' + schema);
  const originalDatabaseUrl = process.env.DATABASE_URL;
  await adminPool!.query(`CREATE SCHEMA "${schema}"`);
  process.env.DATABASE_URL = url.toString();
  const { getPostgresPool } = await import('./db/postgres.ts');
  assert.equal((await getPostgresPool().query('SELECT current_schema() AS name')).rows[0].name, schema);

  try {
    await t.test('the valuation counts registered inventions and stores unchanged evidence once', async () => {
      const { calculateGlorifierValuation } = await import('./valuation-engine.ts');
      const { registerInvention } = await import('./invention-registry.ts');
      const empty = await calculateGlorifierValuation();
      assert.equal(empty.status, 'insufficient-evidence');
      assert.equal(empty.observedInputs.inventions, 0);

      await registerInvention({
        title: 'Fixture', summary: 'Fixture', status: 'candidate', confidentiality: 'internal',
        humanContributors: [], codeRefs: [], evidenceRefs: [], priorArtStatus: 'not-reviewed', metadata: {},
      });
      assert.equal((await calculateGlorifierValuation()).observedInputs.inventions, 1);
      const duplicates = await Promise.all([calculateGlorifierValuation(), calculateGlorifierValuation()]);
      assert.equal(duplicates[0].id, duplicates[1].id, 'duplicate callers reference the same persisted record');
      const latest = await getPostgresPool().query('SELECT id FROM glorifier_valuation_runs ORDER BY created_at DESC,id DESC LIMIT 1');
      assert.equal(duplicates[0].id, latest.rows[0].id);
      const runs = await getPostgresPool().query('SELECT COUNT(*)::int AS count FROM glorifier_valuation_runs');
      assert.equal(runs.rows[0].count, 2, 'the third view had the same evidence as the second');
    });

    await t.test("a new user's app state loads without startup initializers", async () => {
      const { readAppState } = await import('./db/app-state.ts');
      const [state, concurrent] = await Promise.all([readAppState('new-user'), readAppState('another-user')]);
      assert.deepEqual(state.transactions, []);
      assert.deepEqual(concurrent.transactions, []);
      assert.equal(state.stats.totalEarnedUsd, 0);

      // Exercise the pre-existing Express/Worker minor-unit compatibility contract
      // without confusing it with the separately governed party marketplace.
      await getPostgresPool().query(`
        INSERT INTO marketplace_transactions(id,user_reference,offer_id,amount_minor,status,created_at)
        VALUES ('older','new-user','offer-1',123,'accepted','2025-01-01'),
               ('newer','new-user','offer-2',456,'accepted','2025-01-02'),
               ('private','another-user','offer-3',999,'accepted','2025-01-03')
      `);
      const populated = await readAppState('new-user');
      assert.deepEqual(populated.transactions.map((entry: any) => [entry.id, entry.amountUsd]),
        [['newer', 4.56], ['older', 1.23]]);
      assert.equal(populated.stats.totalEarnedUsd, 0, 'pending compatibility rows are not verified revenue');
      const index = await getPostgresPool().query(`
        SELECT indexdef FROM pg_indexes
        WHERE schemaname=current_schema() AND indexname='marketplace_transactions_user_created_idx'
      `);
      assert.match(index.rows[0]?.indexdef ?? '', /\(user_reference, created_at DESC\)/);
    });

    await t.test('ROI evidence is recorded with every value in its own column', async () => {
      const { recordCustomerRoiEvidence } = await import('./economic-operating-system.ts');
      const row = await recordCustomerRoiEvidence({
        tenantId: 'tenant-1', metricType: 'hours-saved', quantity: 12.5, currency: 'USD', sourceRef: 'report-1',
      });
      assert.equal(row.object_id, 'tenant-1');
      assert.equal(row.event_type, 'roi-observed');
      assert.equal(Number(row.amount), 12.5);
      assert.equal(row.currency, 'USD');
      assert.equal(row.evidence_status, 'not_verified');
      assert.equal(row.source, 'report-1');
      assert.equal(row.metadata.metricType, 'hours-saved');
    });

    await t.test('simultaneous AI requests never exceed the free allowance of the day', async () => {
      const { initializeRepositoryProviderBudget, isRepositoryProviderDayUsed, reserveRepositoryProviderRequest, RepositoryProviderQuotaExhaustedError } =
        await import('./ai/repository-provider-budget.ts');
      await initializeRepositoryProviderBudget();
      const reserve = (providerId: string, limits: { requestsPerDay: number; maxTokensPerDay: number }) =>
        Promise.allSettled(Array.from({ length: 12 }, () => reserveRepositoryProviderRequest({
          providerId, inputTokenUpperBound: 50, limits: { requestsPerMinute: 1_000, maxInputTokens: 100, maxOutputTokens: 50, ...limits },
        })));
      for (const [providerId, limits] of [
        ['by-requests', { requestsPerDay: 5, maxTokensPerDay: 100_000 }],
        ['by-tokens', { requestsPerDay: 1_000, maxTokensPerDay: 599 }],
      ] as const) {
        const requests = await reserve(providerId, limits);
        assert.equal(requests.filter(request => request.status === 'fulfilled').length, 5, providerId);
        assert.ok(requests.every(request => request.status === 'fulfilled' || request.reason instanceof RepositoryProviderQuotaExhaustedError));
      }
      assert.deepEqual((await getPostgresPool().query(
        "SELECT window_kind, SUM(requests_used)::int AS requests, SUM(tokens_reserved)::int AS tokens FROM glorifier_repository_provider_usage WHERE provider_id = 'by-requests' GROUP BY window_kind ORDER BY window_kind")).rows,
      [{ window_kind: 'day', requests: 5, tokens: 500 }, { window_kind: 'minute', requests: 5, tokens: 500 }],
      'a refused request is counted in neither window');
      assert.equal(await isRepositoryProviderDayUsed('by-requests', 5), true);
    });

    await t.test('a real quota transaction with a lost BEGIN acknowledgement is never returned to the pool', { timeout: 15_000 }, async () => {
      const { reserveRepositoryProviderRequest } = await import('./ai/repository-provider-budget.ts');
      // The isolated new-installation schema is already created above. One real
      // connection lets us check that the next borrower cannot inherit its transaction.
      const dedicated = new Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 5_000 });
      const original = new Error('fixture lost BEGIN acknowledgement');
      let originalPid: number | undefined;
      let beginCount = 0;
      try {
        const adapter = {
          async connect() {
            const client = await dedicated.connect();
            originalPid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
            return {
              async query(sql: string, values?: unknown[]) {
                const result = await client.query(sql, values);
                if (sql === 'BEGIN') {
                  beginCount += 1;
                  // BEGIN succeeded on the server, but its acknowledgement was lost
                  // before the reservation code can mark the transaction active.
                  throw original;
                }
                return result;
              },
              release(discard?: boolean) { client.release(discard); },
            };
          },
        };
        await assert.rejects(reserveRepositoryProviderRequest({
          providerId: 'fixture-lost-begin', inputTokenUpperBound: 50,
          limits: { requestsPerMinute: 2, requestsPerDay: 2, maxTokensPerDay: 200, maxInputTokens: 100, maxOutputTokens: 50 },
          pool: adapter,
        }), error => error === original);
        assert.equal(beginCount, 1);
        const { rows } = await dedicated.query('SELECT pg_backend_pid() AS pid');
        assert.ok(originalPid);
        assert.notEqual(rows[0].pid, originalPid, 'an uncertain transaction must not be reissued');
        const count = await dedicated.query("SELECT COUNT(*)::int AS count FROM glorifier_repository_provider_usage WHERE provider_id = 'fixture-lost-begin'");
        assert.equal(count.rows[0].count, 0, 'no reservation or replay was recorded');
      } finally {
        await dedicated.end();
      }
    });

    await t.test('a recorded outcome can be disputed', async () => {
      const { disputeOutcome, recordVerifiedOutcome } = await import('./verified-outcomes.ts');
      const outcome = await recordVerifiedOutcome({
        opportunityRef: 'opportunity-1', observedWhat: {}, opportunityWhat: {}, actionWhat: {},
      });
      const disputed = await disputeOutcome(outcome.id, 'amount does not match', 'reviewer-1');
      assert.equal(disputed.disputed, true);
      assert.deepEqual(disputed.verificationBasis, { reason: 'amount does not match', actor: 'reviewer-1' });
    });


  } finally {
    await getPostgresPool().end();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    await adminPool!.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  }
});

// Separate operating-system processes share the disposable PostgreSQL control row.
// Only the timer clock is manual; real control writes/reads and cycle persistence run.
test('PostgreSQL miner workers observe durable peer pause before the next scheduled observation', { timeout: 20_000 }, async t => {
  const url = new URL(process.env.AGENT_STATE_TEST_DATABASE_URL!);
  // The validated loopback fixture may authenticate via PGUSER rather than
  // a username in its URL. Bind the child to the already authenticated test
  // role without forwarding the parent's provider or production environment.
  if (!url.username) {
    const { rows: [identity] } = await pool!.query('SELECT current_user AS fixture_user');
    assert.ok(typeof identity?.fixture_user === 'string' && identity.fixture_user.length > 0, 'disposable fixture user required');
    url.username = identity.fixture_user;
  }
  url.searchParams.set('options', '-c search_path=' + schemaName);
  const program = `
    import { initializeAgentMinerState } from './src/lib/agent-miner-state.ts';
    import { getPostgresPool } from './src/lib/db/postgres.ts';
    import * as miner from './src/lib/agent-miner.ts';
    let tick;
    globalThis.setInterval = callback => { tick = callback; return {}; };
    await initializeAgentMinerState();
    await miner.restoreAgentMinerState();
    await miner.startAgentMinerDaemon();
    const snapshot = () => { const { status, mode, cyclesCompleted } = miner.getAgentMinerSnapshot(); return { status, mode, cyclesCompleted }; };
    process.send(snapshot());
    process.on('message', async message => {
      try {
        if (message === 'start') await miner.setAgentMinerRunning(true);
        else if (message === 'pause') await miner.setAgentMinerRunning(false);
        else if (message === 'tick') await tick();
        else if (message === 'compute-off') await miner.setComputeWorkerAuthorization(false);
        else throw new Error('unexpected test command');
        process.send(snapshot());
      } catch (error) { process.send({ error: String(error) }); }
    });
    process.on('disconnect', async () => { await getPostgresPool().end(); process.exit(0); });
  `;
  type Snapshot = { status: string; mode: string; cyclesCompleted: number; error?: string };
  const launch = async () => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', program], {
      env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: url.toString(), AGENT_MINER_DAEMON: 'true' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    t.after(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(3_000) });
      if (child.connected) child.disconnect();
      try { await exited; } catch { child.kill('SIGKILL'); }
    });
    const read = async (message?: string) => {
      assert.equal(child.exitCode, null, 'fixture worker exited before sending a snapshot');
      assert.equal(child.signalCode, null, 'fixture worker was terminated before sending a snapshot');
      const completed = new AbortController();
      const signal = AbortSignal.any([completed.signal, AbortSignal.timeout(5_000)]);
      const received = once(child, 'message', { signal }) as Promise<[Snapshot]>;
      const exited = once(child, 'exit', { signal }).then(([code]) => {
        throw new Error(`Fixture worker exited before sending a snapshot (code ${code})`);
      });
      try {
        if (message) child.send(message);
        const [snapshot] = await Promise.race([received, exited]);
        assert.equal(snapshot.error, undefined);
        return snapshot;
      } finally { completed.abort(); }
    };
    return { initial: await read(), read, pid: child.pid };
  };
  const first = await launch();
  assert.equal((await first.read('start')).status, 'RUNNING');
  const second = await launch();
  assert.notEqual(first.pid, second.pid);
  const baseline = second.initial.cyclesCompleted;
  assert.equal((await first.read('pause')).status, 'PAUSED');
  await second.read('compute-off');
  const persisted = await pool!.query("SELECT status FROM agent_miner_state WHERE id='default'");
  assert.equal(persisted.rows[0].status, 'PAUSED_BY_OWNER');
  assert.deepEqual(await second.read('tick'), { status: 'PAUSED', mode: 'intelligence', cyclesCompleted: baseline });
  assert.equal((await first.read('start')).status, 'RUNNING');
  const resumed = await second.read('tick');
  assert.equal(resumed.cyclesCompleted, baseline + 1);
  assert.ok(['RUNNING','DEGRADED'].includes(resumed.status));
  await first.read('pause');
});

// Two processes that start together on an empty database, as after a restore into a new one.
// Each runs every module's schema setup several times at once, the way first requests do.
test('every schema setup survives concurrent first use and never waits on a table lock again', { timeout: 60_000 }, async t => {
  const database = 'glorifier_setup_test_' + randomUUID().replace(/-/g, '');
  const url = new URL(process.env.AGENT_STATE_TEST_DATABASE_URL!);
  url.username ||= (await adminPool!.query('SELECT current_user AS name')).rows[0].name;
  url.pathname = '/' + database;
  await adminPool!.query(`CREATE DATABASE ${database}`);
  t.after(() => adminPool!.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`));
  const program = `
    import { readdirSync, readFileSync } from 'node:fs';
    import { getPostgresPool } from './src/lib/db/postgres.ts';
    const setups = [];
    for (const file of readdirSync('src/lib', { recursive: true })) {
      // The A2A runtime keeps its own once-per-process guard.
      if (!file.endsWith('.ts') || /\\.test\\.|fixture|worker|a2a-runtime/.test(file)) continue;
      if (!/CREATE TABLE IF NOT EXISTS/.test(readFileSync('src/lib/' + file, 'utf8'))) continue;
      for (const [name, setup] of Object.entries(await import('./src/lib/' + file))) {
        if (/^initialize/.test(name) && typeof setup === 'function' && setup.length === 0) setups.push([name, setup]);
      }
    }
    process.send(setups.length);
    process.on('message', async step => {
      const failures = [];
      for (const [name, setup] of setups) {
        const deadline = new Promise((_, reject) => { if (step === 'locked') setTimeout(reject, 3_000, new Error('waited on a lock')); });
        const results = await Promise.allSettled(Array.from({ length: 4 }, () => Promise.race([setup(), deadline])));
        for (const { reason } of results.filter(result => result.status === 'rejected')) failures.push(name + ': ' + (reason?.message ?? reason));
      }
      process.send([...new Set(failures)]);
    });
    process.on('disconnect', async () => { await getPostgresPool().end(); process.exit(0); });
  `;
  const children = [1, 2].map(() => spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', program], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: url.toString() },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  }));
  t.after(() => { for (const child of children) child.kill('SIGKILL'); });
  const answers = () => Promise.all(children.map(async child =>
    (await once(child, 'message', { signal: AbortSignal.timeout(30_000) }))[0]));
  const run = (step: string) => { const pending = answers(); for (const child of children) child.send(step); return pending; };

  const [found] = await answers();
  assert.ok(found > 40, `the modules' setups were found (${found})`);
  assert.deepEqual(await run('first use'), [[], []]);

  // An open write holds the lock that CREATE INDEX needs, and conflicts with ALTER TABLE as well.
  const writer = new Client({ connectionString: url.toString() });
  await writer.connect();
  try {
    const { rows } = await writer.query("SELECT quote_ident(relname) AS name FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace");
    await writer.query('BEGIN');
    await writer.query(`LOCK TABLE ${rows.map(row => row.name).join(', ')} IN ROW EXCLUSIVE MODE`);
    assert.deepEqual(await run('locked'), [[], []]);
  } finally { await writer.end(); }
});

test('asset seeds commit atomically across fresh processes and refuse a conflicting canonical identity', { timeout: 45_000 }, async t => {
  const database = 'glorifier_asset_seed_test_' + randomUUID().replace(/-/g, '');
  const url = new URL(process.env.AGENT_STATE_TEST_DATABASE_URL!);
  url.username ||= (await adminPool!.query('SELECT current_user AS name')).rows[0].name;
  url.pathname = '/' + database;
  await adminPool!.query(`CREATE DATABASE ${database}`);
  // The assertions use serial queries. Client.end waits for the actual connection
  // close; Pool.end can resolve before an idle client closes, allowing the
  // fixture's forced drop to interrupt that socket and emit a late pool error.
  const db = new Client({ connectionString: url.toString() });
  const children: ReturnType<typeof spawn>[] = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    await db.end();
    await adminPool!.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  });
  await db.connect();
  const program = `
    import { initializeConnectionRegistry } from './src/lib/connection-registry.ts';
    import { initializeAssetRegistry } from './src/lib/asset-registry.ts';
    import { getPostgresPool } from './src/lib/db/postgres.ts';
    let result;
    try {
      await initializeConnectionRegistry();
      await initializeAssetRegistry();
      result = 'ok';
    } catch (error) {
      result = error?.code ?? 'unknown';
    } finally {
      await getPostgresPool().end();
    }
    process.send(result, () => process.disconnect());
  `;
  const runWorker = async (source: string) => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', source], {
      env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: url.toString() },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.push(child);
    // Close follows exit and IPC shutdown. A crash must not leave us waiting for a message.
    let result: unknown;
    child.once('message', message => { result = message; });
    const [code, signal] = await once(child, 'close', { signal: AbortSignal.timeout(15_000) });
    assert.equal(code, 0, `Asset seed worker failed (${signal ?? 'code ' + code})`);
    assert.notEqual(result, undefined, 'Asset seed worker exited without a result');
    return result;
  };

  await assert.rejects(runWorker('process.exit(17)'), /Asset seed worker failed \(code 17\)/);
  const initialize = () => runWorker(program);
  assert.deepEqual(await Promise.all([initialize(), initialize()]), ['ok', 'ok']);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM canonical_asset_registry')).rows[0].count, 3);
  assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM canonical_asset_deployments')).rows[0].count, 5);

  // Deliberately inject a contradiction into the disposable database. A restart
  // must refuse the conflicting identity, not suppress the unique-key error, and
  // roll back preceding GLR seed updates. No production data is used.
  await db.query("UPDATE canonical_asset_deployments SET deployment_id='fixture-conflicting-id' WHERE deployment_id='glorifier-erc1155-ethereum-mainnet'");
  await db.query("UPDATE canonical_asset_registry SET canonical_metadata=JSONB_BUILD_OBJECT('fixture', true) WHERE asset_id='glr'");
  assert.equal(await initialize(), '23505');
  const metadata = await db.query("SELECT canonical_metadata FROM canonical_asset_registry WHERE asset_id='glr'");
  assert.deepEqual(metadata.rows[0].canonical_metadata, { fixture: true });
  const identity = await db.query("SELECT deployment_id FROM canonical_asset_deployments WHERE asset_id='glorifier-erc1155'");
  assert.deepEqual(identity.rows, [{ deployment_id: 'fixture-conflicting-id' }]);
});

test('the setup timeout covers waiting for another process to release the advisory lock', async () => {
  const { applySchema } = await import('./db/schema-setup.ts');
  // Bound even a broken implementation, with a different error (57014) if lock_timeout was ineffective.
  const contender = new Pool({
    connectionString: process.env.AGENT_STATE_TEST_DATABASE_URL,
    options: '-c search_path=' + schemaName,
    statement_timeout: 12_000,
  });
  const holder = await pool!.connect();
  try {
    await holder.query('BEGIN');
    await holder.query("SELECT pg_advisory_xact_lock(hashtext('glorifier_schema_setup')::bigint)");
    await assert.rejects(applySchema(contender, 'SELECT 1;'), { code: '55P03' });
  } finally {
    holder.release(true);
    await contender.end();
  }
});

test('a schema setup that failed runs again, and one that succeeded does not', async t => {
  const { applySchema, forgetAppliedSchema } = await import('./db/schema-setup.ts');
  const statements = 'CREATE TABLE IF NOT EXISTS setup_probe (id INT); CREATE INDEX IF NOT EXISTS setup_probe_idx ON setup_probe(id);';
  await pool!.query('CREATE TABLE setup_probe (id INT)');
  const writer = await pool!.connect();
  t.after(() => writer.release());
  await writer.query('BEGIN');
  await writer.query('INSERT INTO setup_probe VALUES (1)');
  await assert.rejects(applySchema(pool!, statements), { code: '55P03' }, 'a busy table fails the setup instead of holding up every later write');
  await writer.query('COMMIT');
  await Promise.all([applySchema(pool!, statements), applySchema(pool!, statements)]);
  const indexExists = async () => (await pool!.query("SELECT to_regclass('setup_probe_idx') IS NOT NULL AS present")).rows[0].present;
  assert.equal(await indexExists(), true, 'retry created the previously blocked index');
  await pool!.query('DROP TABLE setup_probe');
  await applySchema(pool!, statements);
  assert.equal((await pool!.query("SELECT to_regclass('setup_probe') AS name")).rows[0].name, null, 'cached setup leaves the table absent');
  forgetAppliedSchema(pool!);
  await applySchema(pool!, statements);
  assert.equal(await indexExists(), true, 'explicit invalidation reruns the schema');
});
