import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssuranceProvenance, isReservedAssuranceReference } from './assurance-provenance';
import { canonicalize, type ProvenanceEvent } from './provenance';

const binding = {
  challenge: '1'.repeat(64), monitorDigest: '2'.repeat(64),
  evidenceBundleSha256: '3'.repeat(64), complete: false,
};
const actor = 'fixture:assurance';
function fixture() {
  const rows = new Map<string, ProvenanceEvent>();
  const ledger = {
    find: async (ref: string) => rows.get(ref) ?? null,
    append: async (ref: string, actorId: string, payload: Record<string, unknown>) => {
      const existing = rows.get(ref);
      if (existing) return existing;
      const base = {
        id: 'test-' + rows.size, sequence: rows.size + 1, type: 'evidence' as const,
        actorId, payload, externalRef: ref, previousHash: null, createdAt: '2026-01-01T00:00:00.000Z',
      };
      const event = { ...base, eventHash: createHash('sha256').update(canonicalize(base)).digest('hex') };
      rows.set(ref, event);
      return event;
    },
  };
  const open = (authorize = async () => true) => createAssuranceProvenance({ actor, authorize, ledger });
  return { rows, ledger, open };
}
const refused = /ASSURANCE_PROVENANCE_REFUSED/;

test('central challenge binding is idempotent and cannot be rebound by another instance', async () => {
  const f = fixture();
  const first = await f.open()(binding);
  const repeated = await f.open()(binding, first);
  assert.equal(repeated.eventHash, first.eventHash);
  assert.equal(repeated.retainedAnchorMatched, true);
  await assert.rejects(f.open()({ ...binding, monitorDigest: '4'.repeat(64) }), refused);
  const complete = { ...binding, complete: true };
  const final = await f.open()(complete);
  assert.equal((await f.open()(complete, final)).retainedAnchorMatched, true);
  await assert.rejects(f.open()({ ...complete, evidenceBundleSha256: '5'.repeat(64) }), refused);
  await assert.rejects(f.open()(binding), refused);
  assert.equal(f.rows.size, 2);
});

test('conflicting final pairs cannot both claim the same challenge', async () => {
  const f = fixture();
  const complete = { ...binding, complete: true };
  const results = await Promise.allSettled([f.open()(complete),
    f.open()({ ...complete, evidenceBundleSha256: '5'.repeat(64) })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.rows.size, 2);
});

test('revoked capacity or write authorization, corrupt row, and missing anchor fail closed', async () => {
  const f = fixture();
  await assert.rejects(f.open(async () => false)(binding), refused);
  assert.equal(f.rows.size, 0);
  const first = await f.open()(binding);
  const ref = [...f.rows.keys()][0];
  const original = f.rows.get(ref)!;
  f.rows.set(ref, { ...original, payload: { ...original.payload, monitorDigest: '5'.repeat(64) } });
  await assert.rejects(f.open()(binding), refused);
  f.rows.clear();
  await assert.rejects(f.open()(binding, first), refused);
  assert.equal(f.rows.size, 0);
  assert.equal(isReservedAssuranceReference(' Runtime-Assurance:V1:foo '), true);
  assert.equal(isReservedAssuranceReference('generic'), false);
});

test('a retained anchor must match the row returned by the once-only append', async () => {
  for (const [complete, advance] of [[false, false], [false, true], [true, false]]) {
    const f = fixture();
    const first = await f.open()({ ...binding, complete });
    const anchorRef = [...f.rows.keys()].find(ref => ref.endsWith(':' + first.phase))!;
    const originalAppend = f.ledger.append;
    f.ledger.append = async (ref, actorId, payload) => {
      if (ref === anchorRef) {
        const { eventHash: _oldHash, ...base } = f.rows.get(ref)!;
        const replacement = { ...base, id: base.id + '-replacement' };
        f.rows.set(ref, { ...replacement, eventHash: createHash('sha256').update(canonicalize(replacement)).digest('hex') });
      }
      return originalAppend(ref, actorId, payload);
    };
    await assert.rejects(f.open()({ ...binding, complete: complete || advance }, first), refused);
    if (!complete) assert.equal(f.rows.size, 1, 'a changed monitor anchor must not create a pair');
  }
});

test('a retained final pair cannot silently recreate its missing monitor reservation', async () => {
  const f = fixture();
  const complete = { ...binding, complete: true };
  const final = await f.open()(complete);
  const monitorRef = [...f.rows.keys()].find(ref => ref.endsWith(':monitor'))!;
  f.rows.delete(monitorRef);
  await assert.rejects(f.open()(complete, final), refused);
  assert.equal(f.rows.size, 1, 'missing primary must not be repaired by a replay');
});

test('a retained pair refuses a primary reservation that changes during replay', async () => {
  const f = fixture();
  const complete = { ...binding, complete: true };
  const final = await f.open()(complete);
  const monitorRef = [...f.rows.keys()].find(ref => ref.endsWith(':monitor'))!;
  const originalAppend = f.ledger.append;
  f.ledger.append = async (ref, actorId, payload) => {
    if (ref === monitorRef) {
      const { eventHash: _oldHash, ...base } = f.rows.get(ref)!;
      const replacement = { ...base, id: base.id + '-replacement' };
      f.rows.set(ref, { ...replacement, eventHash: createHash('sha256').update(canonicalize(replacement)).digest('hex') });
    }
    return originalAppend(ref, actorId, payload);
  };
  await assert.rejects(f.open()(complete, final), refused);
});

test('a final pair cannot silently recreate a missing monitor without a retained anchor', async () => {
  const f = fixture();
  const complete = { ...binding, complete: true };
  await f.open()(complete);
  const monitorRef = [...f.rows.keys()].find(ref => ref.endsWith(':monitor'))!;
  f.rows.delete(monitorRef);
  await assert.rejects(f.open()(complete), refused);
  assert.equal(f.rows.size, 1, 'an unanchored replay cannot recreate the primary');
  await assert.rejects(f.open()(binding), refused);
  assert.equal(f.rows.size, 1, 'an incomplete replay cannot recreate the primary either');
});
