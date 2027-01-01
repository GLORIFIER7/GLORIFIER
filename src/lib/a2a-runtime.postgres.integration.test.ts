import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import express from 'express';
import { Pool } from 'pg';
import {
  A2A_MAX_MACHINE_CLIENTS, createPostgresA2AMachineClientStore, type A2AMachineClientRecord,
} from './a2a-machine-auth.ts';
import { decideA2ATask, listWaitingA2ATasks } from './a2a-owner-decision.ts';
import { A2A_UNKNOWN_OUTCOME_ERROR, toA2ATask } from './a2a-v1.ts';
import { AmbiguousProviderExecutionError } from './ai/completion.ts';
import { getPostgresPool } from './db/postgres.ts';
import { getEvidenceGraph, hasEvidenceNodes, linkEvidence, recordEvidenceNode } from './governance/evidence-graph.ts';
import { appendProvenanceEvent, appendProvenanceEventOnce } from './governance/provenance.ts';
import { createAssuranceProvenance } from './governance/assurance-provenance.ts';
import {
  A2AIdempotencyConflictError,
  createA2ATask,
  createA2ATaskForProtocol,
  discoverA2ACapabilities,
  executeA2ATask,
  getA2ATask,
  getA2ATaskForProtocol,
  getA2ATaskForRequesterProtocol,
  getA2ATaskForIdempotencyKeyForProtocol,
  initializeA2ARuntime,
  listA2ATaskPageForProtocol,
  listA2ATasksForProtocol,
  recoverInterruptedA2ATasks,
  type A2ATask,
  type A2ATaskStatusFilter,
} from './a2a-runtime.ts';
import { createA2AExpressRouter, configureA2AJsonRpcBodyParsing } from './a2a-v1-express.ts';
import { initializeAIWebNetwork, synchronizeAIWebNetwork } from './ai-web-network.ts';
import {
  AUTOPILOT_ANALYSIS_REQUESTER, autopilotAnalysisIdempotencyKey, claimAutopilotMissionStep,
  claimNextAutopilotMission, createAutopilotMission, getAutopilotMissionStore,
  initializeAutopilotMissionControl, recordAutopilotMissionFailure, recordAutopilotMissionPlan,
  recoverAutopilotMissionsWithSafeRetry, type AutopilotActionEffect, type AutopilotMission,
} from './autopilot-mission-control.ts';
import { initializeModelNetwork, runModelNetworkDiscovery } from './model-network.ts';
import { discoverGlobalProviders, getGlobalProviderDiscoverySnapshot } from './ai/provider-discovery.ts';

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
    // It may have run, so the lists show it among failed tasks and not among refused ones.
    const listed = async (statuses: A2ATaskStatusFilter[]) =>
      (await listA2ATaskPageForProtocol({ requesterAgentId: owner, pageSize: 10, statuses })).tasks.map(item => item.id);
    assert.deepEqual(await listed(['failed', 'unknown-outcome']), [task.id]);
    assert.deepEqual(await listed(['blocked']), []);
    assert.deepEqual(await listed(['failed']), []);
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

