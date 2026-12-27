import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import { listProvenanceEvents, verifyProvenanceChain } from './provenance';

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

  await t.test('existing content and link mismatch checks remain enforced', async () => {
    rows = [{ ...second, previous_hash: 'f'.repeat(64) }, first];
    const result = await verifyProvenanceChain();
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map(failure => failure.reason), ['previous_hash_mismatch', 'event_hash_mismatch']);
  });
});
