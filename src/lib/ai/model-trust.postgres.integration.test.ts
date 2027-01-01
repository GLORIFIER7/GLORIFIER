import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { Pool } from 'pg';

// Each invocation uses the shipped model trust implementation in a fresh process
// with its own real connection pool. The parent independently reads persisted
// SQL records, not the implementation's returned objects. No provider is called.
const worker = `
  import assert from 'node:assert/strict';
  import { getPostgresPool } from './src/lib/db/postgres.ts';
  import { getModelTrust, initializeModelTrustRegistry, modelCanRun,
    recordModelSecurityEvent, registerOrObserveModel, setModelTrustStatus } from './src/lib/ai/model-trust.ts';
  const provider = 'fixture';
  const model = 'concurrent-v1';
  const event = (model, evidenceRef, severity = 'warning') => recordModelSecurityEvent({
    provider, model, eventType: 'policy_violation', severity, evidenceRef,
  });
  try {
    await initializeModelTrustRegistry();
    switch (process.argv[1]) {
      case 'concurrent-events': {
        const results = await Promise.all(Array.from({ length: 4 }, (_, index) => event(model, 'fixture-event-' + index)));
        assert.deepEqual(results.map(record => record.violationCount).sort(), [1, 2, 3, 4]);
        assert.equal(modelCanRun(await getModelTrust(provider, model)), false);
        break;
      }
      case 'rollback-events': {
        const rejected = error => error?.code === '23514'; // CHECK violation, not a mocked query failure
        await assert.rejects(event(model, 'fixture-rejected-event'), rejected);
        await assert.rejects(event('never-registered-v1', 'fixture-rejected-event'), rejected);
        break;
      }
      case 'containment-race': {
        const target = 'containment-v1';
        assert.equal(modelCanRun(await registerOrObserveModel({ provider, model: target })), true);
        const operations = await Promise.allSettled([
          setModelTrustStatus(provider, target, 'degraded', 'fixture'),
          setModelTrustStatus(provider, target, 'quarantined', 'fixture'),
          registerOrObserveModel({ provider, model: target }),
          event(target, 'fixture-concurrent-warning'),
          registerOrObserveModel({ provider, model: target }),
        ]);
        // If quarantine wins the row lock first, a subsequent degradation is
        // necessarily refused. Every other operation must complete normally.
        if (operations[0].status === 'rejected') {
          assert.match(String(operations[0].reason), /Containment cannot clear a quarantine/);
        }
        assert.ok(operations.slice(1).every(result => result.status === 'fulfilled'));
        assert.equal((await getModelTrust(provider, target))?.status, 'quarantined');
        assert.equal(modelCanRun(await getModelTrust(provider, target)), false);
        await assert.rejects(setModelTrustStatus(provider, target, 'trusted'), /separate verified human authorization/);
        await assert.rejects(setModelTrustStatus(provider, target, 'degraded'), /cannot clear a quarantine/);
        assert.equal((await registerOrObserveModel({ provider, model: target })).status, 'quarantined');
        break;
      }
      case 'lost-race': {
        // PostgreSQL can report the id as a duplicate when another writer replaces
        // the row in the middle of an upsert. Refuse exactly that once per call.
        const pool = getPostgresPool();
        const query = pool.query;
        const refuse = constraint => {
          let refused = 0;
          pool.query = function (sql, ...rest) {
            if (refused || !/INSERT INTO ai_model_trust_registry/.test(String(sql))) return query.call(this, sql, ...rest);
            refused += 1;
            return Promise.reject(Object.assign(new Error('duplicate key'), { code: '23505', constraint }));
          };
        };
        const target = 'lost-race-v1';
        refuse('ai_model_trust_registry_pkey');
        assert.equal((await registerOrObserveModel({ provider, model: target })).status, 'probation');
        refuse('ai_model_trust_registry_pkey');
        assert.equal((await event(target, 'fixture-lost-race')).violationCount, 1);
        refuse('ai_model_trust_registry_pkey');
        assert.equal((await setModelTrustStatus(provider, target, 'quarantined', 'fixture')).status, 'quarantined');
        refuse('fixture_other_constraint');
        await assert.rejects(registerOrObserveModel({ provider, model: target }), /duplicate key/);
        pool.query = query;
        break;
      }
      case 'rollback-containment': {
        const existing = await registerOrObserveModel({ provider, model: 'rollback-containment-v1' });
        assert.equal(existing.status, 'probation');
        await assert.rejects(setModelTrustStatus(provider, existing.model, 'quarantined', 'fixture-rejected-actor'),
          error => error?.code === '23514');
        const unchanged = await getModelTrust(provider, existing.model);
        assert.equal(unchanged?.status, 'probation');
        assert.deepEqual(unchanged?.metadata, {});
        break;
      }
      case 'restart': {
        const observed = await getModelTrust(provider, model);
        assert.equal(observed?.status, 'quarantined');
        assert.equal(observed?.riskScore, 60);
        assert.equal(observed?.violationCount, 4);
        assert.equal(modelCanRun(observed), false);
        const revoked = await getModelTrust(provider, 'containment-v1');
        assert.equal(revoked?.status, 'quarantined');
        assert.equal(modelCanRun(revoked), false);
        assert.equal(await getModelTrust(provider, 'never-registered-v1'), null);
        break;
      }
      default: throw new Error('Unknown fixture operation');
    }
  } finally { await getPostgresPool().end(); }
`;