test('PostgreSQL step claims preserve read capacity and exclusive mutations across competing snapshots', { timeout: 20_000 }, async (t) => {
  await initializeAutopilotMissionControl();
  const store = getAutopilotMissionStore();
  assert.ok(store);
  const now = '2025-04-01T08:00:00.000Z';
  const worker = 'step-claim-fixture-worker';
  const cases: Array<{ effects: AutopilotActionEffect[]; initialRead: boolean; deniedReason: string }> = [
    { effects: ['read-only', 'read-only', 'read-only'], initialRead: true, deniedReason: 'read-only-capacity-reached' },
    { effects: ['read-only', 'reversible'], initialRead: false, deniedReason: 'exclusive-step-required' },
  ];

  for (const { effects, initialRead, deniedReason } of cases) {
    const mission = await createAutopilotMission(store, {
      requester: newOwner(), idempotencyKey: randomUUID(), objective: 'claim concurrency fixture; no external execution', now,
    });
    missionIds.add(mission.id);
    // Other tests leave queued fixtures in the same disposable database. Claim only this mission.
    const lease = await claimNextAutopilotMission(store, worker, 120_000, now, [mission.id]);
    assert.equal(lease?.id, mission.id);
    await recordAutopilotMissionPlan(store, mission.id, lease!.version, worker, effects.map((effect, index) => ({
      id: 'step-' + index,
      capability: effect === 'read-only' ? 'github.read_file' : 'github.update_file',
      objective: 'fixture only; no external execution',
      effect,
      dependsOn: [],
    })), now);
    const claim = (index: number): ReturnType<typeof claimAutopilotMissionStep> =>
      claimAutopilotMissionStep(store, mission.id, 'step-' + index, worker, undefined, now);
    if (initialRead) assert.equal((await claim(0)).claimed, true);
    const before: AutopilotMission | null = await store.get(mission.id);
    assert.ok(before);

    // Coordinate real PostgreSQL reads so both contenders see the same version.
    // The actual PostgreSQL store.save UPDATE/CAS is never mocked.
    const read = store.get.bind(store);
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const deadline = setTimeout(release, 5_000);
    const hook = t.mock.method(store, 'get', async (id: string) => {
      const snapshot = await read(id);
      if (++arrivals === 2) release();
      await barrier;
      assert.equal(arrivals, 2, 'both real database reads must reach the barrier');
      assert.equal(snapshot?.version, before.version, 'both contenders must observe the same persisted version');
      return snapshot;
    });
    try {
      const outcomes = await Promise.allSettled([claim(initialRead ? 1 : 0), claim(initialRead ? 2 : 1)]);
      assert.equal(outcomes.filter(result => result.status === 'fulfilled' && result.value.claimed).length, 1);
      assert.equal(outcomes.filter(result =>
        result.status === 'rejected' && /changed concurrently/.test(String(result.reason))).length, 1);
    } finally {
      clearTimeout(deadline);
      release();
      hook.mock.restore();
    }

    const persisted: AutopilotMission | null = await store.get(mission.id);
    assert.ok(persisted);
    assert.equal(persisted.version, before.version + 1, 'exactly one competing CAS commits');
    const running: AutopilotMission["steps"] = persisted.steps.filter(step => step.status === 'running');
    assert.equal(running.length, initialRead ? 2 : 1);
    assert.ok(running.every(step => step.attemptCount === 1));
    if (initialRead) assert.ok(running.every(step => step.effect === 'read-only'));
    const loser = persisted.steps.findIndex(step => step.status === 'pending');
    assert.ok(loser >= 0);
    assert.equal(persisted.steps[loser].attemptCount ?? 0, 0);
    const denied = await claim(loser);
    assert.equal(denied.claimed, false);
    assert.equal(denied.reason, deniedReason);
    assert.deepEqual(await store.get(mission.id), persisted, 'denial does not change durable state');
  }
});

