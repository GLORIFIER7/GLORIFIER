import './assurance-provenance.test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { appendProvenanceEvent, appendProvenanceEventOnce, findProvenanceEvent, isProvenanceEventIntact, listProvenanceEvents, verifyProvenanceChain } from './provenance';

const timestamp = '2026-01-01T00:00:00.000Z';

// Independent fixed-shape serialization of the existing persisted v1 format.
// Optional absent refs historically hash as literal undefined; do not migrate
// or reinterpret prior digests in this verification-only change.
function fixture(sequence: number, previousHash: string | null) {
  const id = 'fixture-' + sequence;
  const serialized = '{"actorId":"fixture","createdAt":"' + timestamp
    + '","externalRef":undefined,"id":"' + id + '","payload":{},"previousHash":'
    + JSON.stringify(previousHash) + ',"sequence":' + sequence
    + ',"sourceRef":undefined,"type":"observation"}';
  return {
    id, sequence, previous_hash: previousHash,
    event_type: 'observation', actor_id: 'fixture', payload: {},
    source_ref: null, external_ref: null, created_at: timestamp,
    event_hash: createHash('sha256').update(serialized).digest('hex'),
  };
}

test('bounded verification reports its actual window, not an independent attestation', async t => {
  const oldUrl = process.env.DATABASE_URL;
  const oldEnv = process.env.NODE_ENV;
  process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1:1/fixture';
  process.env.NODE_ENV = 'test';
  t.after(() => {
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
    if (oldEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldEnv;
  });

  let rows: ReturnType<typeof fixture>[] = [];
  t.mock.method(Pool.prototype, 'query', async (sql: string, args?: unknown[]) => {
    if (sql.includes('ORDER BY sequence DESC LIMIT')) return { rows: rows.slice(0, Number(args?.[0])) };
    assert.match(sql, /CREATE TABLE IF NOT EXISTS/);
    return { rows: [] };
  });

  await t.test('empty evidence is explicitly distinguished', async () => {
    const result = await verifyProvenanceChain();
    assert.equal(result.ok, true, 'no mismatch in zero checked rows');
    assert.equal(result.checked, 0);
    assert.equal(result.scope, 'empty');
    assert.equal(result.firstCheckedSequence, null);
    assert.equal(result.independentlyAnchored, false);
  });

  const first = fixture(1, null);
  const second = fixture(2, first.event_hash);
  const third = fixture(3, second.event_hash);

  await t.test('valid bounded and genesis-start windows retain v1 digests', async () => {
    rows = [third, second, first];
    const recent = await verifyProvenanceChain(2);
    assert.equal(recent.ok, true);
    assert.equal(recent.scope, 'recent-window');
    assert.equal(recent.firstCheckedSequence, 2);
    assert.equal(recent.checked, 2);
    assert.equal(recent.latestHash, third.event_hash);
    assert.equal(recent.independentlyAnchored, false);

    const full = await verifyProvenanceChain();
    assert.equal(full.ok, true);
    assert.equal(full.scope, 'genesis-start');
    assert.equal(full.firstCheckedSequence, 1);
    assert.equal(full.independentlyAnchored, false);
  });

  await t.test('a self-consistent genesis row with a predecessor fails closed', async () => {
    rows = [fixture(1, 'f'.repeat(64))];
    const result = await verifyProvenanceChain();
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map(failure => failure.reason), ['genesis_previous_hash_invalid']);
  });

  await t.test('a persisted empty genesis predecessor is not normalized to null', async () => {
    rows = [{ ...first, previous_hash: '' }];
    const changed = await verifyProvenanceChain();
    assert.equal(changed.ok, false, 'a null digest does not validate the altered row');
    assert.deepEqual(changed.failures.map(failure => failure.reason), ['genesis_previous_hash_invalid', 'event_hash_mismatch']);
    assert.equal((await listProvenanceEvents())[0]?.previousHash, '');

    rows = [fixture(1, '')];
    const selfConsistent = await verifyProvenanceChain();
    assert.equal(selfConsistent.ok, false);
    assert.deepEqual(selfConsistent.failures.map(failure => failure.reason), ['genesis_previous_hash_invalid']);
  });

  await t.test('an empty predecessor in a later window is invalid, not missing', async () => {
    rows = [fixture(3, '')];
    const result = await verifyProvenanceChain(1);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map(failure => failure.reason), ['invalid_window_predecessor']);
    assert.equal((await listProvenanceEvents(1))[0]?.previousHash, '');
  });

  await t.test('a self-consistent link across a missing sequence fails closed', async () => {
    rows = [fixture(3, first.event_hash), first];
    const result = await verifyProvenanceChain();
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map(failure => failure.reason), ['sequence_discontinuity']);
  });

  await t.test('a ledger whose first rows are gone is not reported as a clean recent window', async () => {
    rows = [third, second];
    const whole = await verifyProvenanceChain();
    assert.equal(whole.ok, false, 'two rows cannot fill a window of 1000, so sequence 1 is missing');
    assert.deepEqual(whole.failures, [{ id: second.id, sequence: 2, reason: 'missing_genesis' }]);
    assert.equal(whole.firstCheckedSequence, 2);

    const oneShort = await verifyProvenanceChain(3);
    assert.deepEqual(oneShort.failures.map(failure => failure.reason), ['missing_genesis']);

    const full = await verifyProvenanceChain(2);
    assert.equal(full.ok, true, 'a full window may have older rows that it did not read');
    assert.equal(full.scope, 'recent-window');
  });

  await t.test('a later window must have a predecessor reference', async () => {
    rows = [fixture(3, null)];
    const result = await verifyProvenanceChain(1);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map(failure => failure.reason), ['missing_window_predecessor']);
  });

  await t.test('a later window must carry a well-formed predecessor digest', async () => {
    rows = [fixture(3, 'not-a-digest')];
    const result = await verifyProvenanceChain(1);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map(failure => failure.reason), ['invalid_window_predecessor']);
  });

  await t.test('non-positive and unsafe sequences cannot be accepted', async () => {
    for (const sequence of [0, Number.MAX_SAFE_INTEGER + 1]) {
      rows = [fixture(sequence, sequence === 0 ? null : 'f'.repeat(64))];
      const result = await verifyProvenanceChain();
      assert.equal(result.ok, false);
      assert.ok(result.failures.some(failure => failure.reason === 'invalid_sequence'));
    }
  });

  await t.test('persisted falsy payloads and empty references are not normalized into valid records', async () => {
    for (const alteration of [{ payload: false }, { payload: 0 }, { payload: null }, { payload: undefined }, { payload: '' }, { source_ref: '' }, { external_ref: '' }]) {
      rows = [{ ...first, ...alteration }] as typeof rows;
      const changed = await verifyProvenanceChain();
      assert.equal(changed.ok, false);
      assert.deepEqual(changed.failures.map(failure => failure.reason), ['event_hash_mismatch']);
    }
  });

  await t.test('existing content and link mismatch checks remain enforced', async () => {
    rows = [{ ...second, previous_hash: 'f'.repeat(64) }, first];
    const result = await verifyProvenanceChain();
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map(failure => failure.reason), ['previous_hash_mismatch', 'event_hash_mismatch']);
  });
});

