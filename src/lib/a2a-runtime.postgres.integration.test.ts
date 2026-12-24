import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { AmbiguousProviderExecutionError } from './ai/completion.ts';
import { getPostgresPool } from './db/postgres.ts';
import {
  A2AIdempotencyConflictError,
  createA2ATask,
  createA2ATaskForProtocol,
  executeA2ATask,
  getA2ATaskForRequesterProtocol,
  getA2ATaskForIdempotencyKeyForProtocol,
  initializeA2ARuntime,
} from './a2a-runtime.ts';
import { initializeAIWebNetwork, synchronizeAIWebNetwork } from './ai-web-network.ts';
import {
  AUTOPILOT_ANALYSIS_REQUESTER, autopilotAnalysisIdempotencyKey, claimAutopilotMissionStep,
  claimNextAutopilotMission, createAutopilotMission, getAutopilotMissionStore,
  initializeAutopilotMissionControl, recordAutopilotMissionFailure, recordAutopilotMissionPlan,
  recoverAutopilotMissionsWithSafeRetry,
} from './autopilot-mission-control.ts';
import { initializeModelNetwork } from './model-network.ts';

let originalDatabaseUrl: string | undefined;
let originalNodeEnv: string | undefined;
let configured = false;
const owners = new Set<string>();
const missionIds = new Set<string>();
const analysisTaskIds = new Set<string>();
const newOwner = () => {
  const owner = 'a2a-pg-idem-' + randomUUID();
  owners.add(owner);
  return owner;
};

before(async () => {
  const connectionString = process.env.A2A_TEST_DATABASE_URL;
  originalDatabaseUrl = process.env.DATABASE_URL;
  originalNodeEnv = process.env.NODE_ENV;

  if (!connectionString) {
    throw new Error('A2A_TEST_DATABASE_URL is required; refusing to use DATABASE_URL.');
  }
  if (connectionString === originalDatabaseUrl) {
    throw new Error('A2A_TEST_DATABASE_URL must be separate from DATABASE_URL.');
  }

  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.pathname !== '/glorifier_test' || url.search || url.hash) {
    throw new Error('A2A integration tests require the isolated loopback glorifier_test database.');
  }

  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = connectionString;
  configured = true;

  const pool = getPostgresPool();
  // Recovery scans the whole mission table. Refuse other data even on loopback.
  for (const table of ['a2a_tasks', 'a2a_handoffs', 'glorifier_autopilot_missions', 'glorifier_ai_web_edges', 'glorifier_ai_web_nodes', 'glorifier_ai_web_sync_runs'] as const) {
    const located = await pool.query('SELECT to_regclass($1) AS relation', [table]);
    if (located.rows[0]?.relation !== null) {
      const any = await pool.query(`SELECT EXISTS (SELECT 1 FROM ${table}) AS present`);
      assert.equal(any.rows[0]?.present, false, 'A2A acceptance requires empty task, handoff, mission and network tables.');
    }
  }
  // Create the pre-idempotency schema to exercise the additive upgrade path,
  // not only the CREATE TABLE path used by a fresh install.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS a2a_tasks (
      id TEXT PRIMARY KEY,
      parent_task_id TEXT,
      requester_agent_id TEXT NOT NULL,
      target_agent_id TEXT,
      capability TEXT NOT NULL,
      objective TEXT NOT NULL,
      input JSONB,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      result JSONB,
      error TEXT,
      evidence_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await initializeA2ARuntime();
});

