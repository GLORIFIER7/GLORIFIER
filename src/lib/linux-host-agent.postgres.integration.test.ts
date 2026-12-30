import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { test } from 'node:test';
import { getPostgresPool } from './db/postgres';
import {
  authenticateLinuxHostAgent, claimLinuxHostAgentTask, completeLinuxHostAgentTask,
  createLinuxHostAgentTask, enrollLinuxHostAgent, listLinuxHostAgentTasks, recordLinuxHostAgentHeartbeat, revokeLinuxHostAgent,
} from './linux-host-agent';
import { canonicalizeLinuxHostAgentJson, LINUX_HOST_AGENT_ACTIONS, normalizeLinuxHostHeartbeat } from './linux-host-agent-contract';

// CI provisions an empty loopback-only database. Refuse accidental remote
// connections before constructing a pool, including query-string overrides.
function isolatedTestUrl(value: string | undefined): string {
  if (!value || value === process.env.DATABASE_URL) throw new Error('A distinct disposable Linux test database is required');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Invalid isolated Linux test database URL'); }
  if (url.protocol !== 'postgresql:' || !['localhost', '127.0.0.1'].includes(url.hostname)
      || url.pathname !== '/glorifier_test' || url.search || url.hash || url.username || url.password) {
    throw new Error('Linux test database must be the local glorifier_test fixture without URL credentials or overrides');
  }
  return value;
}