test('PostgreSQL GATS model trust lifecycle persists atomic security events and containment', { timeout: 60_000 }, async t => {
  const connectionString = process.env.AGENT_STATE_TEST_DATABASE_URL;
  if (!connectionString || connectionString === process.env.DATABASE_URL) {
    throw new Error('GATS integration requires a separate AGENT_STATE_TEST_DATABASE_URL.');
  }
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.pathname !== '/glorifier_test' || url.search || url.hash) {
    throw new Error('GATS integration requires the isolated loopback glorifier_test database.');
  }
  const schema = 'gats_model_trust_test_' + randomUUID().replace(/-/g, '');
  const admin = new Pool({ connectionString, max: 1 });
  let created = false;
  let reader: Pool | undefined;
  try {
    url.username ||= (await admin.query('SELECT current_user AS name')).rows[0].name;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    url.searchParams.set('options', '-c search_path=' + schema);
    reader = new Pool({ connectionString: url.toString(), max: 1 });
    assert.equal((await reader.query('SELECT current_schema() AS name')).rows[0].name, schema);
    const runWorker = async (scenario: string) => {
      const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', worker, scenario], {
        env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: url.toString(), DB_POOL_MAX: '5' },
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      try {
        const [code, signal] = await once(child, 'exit', { signal: AbortSignal.timeout(15_000) });
        assert.equal(code, 0, `GATS fixture ${scenario} exited with status ${code} / ${signal}`);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill('SIGKILL');
          await exited;
        }
      }
    };
    const trust = async (model: string) => (await reader!.query(
      'SELECT id,status,risk_score,violation_count,metadata FROM ai_model_trust_registry WHERE provider=$1 AND model=$2',
      ['fixture', model])).rows;
    const events = async (id: string) => (await reader!.query(
      'SELECT id,event_type,severity,evidence_ref,details FROM ai_model_security_events WHERE model_id=$1 ORDER BY id', [id])).rows;

    await t.test('concurrent security incidents are counted exactly once and quarantine persists', async () => {
      await runWorker('concurrent-events');
      const [row] = await trust('concurrent-v1');
      assert.ok(row);
      assert.deepEqual([row.status, row.risk_score, row.violation_count], ['quarantined', 60, 4]);
      const receipts = await events(row.id);
      assert.equal(receipts.length, 4);
      assert.equal(new Set(receipts.map(record => record.id)).size, 4);
      assert.deepEqual(receipts.map(record => record.evidence_ref).sort(),
        ['fixture-event-0', 'fixture-event-1', 'fixture-event-2', 'fixture-event-3']);
      assert.ok(receipts.every(record => record.event_type === 'policy_violation' && record.severity === 'warning'));
    });

    await t.test('real event constraint failure rolls back both existing-model updates and a new-model insert', async () => {
      const before = await trust('concurrent-v1');
      assert.equal(before.length, 1);
      const receipts = await events(before[0].id);
      await reader!.query("ALTER TABLE ai_model_security_events ADD CONSTRAINT fixture_event_rejection CHECK (evidence_ref IS DISTINCT FROM 'fixture-rejected-event')");
      try { await runWorker('rollback-events'); }
      finally { await reader!.query('ALTER TABLE ai_model_security_events DROP CONSTRAINT fixture_event_rejection'); }
      assert.deepEqual(await trust('concurrent-v1'), before);
      assert.deepEqual(await events(before[0].id), receipts);
      assert.deepEqual(await trust('never-registered-v1'), []);
    });

    await t.test('concurrent containment cannot be undone by degradation, observation or unapproved reinstatement', async () => {
      await runWorker('containment-race');
      const [row] = await trust('containment-v1');
      assert.ok(row);
      assert.deepEqual([row.status, row.risk_score, row.violation_count], ['quarantined', 15, 1]);
      const receipts = await events(row.id);
      assert.equal(receipts.filter(record => record.evidence_ref === 'fixture-concurrent-warning').length, 1);
      assert.equal(receipts.filter(record => record.details.action === 'containment' && record.details.status === 'quarantined').length, 1);
      assert.ok(receipts.every(record => record.details.status !== 'trusted'));
      const degradationEvents = receipts.filter(record => record.details.status === 'degraded');
      assert.ok(degradationEvents.length <= 1, 'only the concurrent degradation can have committed');
      assert.equal(receipts.length, 2 + degradationEvents.length);
    });

    await t.test('an upsert that lost a race is repeated once and counted once', async () => {
      await runWorker('lost-race');
      const [row] = await trust('lost-race-v1');
      assert.ok(row);
      assert.deepEqual([row.status, row.risk_score, row.violation_count], ['quarantined', 15, 1]);
      assert.equal((await events(row.id)).length, 2);
    });

    await t.test('a failed containment receipt cannot commit the corresponding state transition', async () => {
      await reader!.query("ALTER TABLE ai_model_security_events ADD CONSTRAINT fixture_containment_rejection CHECK (details->>'actor' IS DISTINCT FROM 'fixture-rejected-actor')");
      try { await runWorker('rollback-containment'); }
      finally { await reader!.query('ALTER TABLE ai_model_security_events DROP CONSTRAINT fixture_containment_rejection'); }
      const [row] = await trust('rollback-containment-v1');
      assert.ok(row);
      assert.deepEqual([row.status, row.risk_score, row.violation_count, row.metadata], ['probation', 0, 0, {}]);
      assert.deepEqual(await events(row.id), []);
    });

    await t.test('a new process and pool read durable quarantine and continue to deny execution', async () => {
      await runWorker('restart');
      const [row] = await trust('concurrent-v1');
      assert.equal((await events(row.id)).length, 4);
      assert.equal((await trust('containment-v1'))[0]?.status, 'quarantined');
    });
  } finally {
    try { await reader?.end(); }
    finally {
      try { if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
      finally { await admin.end(); }
    }
  }
});