after(async () => {
  if (configured) {
    try {
      const pool = getPostgresPool();
      for (const id of analysisTaskIds) {
        await pool.query('DELETE FROM a2a_handoffs WHERE task_id = $1', [id]);
        await pool.query('DELETE FROM a2a_tasks WHERE id = $1 AND requester_agent_id = $2', [id, AUTOPILOT_ANALYSIS_REQUESTER]);
      }
      for (const id of missionIds) {
        await pool.query('DELETE FROM glorifier_autopilot_missions WHERE id = $1', [id]);
      }
      for (const owner of owners) {
        await pool.query(
          'DELETE FROM a2a_handoffs WHERE task_id IN (SELECT id FROM a2a_tasks WHERE requester_agent_id = $1)',
          [owner],
        );
        await pool.query('DELETE FROM a2a_tasks WHERE requester_agent_id = $1', [owner]);
      }
      await pool.end();
    } finally {
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  }
});

test('PostgreSQL migrates A2A idempotency and atomically deduplicates concurrent messages', async () => {
  const pool = getPostgresPool();
  const columns = await pool.query(`
    SELECT column_name
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'a2a_tasks'
  `);
  const columnNames = new Set(columns.rows.map((row) => String(row.column_name)));
  assert.ok(columnNames.has('idempotency_key'), 'legacy task tables gain the idempotency key column');
  assert.ok(columnNames.has('idempotency_hash'), 'legacy task tables gain the payload fingerprint column');

  const index = await pool.query(`
    SELECT indexdef
      FROM pg_indexes
     WHERE schemaname = current_schema()
       AND indexname = 'idx_a2a_tasks_requester_idempotency'
  `);
  assert.equal(index.rows.length, 1, 'requester-scoped partial unique index must be installed');
  assert.match(String(index.rows[0].indexdef), /UNIQUE INDEX/i);
  assert.match(String(index.rows[0].indexdef), /requester_agent_id, idempotency_key/i);
  assert.match(String(index.rows[0].indexdef), /idempotency_key IS NOT NULL/i);

  const requesterAgentId = newOwner();
  const base = {
    requesterAgentId,
    capability: 'research',
    objective: 'Verify durable A2A retry handling',
    idempotencyKey: 'message-' + randomUUID(),
  };
  const tasks = await Promise.all(Array.from({ length: 12 }, (_, indexValue) =>
    createA2ATaskForProtocol({
      ...base,
      input: indexValue % 2 === 0
        ? { nested: { z: 2, a: 1 }, labels: ['same', 'payload'] }
        : { labels: ['same', 'payload'], nested: { a: 1, z: 2 } },
    }),
  ));

  assert.equal(new Set(tasks.map((task) => task.id)).size, 1,
    'simultaneous exact retries must converge on one durable task');
  const count = await pool.query(
    'SELECT COUNT(*)::int AS count FROM a2a_tasks WHERE requester_agent_id = $1 AND idempotency_key = $2',
    [requesterAgentId, base.idempotencyKey],
  );
  assert.equal(Number(count.rows[0].count), 1, 'the database must contain only one row for the requester/key pair');
  const replayLookup = await getA2ATaskForIdempotencyKeyForProtocol(requesterAgentId, base.idempotencyKey);
  assert.equal(replayLookup?.id, tasks[0].id, 'the durable requester/key lookup returns the original task');
  const foreignLookup = await getA2ATaskForIdempotencyKeyForProtocol(
    'a2a-pg-idem-foreign-' + randomUUID(),
    base.idempotencyKey,
  );
  assert.equal(foreignLookup, null, "a replay key must not reveal another requester's task");

  await assert.rejects(
    createA2ATaskForProtocol({ ...base, objective: 'Different content for the same messageId' }),
    (error) => error instanceof A2AIdempotencyConflictError,
    'different content for a used requester key must be rejected by the durable path',
  );

  const otherRequester = await createA2ATaskForProtocol({
    ...base,
    requesterAgentId: newOwner(),
  });
  assert.notEqual(otherRequester.id, tasks[0].id,
    'the same messageId remains independent across authenticated requesters');
});


async function withFixtureSigning(operation: () => Promise<void>) {
  const original = process.env.GLORIFIER_A2A_SIGNING_SECRET;
  process.env.GLORIFIER_A2A_SIGNING_SECRET = 'isolated-postgres-a2a-fixture';
  try { await operation(); }
  finally {
    if (original === undefined) delete process.env.GLORIFIER_A2A_SIGNING_SECRET;
    else process.env.GLORIFIER_A2A_SIGNING_SECRET = original;
  }
}

test('PostgreSQL admits one concurrent dispatch and does not reclaim a quarantined task', { timeout: 10_000 }, async () => {
  await withFixtureSigning(async () => {
    const owner = newOwner();
    const task = await createA2ATaskForProtocol({ requesterAgentId: owner, capability: 'research', objective: 'fixture; no inference' });
    const stale = structuredClone(task);
    let dispatches = 0;
    const run = async () => { ++dispatches; throw new AmbiguousProviderExecutionError(); };
    const results = await Promise.all([executeA2ATask(task, run), executeA2ATask(structuredClone(stale), run)]);
    assert.ok(results.some(result => result.status === 'blocked'));
    const readback = await getA2ATaskForRequesterProtocol(task.id, owner);
    assert.equal(readback?.status, 'blocked');
    assert.equal(readback?.attempts, 1);
    assert.equal((await executeA2ATask(stale, run)).status, 'blocked');
    await assert.rejects(() => executeA2ATask({ ...stale, requesterAgentId: 'wrong-fixture-owner' }, run), /requester/);
    assert.equal(dispatches, 1);
  });
});

test('PostgreSQL blocks an older receipt after an isolated fixture advances the attempt', { timeout: 10_000 }, async () => {
  await withFixtureSigning(async () => {
    const owner = newOwner();
    const task = await createA2ATaskForProtocol({ requesterAgentId: owner, capability: 'research', objective: 'fixture; no inference' });
    await assert.rejects(() => executeA2ATask(task, async () => {
      const changed = await getPostgresPool().query(
        "UPDATE a2a_tasks SET attempts = 2 WHERE id = $1 AND requester_agent_id = $2 AND status = 'running' AND attempts = 1 RETURNING id",
        [task.id, owner],
      );
      assert.equal(changed.rows.length, 1);
      return { text: 'stale synthetic receipt', model: 'fixture' };
    }), /transition fence/);
    const readback = await getA2ATaskForRequesterProtocol(task.id, owner);
    assert.equal(readback?.status, 'running');
    assert.equal(readback?.attempts, 2);
    assert.equal(readback?.evidenceId, undefined);
  });
});


test('PostgreSQL retry reservation clears the previous attempt error before dispatch', { timeout: 10_000 }, async () => {
  await withFixtureSigning(async () => {
    const owner = newOwner();
    const task = await createA2ATaskForProtocol({ requesterAgentId: owner, capability: 'research', objective: 'fixture; no inference', maxAttempts: 2 });
    const observed: unknown[] = [];
    const result = await executeA2ATask(task, async () => {
      const row = await getPostgresPool().query('SELECT status, attempts, error FROM a2a_tasks WHERE id = $1', [task.id]);
      observed.push({ ...row.rows[0] });
      if (observed.length === 1) throw new Error('synthetic first failure');
      return { text: 'synthetic receipt', model: 'fixture' };
    });
    assert.deepEqual(observed, [
      { status: 'running', attempts: 1, error: null },
      { status: 'running', attempts: 2, error: null },
    ]);
    assert.equal(result.status, 'completed');
  });
});

test('PostgreSQL restart quarantines an expired mission lease without replaying its running analysis', { timeout: 15_000 }, async () => {
  await initializeAutopilotMissionControl();
  const store = getAutopilotMissionStore();
  assert.ok(store);
  const worker = 'restart-fixture-worker';
  const mission = await createAutopilotMission(store, {
    requester: newOwner(), idempotencyKey: randomUUID(), objective: 'restart fixture mission',
    now: '2025-01-01T08:00:00.000Z',
  });
  missionIds.add(mission.id);
  const claimed = await claimNextAutopilotMission(store, worker, 300_000, '2025-01-01T08:01:00.000Z');
  assert.ok(claimed && claimed.id === mission.id);
  const planned = await recordAutopilotMissionPlan(store, mission.id, claimed.version, worker, [{
    id: 'repo', capability: 'github.get_repository', objective: 'fixture; no GitHub request',
    effect: 'read-only', toolArguments: {},
  }], '2025-01-01T08:02:00.000Z');
  const claimedStep = await claimAutopilotMissionStep(store, planned.id, 'repo', worker, undefined, '2025-01-01T08:03:00.000Z');
  assert.ok(claimedStep.claimed);
  const step = claimedStep.mission.steps[0];
  const task = await createA2ATaskForProtocol({
    requesterAgentId: AUTOPILOT_ANALYSIS_REQUESTER, capability: 'research',
    idempotencyKey: autopilotAnalysisIdempotencyKey(step.idempotencyKey, 1),
    objective: 'restart fixture; no provider',
  });
  analysisTaskIds.add(task.id);
  const child = (phase: 'exit' | 'readback') => spawnSync(
    process.execPath,
    ['--import', 'tsx/esm', '--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { executeA2ATask } from './src/lib/a2a-runtime.ts';
      import { getPostgresPool } from './src/lib/db/postgres.ts';
      import { getAutopilotMissionStore, initializeAutopilotMissionControl, claimNextAutopilotMission } from './src/lib/autopilot-mission-control.ts';
      const { task, phase, missionId } = JSON.parse(readFileSync(0, 'utf8'));
      try {
        let missionStatus = null;
        let nextClaim = null;
        if (phase === 'readback') {
          await initializeAutopilotMissionControl();
          const store = getAutopilotMissionStore();
          missionStatus = (await store.get(missionId))?.status;
          nextClaim = (await claimNextAutopilotMission(store, 'restart-fixture-worker-2', 300_000))?.id ?? null;
        }
        const result = await executeA2ATask(task, async () => {
          process.exit(phase === 'exit' ? 73 : 74);
        });
        process.stdout.write(JSON.stringify({ status: result.status, attempts: result.attempts, missionStatus, nextClaim }));
      } finally { await getPostgresPool().end(); }
    `],
    {
      cwd: new URL('../../', import.meta.url),
      env: {
        PATH: process.env.PATH, NODE_ENV: 'test', PGUSER: process.env.PGUSER,
        DATABASE_URL: process.env.DATABASE_URL,
        GLORIFIER_A2A_SIGNING_SECRET: 'isolated-postgres-restart-fixture',
      },
      input: JSON.stringify({ task, phase, missionId: mission.id }), encoding: 'utf8',
      timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024,
    },
  );
  const interrupted = child('exit');
  assert.ifError(interrupted.error);
  assert.equal(interrupted.status, 73, interrupted.stderr);
  const recovered = child('readback');
  assert.ifError(recovered.error);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout), {
    status: 'running', attempts: 1, missionStatus: 'reconciliation-required', nextClaim: null,
  });
  const readback = await getA2ATaskForRequesterProtocol(task.id, task.requesterAgentId);
  assert.equal(readback?.evidenceId, undefined);
});

test('PostgreSQL rejects a delayed legacy queued insert after the task has been quarantined', { timeout: 10_000 }, async (t) => {
  await withFixtureSigning(async () => {
    const pool = getPostgresPool();
    const original = pool.query.bind(pool);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let delayed: Promise<unknown> | undefined;
    let attempts = 0;
    const owner = newOwner();
    const hook = t.mock.method(pool, 'query', (sql: string, values: unknown[] = []) => {
      if (sql.startsWith('INSERT INTO a2a_tasks(') && values[2] === owner && !delayed) {
        // Hold only the real legacy creator's first INSERT. The fallback
        // creation and all claims/receipts still run on real PostgreSQL.
        delayed = gate.then(() => original(sql, values));
        return delayed;
      }
      return original(sql, values);
    });
    try {
      const task = createA2ATask({ requesterAgentId: owner, capability: 'research', objective: 'legacy delayed insert fixture' });
      const stale = structuredClone(task);
      assert.ok(delayed);
      const blocked = await executeA2ATask(task, async () => {
        ++attempts; throw new AmbiguousProviderExecutionError();
      });
      assert.equal(blocked.status, 'blocked');
      const before = await getA2ATaskForRequesterProtocol(task.id, owner);
      assert.equal(before?.attempts, 1);
      release();
      await delayed;
      const after = await getA2ATaskForRequesterProtocol(task.id, owner);
      assert.deepEqual(after, before, 'legacy insert must leave quarantined state and receipt metadata intact');
      assert.equal((await executeA2ATask(stale, async () => {
        ++attempts; throw new Error('quarantined task must not dispatch');
      })).status, 'blocked');
      assert.equal(attempts, 1);
    } finally {
      release();
      hook.mock.restore();
      if (delayed) await delayed;
    }
  });
});

test('PostgreSQL recovery reaches an interrupted mission behind 100 newer missions', { timeout: 20_000 }, async () => {
  await initializeAutopilotMissionControl();
  const store = getAutopilotMissionStore();
  assert.ok(store);
  const worker = 'recovery-fixture-worker';
  const requester = newOwner();
  const interrupted = await createAutopilotMission(store, {
    requester, idempotencyKey: randomUUID(), objective: 'interrupted read-only fixture mission',
    now: '2025-02-01T08:00:00.000Z',
  });
  missionIds.add(interrupted.id);
  const claimed = await claimNextAutopilotMission(store, worker, 600_000, '2025-02-01T08:01:00.000Z');
  assert.equal(claimed?.id, interrupted.id);
  await recordAutopilotMissionPlan(store, interrupted.id, claimed!.version, worker, [{
    id: 'repo', capability: 'github.get_repository', objective: 'fixture; no GitHub request',
    effect: 'read-only', toolArguments: {},
  }], '2025-02-01T08:02:00.000Z');
  await claimAutopilotMissionStep(store, interrupted.id, 'repo', worker, undefined, '2025-02-01T08:03:00.000Z');
  await recordAutopilotMissionFailure(store, interrupted.id, worker, new Error('fixture interruption'), '2025-02-01T08:04:00.000Z');
  assert.equal((await store.get(interrupted.id))?.status, 'reconciliation-required');

  for (let index = 0; index < 100; index += 1) {
    const newer = await createAutopilotMission(store, {
      requester, idempotencyKey: randomUUID(), objective: 'newer queued fixture mission',
      nextRunAt: '2099-01-01T00:00:00.000Z', now: '2025-02-02T08:00:00.000Z',
    });
    missionIds.add(newer.id);
  }

  await recoverAutopilotMissionsWithSafeRetry(store, '2025-02-03T08:00:00.000Z', async () => null);
  assert.equal((await store.get(interrupted.id))?.status, 'queued', 'the bounded read-only retry was scheduled');
});

test('PostgreSQL fairly rotates a bounded batch past 100 nonretryable quarantines', { timeout: 20_000 }, async () => {
  await initializeAutopilotMissionControl();
  const store = getAutopilotMissionStore();
  assert.ok(store?.listReconciliationRequired);
  const requester = newOwner();
  const quarantinedIds: string[] = [];
  for (let i = 0; i < 101; i += 1) {
    const retryable = i === 100;
    const now = retryable ? '2025-03-02T08:00:00.000Z' : '2025-03-01T08:00:00.000Z';
    const mission = await createAutopilotMission(store, {
      requester, idempotencyKey: randomUUID(), objective: 'isolated reconciliation fixture', now,
    });
    missionIds.add(mission.id);
    quarantinedIds.push(mission.id);
    assert.ok(await store.save({
      ...mission,
      status: 'reconciliation-required',
      steps: [{
        id: 'fixture', capability: retryable ? 'github.get_repository' : 'github.create_pull_request',
        objective: 'fixture only; no external execution', effect: retryable ? 'read-only' : 'irreversible',
        status: 'reconciliation-required', attemptCount: 1, idempotencyKey: randomUUID(), evidenceRefs: [],
      }],
    }, mission.version));
  }
  const pool = getPostgresPool();
  const safeId = quarantinedIds.at(-1)!;
  // A clock-skewed ordering column must not strand never-scanned missions.
  await pool.query("UPDATE glorifier_autopilot_missions SET updated_at = '2099-01-01' WHERE id=$1", [safeId]);
  const unsafeBefore = await store.get(quarantinedIds[0]);
  const first = await recoverAutopilotMissionsWithSafeRetry(store, '2025-03-03T08:00:00.000Z', async () => null);
  assert.deepEqual(first, { quarantined: 0, requeued: 0 });
  assert.equal((await store.get(safeId))?.status, 'reconciliation-required');
  const scanned = await pool.query(
    'SELECT COUNT(*)::int AS count FROM glorifier_autopilot_missions WHERE requester = $1 AND reconciliation_scan_at IS NOT NULL',
    [requester],
  );
  assert.equal(scanned.rows[0].count, 100);
  // Re-initialization creates a fresh store instance; scheduling metadata lives
  // in PostgreSQL, not a process-local cursor. Recovery itself calls no provider.
  await initializeAutopilotMissionControl();
  assert.equal((await getAutopilotMissionStore()?.get(safeId))?.status, 'queued');
  assert.deepEqual(await store.get(quarantinedIds[0]), unsafeBefore, 'scan did not alter quarantined evidence or version');
  const unsafe = await pool.query(
    "SELECT COUNT(*)::int AS count FROM glorifier_autopilot_missions WHERE requester = $1 AND status = 'reconciliation-required'",
    [requester],
  );
  assert.equal(unsafe.rows[0].count, 100);
});

test('PostgreSQL refreshes AI Web Network links on every sync, including links without a capability', { timeout: 60_000 }, async () => {
  const pool = getPostgresPool();
  const links = async () => (await pool.query(`
    SELECT id, capability, observed_at FROM glorifier_ai_web_edges ORDER BY id
  `)).rows as Array<{ id: string; capability: string | null; observed_at: Date }>;
  await initializeModelNetwork();
  await initializeAIWebNetwork();
  // Listing agents seeds the connection registry. Refuse preexisting data in every
  // registry the sync can read or change, not only in the three network tables.
  const fixtureTables = [
    'glorifier_ai_web_edges', 'glorifier_ai_web_nodes', 'glorifier_ai_web_sync_runs',
    'glorifier_model_network_nodes', 'glorifier_registered_agents',
    'connection_registry', 'connection_events', 'connection_approvals',
  ];
  for (const table of fixtureTables) {
    const located = await pool.query('SELECT to_regclass($1) AS relation', [table]);
    if (located.rows[0]?.relation !== null) {
      assert.equal((await pool.query(`SELECT EXISTS (SELECT 1 FROM ${table}) AS present`)).rows[0]?.present, false);
    }
  }
  const actor = 'postgres-fixture-' + randomUUID();
  try {
    await synchronizeAIWebNetwork(actor);
    const first = await links();
    assert.ok(first.some((link) => link.capability === null), 'the fixture covers links without a capability');

    // Backdate fixture rows, not the process clock. This makes the refresh assertion
    // deterministic even if both calls share a millisecond.
    await pool.query("UPDATE glorifier_ai_web_edges SET observed_at = '2000-01-01T00:00:00Z' WHERE id = ANY($1::text[])", [first.map(link => link.id)]);
    const again = await synchronizeAIWebNetwork(actor);
    const second = await links();
    assert.equal(again.ok, true);
    assert.deepEqual(second.map((link) => link.id), first.map((link) => link.id), 'links are updated, not duplicated');
    assert.ok(second.every(link => link.observed_at.toISOString() === again.observedAt), 'every link was refreshed to the exact second sync timestamp');

    // More links than fit in one statement, from two writers at once: neither may deadlock,
    // and a capability listed twice with different casing must not reject its whole batch.
    await pool.query(`
      INSERT INTO glorifier_model_network_nodes(id,provider_id,provider_name,model,capabilities,state,observed_at,evidence_refs,metadata,observation_hash)
      SELECT $1 || n, $1, 'Fixture', 'model-' || n, '["Reasoning","reasoning","code","vision"]'::jsonb, 'AVAILABLE',
             NOW() + n * INTERVAL '1 millisecond', '["fixture:probe"]'::jsonb, '{}'::jsonb, 'fixture'
      FROM generate_series(1, 600) AS n`, [actor]);
    const [one, two] = await Promise.all([synchronizeAIWebNetwork(actor), synchronizeAIWebNetwork(actor)]);
    assert.deepEqual([one.ok, two.ok, one.nodeCount], [true, true, two.nodeCount]);
    const stored = (await pool.query(`
      SELECT edge_type, capability, COUNT(*)::int AS links FROM glorifier_ai_web_edges
      WHERE from_node LIKE $1 GROUP BY 1, 2 ORDER BY 1, 2`, [`model:${actor}:%`])).rows;
    assert.deepEqual(stored, [
      { edge_type: 'capability', capability: 'code', links: 600 },
      { edge_type: 'capability', capability: 'reasoning', links: 600 },
      { edge_type: 'capability', capability: 'vision', links: 600 },
      { edge_type: 'provider', capability: null, links: 600 },
    ]);
    const sample = (await pool.query('SELECT * FROM glorifier_ai_web_nodes WHERE id = $1', [`model:${actor}:model-1`])).rows[0];
    assert.deepEqual(
      [sample.node_type, sample.name, sample.provider, sample.capabilities, sample.status, sample.protocol, sample.evidence_refs],
      ['model', 'model-1', 'Fixture', ['Reasoning', 'reasoning', 'code', 'vision'], 'AVAILABLE', null, ['fixture:probe']],
    );
    const newest = [one.observedAt, two.observedAt].sort().at(-1)!;
    assert.equal(sample.observed_at.toISOString(), newest);
    assert.ok((await links()).every(link => link.observed_at.toISOString() === newest));

    // Simulate an older in-flight observation arriving after a newer writer committed.
    // No process clock changes and every row is scoped to this isolated fixture.
    const future = '2099-01-01T00:00:00.000Z';
    const sampleId = `model:${actor}:model-1`;
    await pool.query("UPDATE glorifier_ai_web_nodes SET observed_at = $1, observation_hash = 'newer-fixture' WHERE id = $2", [future, sampleId]);
    await pool.query("UPDATE glorifier_ai_web_edges SET observed_at = $1, observation_hash = 'newer-fixture' WHERE from_node = $2", [future, sampleId]);
    await synchronizeAIWebNetwork(actor);
    const newerNode = (await pool.query('SELECT observed_at, observation_hash FROM glorifier_ai_web_nodes WHERE id = $1', [sampleId])).rows[0];
    assert.equal(newerNode.observed_at.toISOString(), future);
    assert.equal(newerNode.observation_hash, 'newer-fixture');
    const newerEdges = (await pool.query('SELECT observed_at, observation_hash FROM glorifier_ai_web_edges WHERE from_node = $1', [sampleId])).rows;
    assert.equal(newerEdges.length, 4);
    assert.ok(newerEdges.every(row => row.observed_at.toISOString() === future && row.observation_hash === 'newer-fixture'));
  } finally {
    // The entire network table was verified empty at entry, in this disposable DB.
    await pool.query('DELETE FROM glorifier_ai_web_edges WHERE id = ANY($1::text[])', [(await links()).map(link => link.id)]);
    await pool.query('DELETE FROM glorifier_ai_web_nodes WHERE id = ANY($1::text[])', [(await pool.query('SELECT id FROM glorifier_ai_web_nodes')).rows.map(node => node.id)]);
    await pool.query('DELETE FROM glorifier_model_network_nodes WHERE provider_id = $1', [actor]);
    await pool.query('DELETE FROM glorifier_ai_web_sync_runs WHERE actor = $1', [actor]);
    for (const table of ['glorifier_registered_agents', 'connection_registry']) {
      const located = await pool.query('SELECT to_regclass($1) AS relation', [table]);
      if (located.rows[0]?.relation !== null) {
        const ids = (await pool.query(`SELECT id FROM ${table}`)).rows.map(row => row.id);
        await pool.query(`DELETE FROM ${table} WHERE id = ANY($1::text[])`, [ids]);
      }
    }
    // Registry child rows have ON DELETE CASCADE; no fixture rows may leak to later suites.
    for (const table of fixtureTables) {
      const located = await pool.query('SELECT to_regclass($1) AS relation', [table]);
      if (located.rows[0]?.relation !== null) {
        assert.equal((await pool.query(`SELECT EXISTS (SELECT 1 FROM ${table}) AS present`)).rows[0]?.present, false);
      }
    }
  }
});