// Use the shipped agent's genuine read-only diagnostics on the disposable
// Linux CI runner. Its network method is replaced only in this fixture, so
// this is cross-language persistence evidence, not HTTP or live enrollment.
function localAgentEvidence() {
  const directory = fileURLToPath(new URL('../../agents/linux-host-agent', import.meta.url));
  try {
    const output = execFileSync('python3', ['-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
import agent
client = agent.LinuxHostAgentClient("https://glorifier.invalid", "linux-123e4567-e89b-42d3-a456-426614174000", "a" * 43)
client._post = lambda path, payload: payload
print(json.dumps({"heartbeat": client.heartbeat(), "results": {
    action: agent.execute_action(action) for action in agent.ALLOWED_ACTIONS
}}))
`, directory], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 65_536,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(output);
  } catch (error) {
    // Name only the kind of failure. Do not include captured host data or
    // subprocess output in CI logs.
    const { code, signal, status } = error as { code?: string; signal?: string | null; status?: number | null };
    const kind = code ?? signal ?? (typeof status === 'number' ? `exit ${status}` : 'unreadable output');
    throw new Error(`The local Linux agent evidence probe failed (${kind})`);
  }
}

function canonicalResultDigest(result: unknown): string {
  return createHash('sha256').update(canonicalizeLinuxHostAgentJson(result), 'utf8').digest('hex');
}

test('Linux host integration preflight rejects non-fixture databases without connecting', () => {
  for (const value of [undefined, 'not-a-url', 'postgresql://remote.invalid/glorifier_test',
    'postgresql://localhost/production', 'postgresql://localhost/glorifier_test?host=remote.invalid',
    'postgresql://user:secret@localhost/glorifier_test']) {
    assert.throws(() => isolatedTestUrl(value), /test database|fixture/);
  }
});

async function claimExpectedTask(runtimeId: string, taskId: string) {
  const claim = await claimLinuxHostAgentTask(runtimeId);
  assert.ok(claim, 'expected an approved task to be claimable');
  assert.equal(claim.taskId, taskId);
  return claim;
}

test('Linux host task lifecycle in PostgreSQL', async (t) => {
  const url = isolatedTestUrl(process.env.LINUX_HOST_TEST_DATABASE_URL);
  const { heartbeat, results } = localAgentEvidence();
  const host = normalizeLinuxHostHeartbeat(heartbeat);
  process.env.DATABASE_URL = url;
  process.env.NODE_ENV = 'test';
  const pool = getPostgresPool();
  t.after(() => pool.end());

  const actor = 'host-lifecycle-test';
  const { runtimeId, token, allowedActions } = await enrollLinuxHostAgent({ displayName: 'Test host', architecture: host.architecture }, actor);
  const authorization = 'Bearer ' + token;
  const receipt = { status: 'succeeded', result: results['host.info'] };
  const completedTaskIds: string[] = [];
  // Delete only this test host. Child rows cascade on deletion.
  try {
    assert.equal(await authenticateLinuxHostAgent(runtimeId, authorization), true);
    assert.deepEqual(allowedActions, [...LINUX_HOST_AGENT_ACTIONS]);
    await assert.rejects(createLinuxHostAgentTask(runtimeId, 'host.info', actor), /fresh heartbeat/);
    await recordLinuxHostAgentHeartbeat(runtimeId, host);
    // Time-shift only the disposable test row; this is a deterministic DB
    // regression, not a real elapsed heartbeat acceptance exercise.
    await pool.query("UPDATE linux_runtime_registry SET last_verified_at = NOW() - INTERVAL '91 seconds' WHERE id = $1", [runtimeId]);
    await assert.rejects(createLinuxHostAgentTask(runtimeId, 'host.info', actor), /fresh heartbeat/);
    await recordLinuxHostAgentHeartbeat(runtimeId, host);

    await t.test('a real interrupted enrollment keeps the write failure, discards its connection, and leaves no host', { timeout: 15_000 }, async sub => {
      // The fixture database and role are already verified above. Terminate only the
      // checked-out backend for this enrollment; the actor/diagnostic host is untouched.
      const interrupter = new Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
      await interrupter.connect();
      const connect = pool.connect.bind(pool);
      const name = 'interrupted enrollment fixture';
      let writeFailure: unknown;
      let discarded = false;
      let terminated = false;
      let writes = 0;
      const checkout = sub.mock.method(pool, 'connect', async () => {
        const client = await connect();
        const query = client.query.bind(client);
        const release = client.release.bind(client);
        sub.mock.method(client, 'query', async (sql: string, values?: unknown[]) => {
          const credentialWrite = sql.includes('INSERT INTO linux_agent_credentials');
          if (credentialWrite) {
            writes += 1;
            const pid = (await query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
            const { rows } = await interrupter.query('SELECT pg_terminate_backend($1) AS terminated', [pid]);
            terminated = rows[0].terminated === true;
            assert.equal(terminated, true);
          }
          try { return await query(sql, values); }
          catch (error) {
            if (credentialWrite) writeFailure = error;
            throw error;
          }
        });
        sub.mock.method(client, 'release', (discard?: boolean) => {
          discarded = discard === true;
          release(discard);
        });
        return client;
      });
      try {
        await assert.rejects(enrollLinuxHostAgent({ displayName: name, architecture: host.architecture }, actor),
          error => writeFailure !== undefined && error === writeFailure);
        assert.equal(terminated, true);
        assert.equal(discarded, true);
        assert.equal(writes, 1, 'the interrupted write was not retried');
      } finally {
        checkout.mock.restore();
        await interrupter.end();
      }
      const { rows } = await pool.query('SELECT count(*)::int AS count FROM linux_runtime_registry WHERE display_name = $1', [name]);
      assert.equal(rows[0].count, 0, 'the interrupted enrollment left no committed host');
      assert.equal((await pool.query('SELECT 1 AS alive')).rows[0].alive, 1, 'a fresh query does not reuse the failed transaction');
    });

    await t.test('three genuine local agent diagnostics produce committed matching receipts and events', async () => {
      assert.ok(Object.keys(results).length === LINUX_HOST_AGENT_ACTIONS.length);
      const info = results['host.info'];
      assert.ok(['hostname', 'architecture', 'distribution', 'kernelRelease', 'pythonVersion', 'agentVersion']
        .every(key => info[key] === host[key as keyof typeof host]), 'host facts must match the heartbeat');
      const memory = results['memory.info'];
      assert.ok(Number.isSafeInteger(memory.totalKb) && memory.totalKb > 0
        && Number.isSafeInteger(memory.usedKb) && memory.usedKb >= 0
        && Number.isSafeInteger(memory.availableKb) && memory.availableKb >= 0
        && memory.usedKb + memory.availableKb === memory.totalKb, 'memory metrics must be consistent');
      const disk = results['disk.info'];
      // Available-to-user space can exclude filesystem reserved blocks.
      assert.ok(disk.mount === '/' && Number.isSafeInteger(disk.totalBytes) && disk.totalBytes > 0
        && Number.isSafeInteger(disk.usedBytes) && disk.usedBytes >= 0
        && Number.isSafeInteger(disk.freeBytes) && disk.freeBytes >= 0
        && disk.usedBytes + disk.freeBytes <= disk.totalBytes, 'disk metrics must be consistent');

      for (const action of LINUX_HOST_AGENT_ACTIONS) {
        const { taskId } = await createLinuxHostAgentTask(runtimeId, action, actor);
        const claim = await claimExpectedTask(runtimeId, taskId);
        assert.equal(claim.action, action);
        assert.ok(Object.keys(claim.params).length === 0, 'claim must have empty parameters');
        const completed = await completeLinuxHostAgentTask(runtimeId, taskId, claim.leaseToken, {
          status: 'succeeded', result: results[action],
        });
        assert.deepEqual(completed, { taskId, status: 'succeeded' });
        await assert.rejects(completeLinuxHostAgentTask(runtimeId, taskId, claim.leaseToken, {
          status: 'succeeded', result: results[action],
        }), /lease has expired/);
        completedTaskIds.push(taskId);
      }

      // Verify committed data using a separate PostgreSQL connection, not
      // just the executor's in-memory result or the writing transaction.
      const reader = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
      await reader.connect();
      try {
        const { rows } = await reader.query(
          `SELECT id, action, status, result, result_sha256, completed_at,
                  lease_token_sha256 IS NULL AS lease_cleared
             FROM linux_agent_tasks WHERE runtime_id = $1 AND id = ANY($2::text[])`,
          [runtimeId, completedTaskIds],
        );
        assert.equal(rows.length, 3);
        for (const row of rows) {
          assert.ok(row.status === 'succeeded' && row.completed_at && row.lease_cleared);
          assert.ok(completedTaskIds.includes(row.id));
          assert.ok(row.result_sha256 === canonicalResultDigest(row.result));
          assert.ok(row.result_sha256 === canonicalResultDigest(results[row.action]), 'receipt must match the probe output');
        }
        // Read every completion event of this host, so that one for an
        // unknown task fails the count instead of being filtered out.
        const events = await reader.query(
          `SELECT details->>'taskId' AS id, details->>'resultSha256' AS digest,
                  details->>'resultHashEncoding' AS encoding
             FROM linux_runtime_events WHERE runtime_id = $1 AND event_type = 'agent_task_completed'`,
          [runtimeId],
        );
        assert.equal(events.rows.length, 3);
        for (const row of rows) {
          const event = events.rows.filter(e => e.id === row.id);
          assert.ok(event.length === 1 && event[0].encoding === 'canonical-json-v1' && event[0].digest === row.result_sha256);
        }
      } finally {
        await reader.end();
      }
    });

    await t.test('a malformed diagnostic leaves the same claim available for a valid result', async () => {
      const { taskId } = await createLinuxHostAgentTask(runtimeId, 'memory.info', actor);
      const claim = await claimExpectedTask(runtimeId, taskId);
      for (const result of [results['disk.info'], { ...results['memory.info'], opaque: 'fixture-data' }]) {
        await assert.rejects(completeLinuxHostAgentTask(runtimeId, taskId, claim.leaseToken, {
          status: 'succeeded', result,
        }), /memory.info/);
      }
      const row = (await pool.query(`SELECT status,result,result_sha256,completed_at,lease_token_sha256 IS NOT NULL AS lease_present
        FROM linux_agent_tasks WHERE id=$1 AND runtime_id=$2`, [taskId, runtimeId])).rows[0];
      assert.deepEqual(row, { status: 'claimed', result: null, result_sha256: null, completed_at: null, lease_present: true });
      const countEvents = async () => (await pool.query(`SELECT COUNT(*)::int AS count FROM linux_runtime_events
        WHERE runtime_id=$1 AND event_type='agent_task_completed' AND details->>'taskId'=$2`, [runtimeId, taskId])).rows[0].count;
      assert.equal(await countEvents(), 0);
      assert.deepEqual(await completeLinuxHostAgentTask(runtimeId, taskId, claim.leaseToken, {
        status: 'succeeded', result: results['memory.info'],
      }), { taskId, status: 'succeeded' });
      assert.equal(await countEvents(), 1);
      completedTaskIds.push(taskId);
    });

    await t.test('a new lease ends by the task deadline', async () => {
      const { taskId } = await createLinuxHostAgentTask(runtimeId, 'host.info', actor);
      const { rows } = await pool.query(
        "UPDATE linux_agent_tasks SET expires_at = NOW() + INTERVAL '20 seconds' WHERE id = $1 RETURNING expires_at",
        [taskId],
      );
      const claim = await claimExpectedTask(runtimeId, taskId);
      assert.equal(claim.leaseUntil, rows[0].expires_at.toISOString());
      assert.equal((await completeLinuxHostAgentTask(runtimeId, taskId, claim.leaseToken, receipt)).status, 'succeeded');
    });

    await t.test('an expired task with an older outstanding lease rejects receipts and expires on polling', async () => {
      const { taskId } = await createLinuxHostAgentTask(runtimeId, 'host.info', actor);
      const claim = await claimExpectedTask(runtimeId, taskId);
      await pool.query("UPDATE linux_agent_tasks SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [taskId]);
      await assert.rejects(completeLinuxHostAgentTask(runtimeId, taskId, claim.leaseToken, receipt), /lease has expired/);
      assert.equal(await claimLinuxHostAgentTask(runtimeId), null);
      const { rows } = await pool.query('SELECT status, lease_token_sha256 FROM linux_agent_tasks WHERE id = $1', [taskId]);
      assert.ok(rows[0]?.status === 'expired' && rows[0].lease_token_sha256 === null, 'expired task must clear its lease');
    });

    await t.test('reclaim rotates the lease and revocation invalidates the new claim and credential', async () => {
      const { taskId } = await createLinuxHostAgentTask(runtimeId, 'host.info', actor);
      const first = await claimExpectedTask(runtimeId, taskId);
      await pool.query("UPDATE linux_agent_tasks SET lease_until = NOW() - INTERVAL '1 second' WHERE id = $1", [taskId]);
      const second = await claimExpectedTask(runtimeId, taskId);
      assert.ok(second.leaseToken !== first.leaseToken, 'reclaim must rotate the lease');
      await assert.rejects(completeLinuxHostAgentTask(runtimeId, taskId, first.leaseToken, receipt), /lease has expired/);
      const pending = await createLinuxHostAgentTask(runtimeId, 'disk.info', actor);
      assert.equal(await revokeLinuxHostAgent(runtimeId, actor), true);
      assert.equal(await authenticateLinuxHostAgent(runtimeId, authorization), false);
      await assert.rejects(completeLinuxHostAgentTask(runtimeId, taskId, second.leaseToken, receipt), /revoked/);
      await assert.rejects(claimLinuxHostAgentTask(runtimeId), /not online/);
      await assert.rejects(createLinuxHostAgentTask(runtimeId, 'host.info', actor), /revoked/);
      const rows = await listLinuxHostAgentTasks(runtimeId);
      assert.ok(rows.find(row => row.id === taskId)?.status === 'revoked');
      assert.ok(rows.find(row => row.id === pending.taskId)?.status === 'revoked');
      for (const id of completedTaskIds) {
        const row = rows.find(task => task.id === id);
        assert.ok(row?.status === 'succeeded' && row?.result_sha256 === canonicalResultDigest(results[row.action]),
          'revocation must retain completed receipts');
      }
    });
  } finally {
    await pool.query('DELETE FROM linux_runtime_registry WHERE id = $1', [runtimeId]);
  }
});