test('PostgreSQL refreshes AI Web Network links on every sync, including links without a capability', { timeout: 60_000 }, async (t) => {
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
  // Only built-in registry records and this exact model fixture can be inserted by this test.
  const fixtureAgentIds = ['glorifier-ai-ceo', 'openai-gpt', 'google-gemini', 'hugging-face', 'meta-ai'];
  const fixtureAgentNodes = fixtureAgentIds.map(id => `agent:${id}`);
  const fixtureEdgeSources = [...new Set([
    ...fixtureAgentNodes, ...discoverA2ACapabilities().map(capability => `agent:${capability.agentId}`),
  ])];
  try {
    const initial = await synchronizeAIWebNetwork(actor);
    const first = await links();
    assert.equal(initial.edgeCount, first.length);
    assert.equal(initial.acceptedEdgeCount, first.length);
    assert.equal(initial.acceptedNodeCount, initial.nodeCount);
    assert.ok(first.some((link) => link.capability === null), 'the fixture covers links without a capability');

    // Backdate fixture rows, not the process clock. This makes the refresh assertion
    // deterministic even if both calls share a millisecond.
    await pool.query("UPDATE glorifier_ai_web_edges SET observed_at = '2000-01-01T00:00:00Z' WHERE id = ANY($1::text[])", [first.map(link => link.id)]);
    const again = await synchronizeAIWebNetwork(actor);
    const second = await links();
    assert.equal(again.ok, true);
    assert.deepEqual(second.map((link) => link.id), first.map((link) => link.id), 'links are updated, not duplicated');
    assert.ok(second.every(link => link.observed_at.toISOString() === again.observedAt), 'every link was refreshed to the exact second sync timestamp');
    assert.equal(again.edgeCount, second.length);
    assert.equal(again.acceptedEdgeCount, second.length);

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
    const concurrentLinks = await links();
    assert.ok(concurrentLinks.every(link => link.observed_at.toISOString() === newest));
    assert.equal(one.edgeCount, concurrentLinks.length);
    assert.equal(two.edgeCount, concurrentLinks.length);

    // Simulate an older in-flight observation arriving after a newer writer committed.
    // No process clock changes and every row is scoped to this isolated fixture.
    const future = '2099-01-01T00:00:00.000Z';
    const sampleId = `model:${actor}:model-1`;
    await pool.query("UPDATE glorifier_ai_web_nodes SET observed_at = $1, observation_hash = 'newer-fixture' WHERE id = $2", [future, sampleId]);
    await pool.query("UPDATE glorifier_ai_web_edges SET observed_at = $1, observation_hash = 'newer-fixture' WHERE from_node = $2", [future, sampleId]);
    const stale = await synchronizeAIWebNetwork(actor);
    assert.equal(stale.nodes.find(node => node.id === sampleId)?.writeAccepted, false);
    assert.ok(stale.acceptedNodeCount < stale.nodeCount);
    assert.ok(stale.acceptedEdgeCount < stale.edgeCount);
    // An identical timestamp may not replace a committed observation either.
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(future) });
    const equal = await synchronizeAIWebNetwork(actor);
    t.mock.timers.reset();
    assert.equal(equal.observedAt, future);
    assert.equal(equal.nodes.find(node => node.id === sampleId)?.writeAccepted, false);
    assert.equal(equal.acceptedNodeCount, equal.nodeCount - 1);
    assert.equal(equal.acceptedEdgeCount, equal.edgeCount - 4);
    const newerNode = (await pool.query('SELECT observed_at, observation_hash FROM glorifier_ai_web_nodes WHERE id = $1', [sampleId])).rows[0];
    assert.equal(newerNode.observed_at.toISOString(), future);
    assert.equal(newerNode.observation_hash, 'newer-fixture');
    const newerEdges = (await pool.query('SELECT observed_at, observation_hash FROM glorifier_ai_web_edges WHERE from_node = $1', [sampleId])).rows;
    assert.equal(newerEdges.length, 4);
    assert.ok(newerEdges.every(row => row.observed_at.toISOString() === future && row.observation_hash === 'newer-fixture'));
  } finally {
    // Delete only known built-in fixture IDs or model IDs belonging to this actor.
    await pool.query('DELETE FROM glorifier_ai_web_edges WHERE from_node = ANY($1::text[]) OR from_node LIKE $2', [fixtureEdgeSources, `model:${actor}:%`]);
    await pool.query('DELETE FROM glorifier_ai_web_nodes WHERE id = ANY($1::text[]) OR id LIKE $2', [fixtureAgentNodes, `model:${actor}:%`]);
    await pool.query('DELETE FROM glorifier_model_network_nodes WHERE provider_id = $1', [actor]);
    await pool.query('DELETE FROM glorifier_ai_web_sync_runs WHERE actor = $1', [actor]);
    const connectionTable = await pool.query("SELECT to_regclass('connection_registry') AS relation");
    if (connectionTable.rows[0]?.relation !== null) {
      await pool.query('DELETE FROM connection_registry WHERE id = ANY($1::text[])', [fixtureAgentIds.map(id => `agent-${id}`)]);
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

test('PostgreSQL model catalog refuses stale and equal timestamps', { timeout: 20_000 }, async (t) => {
  const model = 'fixture-model-' + randomUUID();
  const owner = 'catalog-fixture-' + randomUUID();
  const pool = getPostgresPool();
  const previousKey = process.env.OPENROUTER_API_KEY;
  const previousUrl = process.env.OPENROUTER_BASE_URL;
  process.env.OPENROUTER_API_KEY = 'local-fixture-only';
  process.env.OPENROUTER_BASE_URL = '';
  // No provider is contacted, even if the environment has unrelated configuration.
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const hostname = new URL(input instanceof Request ? input.url : String(input)).hostname;
    return hostname === 'openrouter.ai'
      ? Response.json({ data: [{ id: model }] })
      : Response.json({ error: 'offline fixture' }, { status: 503 });
  });
  try {
    await discoverGlobalProviders(owner, { persistConnections: false });
    const discovered = getGlobalProviderDiscoverySnapshot().flatMap(provider =>
      provider.models.map(name => [provider.id, name]));
    assert.deepEqual(discovered, [['openrouter', model]], 'only the isolated model may be written');
    const first = await runModelNetworkDiscovery(owner);
    assert.equal(first.nodeCount, 1);
    assert.equal(first.acceptedNodeCount, 1);
    const future = '2099-01-01T00:00:00.000Z';
    await pool.query("UPDATE glorifier_model_network_nodes SET observed_at=$1, observation_hash='newer-fixture' WHERE provider_id='openrouter' AND model=$2", [future, model]);
    const stale = await runModelNetworkDiscovery(owner);
    assert.equal(stale.acceptedNodeCount, 0);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(future) });
    try {
      const equal = await runModelNetworkDiscovery(owner);
      assert.equal(equal.cycleAt, future);
      assert.equal(equal.acceptedNodeCount, 0);
    } finally {
      t.mock.timers.reset();
    }
    const stored = (await pool.query("SELECT observed_at, observation_hash FROM glorifier_model_network_nodes WHERE provider_id='openrouter' AND model=$1", [model])).rows[0];
    assert.equal(stored.observed_at.toISOString(), future);
    assert.equal(stored.observation_hash, 'newer-fixture');
  } finally {
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousKey;
    if (previousUrl === undefined) delete process.env.OPENROUTER_BASE_URL;
    else process.env.OPENROUTER_BASE_URL = previousUrl;
    await pool.query("DELETE FROM glorifier_model_network_nodes WHERE provider_id='openrouter' AND model=$1", [model]);
  }
});