test('an appended event reads back intact, and a once-only event is recorded once', async t => {
  const oldUrl = process.env.DATABASE_URL;
  const oldEnv = process.env.NODE_ENV;
  process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1:1/fixture';
  process.env.NODE_ENV = 'test';
  t.after(() => {
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
    if (oldEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldEnv;
  });

  // Keeps rows the way PostgreSQL does: the payload as JSON and an empty reference as NULL.
  const rows: Array<Record<string, any>> = [];
  const query = async (sql: string, args: any[] = []) => {
    if (sql.includes('INSERT INTO')) {
      const [id, sequence, event_type, actor_id, payload, source_ref, external_ref, previous_hash, event_hash, created_at] = args;
      rows.push({ id, sequence, event_type, actor_id, payload: JSON.parse(payload), source_ref, external_ref, previous_hash, event_hash, created_at });
      return { rows: [] };
    }
    if (sql.includes('external_ref = $2')) return { rows: rows.filter(row => row.event_type === args[0] && row.external_ref === args[1]).slice(0, 1) };
    if (sql.includes('ORDER BY sequence DESC LIMIT 1')) return { rows: rows.slice(-1) };
    if (sql.includes('ORDER BY sequence DESC LIMIT $1')) return { rows: [...rows].reverse().slice(0, args[0]) };
    return { rows: [] };
  };
  t.mock.method(Pool.prototype, 'query', query);
  t.mock.method(Pool.prototype, 'connect', async () => ({ query, release() {} }));

  // An evidence node without a payload, a date and an empty reference are all stored differently
  // from how they were passed in. None of that is tampering.
  await appendProvenanceEvent('observation', 'fixture', { evidenceNodeId: 'n1', payload: undefined, seenAt: new Date(timestamp) }, { sourceRef: '' });
  await appendProvenanceEvent('evidence', 'fixture', { nested: { gone: undefined, kept: null } });
  const chain = await verifyProvenanceChain();
  assert.deepEqual(chain.failures, []);
  assert.equal(chain.checked, 2);

  // Legacy empty-object payloads must remain valid; only a changed stored value fails.
  const empty = await appendProvenanceEvent('observation', 'fixture', {});
  assert.equal(isProvenanceEventIntact(empty), true);
  assert.equal((await verifyProvenanceChain()).ok, true);

  const first = await appendProvenanceEventOnce('evidence', 'fixture', { total: 1 }, 'mission:1:receipt');
  const again = await appendProvenanceEventOnce('evidence', 'fixture', { total: 2 }, 'mission:1:receipt');
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.event.id, first.event.id);
  assert.equal(rows.length, 4);
  const found = await findProvenanceEvent('evidence', 'mission:1:receipt');
  assert.deepEqual(found?.payload, { total: 1 });
  assert.equal(isProvenanceEventIntact(found!), true);
  assert.equal(isProvenanceEventIntact({ ...found!, payload: { total: 2 } }), false);
  assert.equal(await findProvenanceEvent('evidence', 'mission:2:receipt'), null);
  await assert.rejects(appendProvenanceEventOnce('evidence', 'fixture', {}, ' '), /external reference/);
});


test('a lost provenance commit and failed rollback preserve the original error and discard the connection', async t => {
  const oldUrl = process.env.DATABASE_URL;
  const oldEnv = process.env.NODE_ENV;
  process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1:1/fixture';
  process.env.NODE_ENV = 'test';
  t.after(() => {
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
    if (oldEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldEnv;
  });
  t.mock.method(Pool.prototype, 'query', async () => ({ rows: [] }));
  const commitError = new Error('fixture commit outcome unknown');
  const rollbackError = new Error('fixture connection lost');
  const released: boolean[] = [];
  const calls: string[] = [];
  t.mock.method(Pool.prototype, 'connect', async () => ({
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'COMMIT') throw commitError;
      if (sql === 'ROLLBACK') throw rollbackError;
      return { rows: [] };
    },
    release(discard?: boolean) { released.push(Boolean(discard)); },
  }));
  await assert.rejects(appendProvenanceEventOnce('evidence', 'fixture', {}, 'mission:fixture:receipt'), error => error === commitError);
  assert.deepEqual(calls.slice(-2), ['COMMIT', 'ROLLBACK']);
  assert.equal(calls.filter(sql => sql.includes('INSERT INTO glorifier_provenance_events')).length, 1, 'do not replay uncertain writes');
  assert.deepEqual(released, [true]);
});