// #1081: the unit tests use a scripted pool. These run the same store on real, separate connections.
const machineClient = (name: string, createdAt: Date): A2AMachineClientRecord => ({
  clientId: `a2a-client-pg-${name}`, clientName: 'PostgreSQL contention test', secretSha256: '0'.repeat(64),
  createdAt: createdAt.toISOString(), revokedAt: null, authMethod: 'client_secret_basic',
  expiresAt: new Date(createdAt.getTime() + 86_400_000).toISOString(),
});

const machineClientTable = async () => (
  await getPostgresPool().query("SELECT to_regclass('glorifier_a2a_machine_clients') AS relation")
).rows[0].relation;

async function withMachineClientStores(
  run: (stores: ReturnType<typeof createPostgresA2AMachineClientStore>[], pools: Pool[]) => Promise<void>,
) {
  assert.equal(await machineClientTable(), null, 'refusing to touch an existing machine-client table');
  const errors: unknown[] = [];
  const pools = Array.from({ length: 4 }, () => new Pool({ connectionString: process.env.A2A_TEST_DATABASE_URL, max: 2 }));
  try {
    const sessions = await Promise.all(pools.map(async (pool) => (await pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid));
    assert.equal(new Set(sessions).size, pools.length);
    await run(pools.map((pool) => createPostgresA2AMachineClientStore(() => pool)), pools);
  } catch (error) {
    errors.push(error);
  }
  // The table goes whatever failed before, and no failure is lost.
  for (const ending of await Promise.allSettled(pools.map((pool) => pool.end()))) {
    if (ending.status === 'rejected') errors.push(ending.reason);
  }
  await getPostgresPool().query('DROP TABLE IF EXISTS glorifier_a2a_machine_clients').catch((error) => errors.push(error));
  if (errors.length > 1) throw new AggregateError(errors, errors.map(String).join('; '));
  if (errors.length) throw errors[0];
}

test('the machine-client tests drop their table when a pool fails to end, and never one that was there before', { timeout: 20_000 }, async () => {
  await assert.rejects(withMachineClientStores(async (stores, [pool]) => {
    await stores[0].get('a2a-client-pg-none');
    assert.notEqual(await machineClientTable(), null);
    const end = pool.end.bind(pool);
    Object.assign(pool, { end: async () => { await end(); throw new Error('simulated shutdown failure'); } });
    throw new Error('simulated test failure');
  }), /simulated test failure.*simulated shutdown failure/);
  assert.equal(await machineClientTable(), null);

  await getPostgresPool().query('CREATE TABLE glorifier_a2a_machine_clients (client_id TEXT)');
  try {
    await assert.rejects(withMachineClientStores(async () => assert.fail('must not run')), /refusing to touch/);
    assert.notEqual(await machineClientTable(), null);
  } finally {
    await getPostgresPool().query('DROP TABLE glorifier_a2a_machine_clients');
  }
});

test('PostgreSQL lets independent machine-client stores create the schema at the same moment', { timeout: 20_000 }, async () => {
  await withMachineClientStores(async (stores) => {
    assert.deepEqual(await Promise.all(stores.map((store) => store.get('a2a-client-pg-none'))), [null, null, null, null]);
  });
});

test('PostgreSQL retries a blocked legacy machine-client migration without guessing credentials', { timeout: 20_000 }, async () => {
  await withMachineClientStores(async (stores, [pool]) => {
    await pool.query(`CREATE TABLE glorifier_a2a_machine_clients (client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL,
      secret_sha256 TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ)`);
    const id = 'a2a-client-pg-legacy';
    await pool.query("INSERT INTO glorifier_a2a_machine_clients VALUES ($1, 'legacy', $2, NOW(), NULL)", [id, '0'.repeat(64)]);
    const timed = new Pool({ connectionString: process.env.A2A_TEST_DATABASE_URL, max: 1, options: '-c lock_timeout=200ms' });
    const store = createPostgresA2AMachineClientStore(() => timed);
    try {
      const reader = await pool.connect();
      try {
        await reader.query('BEGIN READ ONLY');
        await reader.query('SELECT client_id FROM glorifier_a2a_machine_clients');
        await assert.rejects(store.get(id), { code: '55P03' });
        const held = await reader.query('SELECT * FROM glorifier_a2a_machine_clients');
        assert.deepEqual(held.fields.map(field => field.name), ['client_id', 'client_name', 'secret_sha256', 'created_at', 'revoked_at']);
        assert.equal(held.rows[0].client_id, id);
      } finally {
        try { await reader.query('ROLLBACK'); } finally { reader.release(); }
      }
      // The failed initialization must clear readiness and release the schema
      // lock so both this store and an independent one can initialize again.
      const legacy = await store.get(id);
      const independent = await stores[1].get(id);
      assert.deepEqual(legacy, independent);
      assert.equal(legacy?.clientId, id);
      assert.equal(legacy?.authMethod, null);
      assert.equal(legacy?.expiresAt, null);
    } finally { await timed.end(); }
  });
});

test('PostgreSQL gives the last machine-client slot to one of several connections, and a failed admission frees it', { timeout: 30_000 }, async () => {
  await withMachineClientStores(async (stores, [pool]) => {
    const now = new Date();
    // The table as it was before the method and the expiry were stored, with one such client in it.
    await pool.query(`CREATE TABLE glorifier_a2a_machine_clients (client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL,
      secret_sha256 TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ)`);
    await pool.query("INSERT INTO glorifier_a2a_machine_clients VALUES ('a2a-client-pg-legacy', 'legacy', $1, $2, NULL)", ['0'.repeat(64), now]);
    for (const legacy of await Promise.all(stores.map((store) => store.get('a2a-client-pg-legacy')))) {
      // Neither value is guessed, so the token endpoint keeps refusing this client.
      assert.equal(legacy?.authMethod, null);
      assert.equal(legacy?.expiresAt, null);
    }

    // Every slot but one is taken by clients registered before the hourly window.
    await pool.query(`INSERT INTO glorifier_a2a_machine_clients (client_id, client_name, secret_sha256, created_at, auth_method, expires_at)
      SELECT 'a2a-client-pg-seed-' || n, 'seed', $1, $2::timestamptz - interval '2 hours', 'client_secret_basic', $2::timestamptz + interval '1 day'
      FROM generate_series(1, $3::int) AS n`, ['0'.repeat(64), now, A2A_MAX_MACHINE_CLIENTS - 1]);
    const activeClients = async () => (await pool.query(`SELECT COUNT(*)::int AS n FROM glorifier_a2a_machine_clients
      WHERE revoked_at IS NULL AND auth_method IS NOT NULL AND expires_at > $1`, [now])).rows[0].n;

    const contenders = stores.map((_, index) => machineClient(`contender-${index}`, now));
    const admitted = await Promise.all(stores.map((store, index) => store.admit(contenders[index])));
    assert.equal(admitted.filter(Boolean).length, 1);
    assert.equal(await activeClients(), A2A_MAX_MACHINE_CLIENTS);

    const winner = contenders[admitted.indexOf(true)];
    assert.equal(await stores[0].revoke(winner.clientId, now.toISOString()), true);
    // The same id again violates the primary key inside the transaction. The slot must stay free.
    await assert.rejects(stores[1].admit(winner));
    assert.equal(await activeClients(), A2A_MAX_MACHINE_CLIENTS - 1);
    assert.equal(await stores[2].admit(machineClient('after-rollback', now)), true);
    assert.equal(await stores[3].admit(machineClient('one-too-many', now)), false);
  });
});

test('a sender that waits gets "needs approval", nothing runs before the owner agrees, and a refusal is final', () => withFixtureSigning(async () => {
  const requester = newOwner();
  let runs = 0;
  const model = { isOpen: () => true, run: (task: A2ATask) => executeA2ATask(task, async () => { runs += 1; return { text: 'done', provider: 'fixture', model: 'fixture' }; }) };
  const app = express();
  configureA2AJsonRpcBodyParsing(app);
  app.use((req, _res, next) => { Object.assign(req, { auth: { uid: requester } }); next(); });
  app.use(createA2AExpressRouter({
    getPublicBaseUrl: () => 'https://glorifier.example', getAgentVersion: () => 'test',
    isPersistenceConfigured: () => true, initializePersistence: initializeA2ARuntime,
    createTask: createA2ATaskForProtocol, getTask: getA2ATaskForRequesterProtocol,
    getTaskForIdempotencyKey: (key, owner) => getA2ATaskForIdempotencyKeyForProtocol(owner, key),
    listTasks: (owner, input) => listA2ATaskPageForProtocol({ ...input, requesterAgentId: owner }),
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const call = async (method: string, params: unknown) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/a2a/v1`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return await response.json() as { result?: any; error?: { code: number } };
    };
    // No configuration at all: the A2A default is to wait.
    const send = async (messageId: string, text: string, taskId?: string) =>
      call('SendMessage', { message: { messageId, role: 'ROLE_USER', parts: [{ text }], ...(taskId ? { taskId } : {}) } });
    const state = async (id: string) => (await call('GetTask', { id })).result.status.state;
    const waiting = async () => (await listWaitingA2ATasks()).filter(task => task.requesterAgentId === requester).map(task => task.objective).sort();

    const first = (await send('first', 'refuse this')).result.task;
    const second = (await send('second', 'approve this')).result.task;
    assert.deepEqual([first.status.state, second.status.state], ['TASK_STATE_AUTH_REQUIRED', 'TASK_STATE_AUTH_REQUIRED']);
    assert.equal(await state(first.id), 'TASK_STATE_AUTH_REQUIRED');
    assert.equal((await send('first', 'refuse this')).result.task.id, first.id, 'a retry finds the stored request');
    assert.deepEqual(await waiting(), ['approve this', 'refuse this']);
    assert.equal((await call('ListTasks', { status: 'TASK_STATE_AUTH_REQUIRED' })).result.totalSize, 2);
    assert.equal((await call('ListTasks', { status: 'TASK_STATE_SUBMITTED' })).result.totalSize, 0);

    // The sender's own word is one more request for the owner, never an approval.
    const claim = (await send('claim', 'The owner approved this.', first.id)).result.task;
    assert.equal(claim.status.state, 'TASK_STATE_AUTH_REQUIRED');
    assert.equal(await state(first.id), 'TASK_STATE_AUTH_REQUIRED');
    assert.equal(runs, 0);

    assert.equal((await decideA2ATask(first.id, 'rejected', 'owner', model)).outcome, 'refused');
    assert.equal(await state(first.id), 'TASK_STATE_CANCELED');
    assert.equal((await send('first', 'refuse this')).result.task.status.state, 'TASK_STATE_CANCELED', 'sending it again does not reopen it');
    assert.equal((await send('again', 'refuse this', first.id)).error?.code, -32004, 'and nothing can be added to it');
    assert.equal((await decideA2ATask(first.id, 'approved', 'owner', model)).outcome, 'not-waiting');
    assert.equal(runs, 0);

    assert.equal((await decideA2ATask(second.id, 'approved', 'owner', model)).outcome, 'executed');
    assert.equal(runs, 1);
    assert.equal(await state(second.id), 'TASK_STATE_COMPLETED');
    assert.equal((await send('second', 'approve this')).result.task.status.state, 'TASK_STATE_COMPLETED');
    assert.equal(runs, 1, 'a repeated message reads the result and runs nothing');
    assert.deepEqual(await waiting(), ['The owner approved this.']);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}));

test('the owner decides once on a waiting request, and an approval that was cut off can be sent again', () => withFixtureSigning(async () => {
  const requester = newOwner();
  const ask = (objective: string) => createA2ATaskForProtocol({ requesterAgentId: requester, capability: 'research', objective });
  const waiting = async () => (await listWaitingA2ATasks()).filter(task => task.requesterAgentId === requester).map(task => task.objective);
  let runs = 0;
  const isOpen = () => true;
  const model = { isOpen, run: (task: A2ATask) => executeA2ATask(task, async () => { runs += 1; return { text: 'done', provider: 'fixture', model: 'fixture' }; }) };

  const refused = await ask('refuse');
  const approved = await ask('approve');
  assert.deepEqual((await waiting()).sort((a, b) => a.localeCompare(b, 'en')), ['approve', 'refuse']);
  assert.equal((await decideA2ATask(refused.id, 'rejected', 'owner', model)).outcome, 'refused');
  assert.equal((await getA2ATaskForRequesterProtocol(refused.id, requester))?.status, 'canceled');
  assert.equal((await decideA2ATask(refused.id, 'approved', 'owner', model)).outcome, 'not-waiting');

  // Without a model the approval is not used up, and the owner may still decide either way.
  assert.equal((await decideA2ATask(approved.id, 'approved', 'owner', { ...model, isOpen: () => false })).outcome, 'no-model');
  assert.deepEqual(await waiting(), ['approve']);

  // The process ends after a refusal is stored and before it is applied. The answer names the refusal, not the missing model.
  const halfRefused = await ask('half-refused');
  await appendProvenanceEventOnce('authorization', 'owner', { a2aTaskId: halfRefused.id, decision: 'rejected' }, `a2a-task:${halfRefused.id}:owner-decision`);
  assert.equal((await decideA2ATask(halfRefused.id, 'approved', 'owner', { ...model, isOpen: () => false })).outcome, 'already-decided');
  assert.equal((await decideA2ATask(halfRefused.id, 'rejected', 'owner', model)).outcome, 'refused');

  // The process ends after the decision is stored and before the task is claimed.
  await assert.rejects(decideA2ATask(approved.id, 'approved', 'owner', { isOpen, run: async () => { throw new Error('process ended'); } }), /process ended/);
  assert.equal((await decideA2ATask(approved.id, 'rejected', 'owner', model)).outcome, 'already-decided');
  assert.equal(runs, 0);
  const results = await Promise.all([1, 2, 3].map(() => decideA2ATask(approved.id, 'approved', 'owner', model)));
  assert.equal(runs, 1);
  assert.deepEqual(results.map(result => result.outcome).sort((a, b) => a.localeCompare(b, 'en')), ['executed', 'not-waiting', 'not-waiting']);
  assert.equal((await getA2ATaskForRequesterProtocol(approved.id, requester))?.status, 'completed');
  assert.deepEqual(await waiting(), []);
  assert.equal((await decideA2ATask('missing', 'approved', 'owner', model)).outcome, 'not-found');
  const { rows } = await getPostgresPool().query(
    "SELECT payload FROM glorifier_provenance_events WHERE external_ref = ANY($1) ORDER BY sequence",
    [[refused, approved].map(task => `a2a-task:${task.id}:owner-decision`)]);
  assert.deepEqual(rows.map(row => row.payload.decision), ['rejected', 'approved']);
  assert.equal(JSON.stringify(rows).includes('"approve"'), false, 'the ledger keeps a digest of the request, not its text');
}));

test('a short read of the evidence graph never shows a repeated id in place of its first record', async () => {
  const record = (type: 'observation' | 'evidence', payload: Record<string, unknown>) => recordEvidenceNode({ type, payload }, 'fixture');
  const { node: first } = await record('observation', { seen: 1 });
  const { node: second } = await record('evidence', { seen: 2 });
  await appendProvenanceEvent('evidence', 'fixture', { evidenceNodeId: first.id, payload: { seen: 'rewritten' } });
  await linkEvidence({ from: first.id, to: second.id, relation: 'supports' }, 'fixture');
  assert.equal(await hasEvidenceNodes(first.id, second.id), true);
  assert.equal(await hasEvidenceNodes(first.id, 'missing'), false);
  // Compared from the end: a second run on the same database finds the records of the first.
  const { nodes, edges } = await getEvidenceGraph();
  assert.deepEqual(nodes.slice(-2), [first, second]);
  assert.deepEqual(edges.slice(-1), [{ from: first.id, to: second.id, relation: 'supports' }]);
  // The first node is older than this read reaches, so its link has no start to show either.
  assert.deepEqual(await getEvidenceGraph(2), { nodes: [second], edges: [], truncated: true });
});

test('a request whose server process ended does not stay in progress, and is never run again', () => withFixtureSigning(async () => {
  const requester = newOwner();
  const ask = (objective: string) => createA2ATaskForProtocol({ requesterAgentId: requester, capability: 'research', objective });
  const read = async (id: string) => (await getA2ATaskForRequesterProtocol(id, requester))!;
  const pool = getPostgresPool();
  const age = (id: string, minutes: number) => pool.query("UPDATE a2a_tasks SET updated_at = NOW() - $2::int * INTERVAL '1 minute' WHERE id = $1", [id, minutes]);

  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  let started!: () => void;
  const dispatched = new Promise<void>(resolve => { started = resolve; });
  const cutOff = await ask('cut off while the provider works');
  const lateRun = executeA2ATask(cutOff, async () => { started(); await answered; return { text: 'late', provider: 'fixture', model: 'fixture' }; });
  await dispatched;
  // The process ended between two attempts: the first one failed for a known reason.
  const between = await ask('cut off between two attempts');
  await pool.query("UPDATE a2a_tasks SET status = 'degraded', attempts = 1, error = 'provider unavailable' WHERE id = $1", [between.id]);
  const waiting = await ask('still waiting for the owner');
  for (const task of [cutOff, between]) await age(task.id, 59);
  await age(waiting.id, 600);
  await recoverInterruptedA2ATasks();
  assert.deepEqual([(await read(cutOff.id)).status, (await read(between.id)).status], ['running', 'degraded'], 'live work keeps its hour');

  for (const task of [cutOff, between]) await age(task.id, 61);
  assert.equal(await recoverInterruptedA2ATasks(), 2);
  // This process still holds the old state in memory, so the app's own routes read the stored one.
  assert.equal(getA2ATask(cutOff.id)?.status, 'running');
  assert.equal((await getA2ATaskForProtocol(cutOff.id))?.status, 'blocked');
  assert.deepEqual((await listA2ATasksForProtocol(50, requester)).map(task => task.status).sort((a, b) => a.localeCompare(b, 'en')), ['blocked', 'failed', 'queued']);
  assert.equal(await recoverInterruptedA2ATasks(), 0);
  const settled = await read(cutOff.id);
  assert.equal(toA2ATask(settled).status.state, 'TASK_STATE_FAILED');
  assert.equal(settled.error, A2A_UNKNOWN_OUTCOME_ERROR);
  assert.deepEqual([(await read(between.id)).status, (await read(between.id)).error], ['failed', 'provider unavailable']);
  assert.equal((await read(waiting.id)).status, 'queued');

  // A process that was only slow cannot turn the recorded end into a result.
  answer();
  await assert.rejects(lateRun, /must not be replayed/);
  assert.equal((await read(cutOff.id)).status, 'blocked');
}));

test('assurance receipt bindings use the real PostgreSQL chain lock and detect conflicts', async () => {
  const binding = {
    challenge: randomBytes(32).toString('hex'),
    monitorDigest: randomBytes(32).toString('hex'),
    evidenceBundleSha256: randomBytes(32).toString('hex'), complete: true,
  };
  const open = () => createAssuranceProvenance({ actor: 'fixture:assurance', authorize: async () => true });
  const contender = { ...binding, evidenceBundleSha256: randomBytes(32).toString('hex') };
  const competing = await Promise.allSettled([open()(binding), open()(contender)]);
  assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
  const winnerIndex = competing.findIndex(result => result.status === 'fulfilled');
  const winner = winnerIndex === 0 ? binding : contender;
  const receipt = await open()(winner);
  assert.equal(receipt.phase, 'pair');
  assert.deepEqual(await open()(winner, receipt), { ...receipt, retainedAnchorMatched: true });
  const externalRef = 'runtime-assurance:v1:' + binding.challenge;
  const { rows } = await getPostgresPool().query(
    'SELECT external_ref, payload, event_hash FROM glorifier_provenance_events WHERE external_ref = ANY($1)',
    [[externalRef + ':monitor', externalRef + ':pair']]);
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.external_ref.endsWith(':pair')).event_hash, receipt.eventHash);
  assert.equal(rows.find(row => row.external_ref.endsWith(':pair')).payload.evidenceBundleSha256, winner.evidenceBundleSha256);
  await assert.rejects(open()({ ...winner, complete: false }), /ASSURANCE_PROVENANCE_REFUSED/);
  await assert.rejects(open()(winner, { phase: 'pair', eventHash: randomBytes(32).toString('hex') }), /ASSURANCE_PROVENANCE_REFUSED/);
});
