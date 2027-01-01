import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Pool } from 'pg';
import { formatMemoryBundle, maxBundleLines, memoryRevisionSha256, parseMemoryBundle, type MemoryRecordV2 } from './memory-record-v2';
import { createPostgresMemoryTransaction } from './postgres-memory-adapter';
import { CheckpointHistory, checkpointFormat, resumeCheckpoint, type Checkpoint } from './portable-checkpoint';
import { PostgresMemoryHistoryStore, type MemoryDraft, type MemoryTransaction } from './postgres-memory-history';

// Refuse anything but the disposable local fixture before a pool exists.
const connectionString = process.env.MEMORY_TEST_DATABASE_URL ?? '';
const target = new URL(connectionString || 'postgresql://missing');
if (connectionString === process.env.DATABASE_URL || !['localhost', '127.0.0.1'].includes(target.hostname) ||
    target.pathname !== '/glorifier_test' || target.password || target.search) {
  throw new Error('MEMORY_TEST_DATABASE_URL must be the local, disposable glorifier_test database');
}
const pool = new Pool({ connectionString, max: 12 });
const transaction = createPostgresMemoryTransaction(pool);
let now = new Date('2026-12-28T00:00:00.000Z');
const store = new PostgresMemoryHistoryStore(transaction, () => now);

const mine = { tenantId: 'glorifier', subjectId: 'agent-1' };
const theirs = { tenantId: 'someone-else', subjectId: 'agent-1' };
const draft = (memoryKey: string, changes: Partial<MemoryDraft> = {}): MemoryDraft => ({
  ...mine, memoryKey, category: 'fact', content: `Text of ${memoryKey}`, sourceRef: 'docs/SECURITY.md',
  classification: 'internal', ...changes,
});
const digest = (record: MemoryRecordV2 | null) => memoryRevisionSha256(record!);
const stored = async (item: MemoryDraft) => {
  const { outcome, record } = await store.create(item);
  assert.equal(outcome, 'stored');
  return record!;
};
/** Append one more revision and return it. A refused revision fails here with its outcome. */
const revised = async (item: MemoryDraft, previous: MemoryRecordV2) => {
  const { outcome, record } = await store.revise(item, digest(previous));
  assert.equal(outcome, 'stored');
  assert.ok(record);
  return record;
};
const everything = async () => {
  const revisions = await pool.query('SELECT * FROM glorifier_memory_revisions ORDER BY tenant_id, subject_id, memory_key, version');
  const heads = await pool.query('SELECT * FROM glorifier_memory_heads ORDER BY tenant_id, subject_id, memory_key');
  return { revisions: revisions.rows, heads: heads.rows };
};

before(async () => {
  await pool.query('DROP TABLE IF EXISTS glorifier_memory_heads, glorifier_memory_revisions');
  await Promise.all(Array.from({ length: 8 }, () => store.initialize()));
});
beforeEach(async () => {
  now = new Date('2026-12-28T00:00:00.000Z');
  await pool.query('TRUNCATE glorifier_memory_heads, glorifier_memory_revisions');
});
after(() => pool.end());

test('get and revise refuse a corrupted current line without altering storage', async () => {
  const first = await stored(draft('note'));
  await pool.query(`UPDATE glorifier_memory_revisions SET line = replace(line, 'Text of', 'Text off')`);
  const corrupt = await everything();
  await assert.rejects(store.get(mine, 'note'), /stored memory head integrity check failed/);
  await assert.rejects(store.revise(draft('note', { content: 'replacement' }), digest(first)), /stored memory head integrity check failed/);
  assert.deepEqual(await everything(), corrupt);
});

test('get and revise refuse a dangling memory head', async () => {
  const first = await stored(draft('note'));
  await pool.query('DELETE FROM glorifier_memory_revisions');
  const corrupt = await everything();
  await assert.rejects(store.get(mine, 'note'), /stored memory head integrity check failed/);
  await assert.rejects(store.revise(draft('note', { content: 'replacement' }), digest(first)), /stored memory head integrity check failed/);
  assert.deepEqual(await everything(), corrupt);
  assert.equal(await store.get(mine, 'absent'), null);
});

test('create never overwrites, and a repeated create after a lost reply is harmless', async () => {
  const first = await stored(draft('note'));
  now = new Date('2026-12-28T00:01:00.000Z');
  assert.deepEqual(await store.create(draft('note')), { outcome: 'unchanged', record: first });
  assert.deepEqual(await store.create(draft('note', { content: 'other' })), { outcome: 'conflict', record: first });
  assert.deepEqual(await store.create(draft('copy', { content: first.content })), { outcome: 'duplicate', record: first });
  assert.deepEqual(await store.get(mine, 'note'), first);
  assert.equal(await store.get(mine, 'copy'), null);
  await assert.rejects(store.create(draft('../escape')), /invalid memoryKey/);
  await assert.rejects(store.create(draft('bad', { content: '\ud800' })), /content/);
});

test('revisions keep one record ID and a linked history; a stale or repeated write is recognized', async () => {
  const first = await stored(draft('note'));
  now = new Date('2026-12-27T00:00:00.000Z'); // the clock moved back
  const second = await store.revise(draft('note', { content: 'second' }), digest(first));
  assert.equal(second.outcome, 'stored');
  assert.deepEqual([second.record!.version, second.record!.recordId, second.record!.supersedesSha256, second.record!.updatedAt],
    [2, first.recordId, digest(first), first.updatedAt]);
  assert.deepEqual(await store.revise(draft('note', { content: 'second' }), digest(first)), { outcome: 'unchanged', record: second.record });
  assert.deepEqual(await store.revise(draft('note', { content: 'stale' }), digest(first)), { outcome: 'conflict', record: second.record });
  assert.deepEqual(await store.revise(draft('absent'), digest(first)), { outcome: 'conflict', record: null });
  const other = await stored(draft('other'));
  assert.deepEqual(await store.revise(draft('note', { content: other.content }), digest(second.record)), { outcome: 'duplicate', record: other });
  const back = await store.revert(mine, 'note', 1, digest(second.record));
  assert.deepEqual([back.outcome, back.record!.version, back.record!.content], ['stored', 3, first.content]);
  assert.deepEqual((await store.history(mine, 'note')).map(record => record.version), [3, 2, 1]);
  assert.equal((await store.revert(mine, 'note', 9, digest(back.record))).outcome, 'conflict');
});

test('twelve writers at once: one create, one revision and one statement win', async () => {
  const creates = await Promise.all(Array.from({ length: 12 }, (_, i) => store.create(draft('race', { content: `writer ${i}` }))));
  assert.equal(creates.filter(write => write.outcome === 'stored').length, 1);
  assert.equal(creates.filter(write => write.outcome === 'conflict').length, 11);
  const winner = creates.find(write => write.outcome === 'stored')!.record!;
  const revisions = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    store.revise(draft('race', { content: `revision ${i}` }), digest(winner))));
  assert.equal(revisions.filter(write => write.outcome === 'stored').length, 1);
  assert.equal(revisions.filter(write => write.outcome === 'conflict').length, 11);
  assert.deepEqual((await store.history(mine, 'race')).map(record => record.version), [2, 1]);
  const copies = await Promise.all(Array.from({ length: 12 }, (_, i) => store.create(draft(`copy-${i}`, { content: 'the same statement' }))));
  assert.equal(copies.filter(write => write.outcome === 'stored').length, 1);
  assert.equal(copies.filter(write => write.outcome === 'duplicate').length, 11);
  // Revising twelve different records to one statement reaches the unique index, not only the check before it.
  const drafts = await Promise.all(Array.from({ length: 12 }, (_, i) => stored(draft(`many-${i}`))));
  const merged = await Promise.all(drafts.map(record => store.revise({ ...record, content: 'they all say this' }, digest(record))));
  assert.equal(merged.filter(write => write.outcome === 'stored').length, 1);
  assert.equal(merged.filter(write => write.outcome === 'duplicate').length, 11);
});

test('two owners with the same keys and text stay apart in every operation', async () => {
  const own = await stored(draft('shared', { content: 'the same words' }));
  const foreign = await stored(draft('shared', { ...theirs, content: 'the same words' }));
  const hidden = await stored(draft('theirs-only', { ...theirs, content: 'private to someone else' }));
  assert.notEqual(own.recordId, foreign.recordId);
  assert.equal(await store.get(mine, 'theirs-only'), null);
  assert.deepEqual(await store.history(mine, 'theirs-only'), []);
  assert.deepEqual((await store.search(mine, 'private')).records, []);
  assert.deepEqual((await store.search({ ...mine, subjectId: 'agent-2' }, 'words')).records, []);
  assert.equal(await store.erase(mine, 'theirs-only', digest(hidden)), false);
  assert.equal((await store.revise({ ...hidden, ...mine, content: 'taken over' }, digest(hidden))).outcome, 'conflict');
  const { bundle } = await store.exportBundle(mine);
  assert.deepEqual(parseMemoryBundle(bundle, mine.tenantId, mine.subjectId), [own]);
  assert.equal(bundle.includes('someone-else'), false);
  await assert.rejects(store.planImport(theirs, bundle), /outside the expected scope/);
  assert.equal(await store.erase(mine, 'shared', digest(own)), true);
  assert.deepEqual(await store.get(theirs, 'shared'), foreign);
});

test('search is literal, bounded per call, complete over calls, and skips what expired or was replaced', async () => {
  const lines = Array.from({ length: 1_203 }, (_, i) => ({ ...draft(`k${String(i).padStart(4, '0')}`), content: `row ${i}` }));
  const records = lines.map((item, i) => ({
    ...item, sourceRevision: null, sourceSha256: null, expiresAt: i === 7 ? '2026-12-28T00:00:00.000Z' : null,
    status: 'NOT VERIFIED', format: 'glorifier-memory-v2', recordId: `mem_${i.toString(16).padStart(32, '0')}`, version: 1,
    supersedesSha256: null, createdAt: '2026-12-01T00:00:00.000Z',
    // Many equal timestamps, so the cursor must also use the key.
    updatedAt: `2026-12-${String(1 + (i % 3)).padStart(2, '0')}T00:00:00.000Z`,
    content: i % 100 === 7 ? `100%_Needle ${i}` : item.content,
  })) as MemoryRecordV2[];
  const bundle = formatMemoryBundle(records);
  await store.applyImport(mine, bundle, (await store.planImport(mine, bundle)).planSha256);
  const searchAll = async (text: string, limit: number): Promise<string[]> => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let calls = 0; calls < 20; calls += 1) {
      const page = await store.search(mine, text, limit, cursor);
      assert.ok(page.scanned <= 500 && page.records.length <= limit);
      seen.push(...page.records.map(record => record.memoryKey));
      cursor = page.cursor;
      if (!cursor) return seen;
    }
    throw new Error('the search never ended');
  };
  const expected = records.filter((record, i) => i % 100 === 7 && i !== 7)
    .sort((a, b) => (a.updatedAt === b.updatedAt ? (a.memoryKey < b.memoryKey ? -1 : 1) : a.updatedAt < b.updatedAt ? 1 : -1));
  for (const limit of [1, 3, 100]) {
    assert.deepEqual(await searchAll('100%_nEEdle', limit), expected.map(record => record.memoryKey));
  }
  assert.equal((await searchAll('%', 100)).length, 11, 'a percent sign is text, not a wildcard');
  assert.deepEqual(await searchAll('K0007', 5), [], 'an expired record is not found by its key either');
  assert.deepEqual(await searchAll('K0008', 5), ['k0008']);
  await store.revise(draft('k0107', { content: 'replaced' }), digest(await store.get(mine, 'k0107')));
  assert.deepEqual(await searchAll('needle 107', 100), []);
  await assert.rejects(store.search(mine, ' '), /invalid memory query/);
  const plan = await transaction(async query => {
    await query('SET LOCAL enable_seqscan = off');
    return query(`EXPLAIN SELECT memory_key FROM glorifier_memory_heads WHERE tenant_id = 'glorifier' AND subject_id = 'agent-1'
      ORDER BY updated_at DESC, memory_key LIMIT 500`);
  });
  assert.match(JSON.stringify(plan.rows), /idx_glorifier_memory_heads_recency/);
});

test('backup and restore give the same bytes, and an import applies only the plan that was reviewed', async () => {
  const first = await stored(draft('note', { classification: 'restricted', expiresAt: '2027-01-01T00:00:00.000Z' }));
  await store.revise(draft('note', { content: 'ສະບາຍດີ 😀 "\\\n' }), digest(first));
  await stored(draft('zebra', { sourceRevision: '1dc7ee1', sourceSha256: 'ab'.repeat(32) }));
  const saved = await store.exportBundle(mine);
  const contents = await everything();
  await pool.query('TRUNCATE glorifier_memory_heads, glorifier_memory_revisions');
  const plan = await store.planImport(mine, saved.bundle);
  assert.deepEqual(plan.add, [{ memoryKey: 'note', fromVersion: 1, toVersion: 2 }, { memoryKey: 'zebra', fromVersion: 1, toVersion: 1 }]);
  assert.deepEqual((await everything()).heads, [], 'planning must not write');
  await assert.rejects(store.applyImport(mine, saved.bundle, 'f'.repeat(64)), /reviewed plan/);
  await store.applyImport(mine, saved.bundle, plan.planSha256);
  assert.deepEqual(await everything(), contents);
  assert.deepEqual(await store.exportBundle(mine), saved);
  const again = await store.planImport(mine, saved.bundle);
  assert.deepEqual([again.add, again.conflicts, again.unchangedRevisions], [[], [], 3]);
  await assert.rejects(store.applyImport(mine, saved.bundle, plan.planSha256), /reviewed plan/, 'an old plan cannot be replayed');
  await store.applyImport(mine, saved.bundle, again.planSha256);
  assert.deepEqual(await everything(), contents);
});

for (const operation of ['erase', 'revise']) {
  test(`an imported duplicate is still found after ${operation} of its indexed copy`, async () => {
    const first = await stored(draft('first'));
    const copy = { ...first, memoryKey: 'imported', recordId: `mem_${'1'.repeat(32)}` };
    const bundle = formatMemoryBundle([first, copy]);
    await store.applyImport(mine, bundle, (await store.planImport(mine, bundle)).planSha256);
    if (operation === 'erase') assert.equal(await store.erase(mine, first.memoryKey, digest(first)), true);
    else assert.equal((await store.revise({ ...first, content: 'changed' }, digest(first))).outcome, 'stored');

    const other = await stored(draft('other'));
    const duplicate = { outcome: 'duplicate', record: copy };
    assert.deepEqual(await store.create(draft('new', { content: first.content })), duplicate);
    assert.deepEqual(await store.revise({ ...other, content: first.content }, digest(other)), duplicate);
    assert.equal(await store.get(mine, 'new'), null);
    assert.deepEqual(await store.get(mine, 'other'), other);
    await stored(draft('new-source', { content: first.content, sourceRef: 'elsewhere' }));
    await stored(draft('new-category', { content: first.content, category: 'decision' }));
    await stored(draft('other-tenant', { ...theirs, content: first.content }));
    assert.equal(await store.erase(mine, copy.memoryKey, digest(copy)), true);
    assert.equal((await store.create(draft('new', { content: first.content }))).outcome, 'stored');
  });
}

test('an import that forks, reuses a record ID or lost a race changes nothing', async () => {
  const first = await stored(draft('note'));
  const ours = (await store.revise(draft('note', { content: 'ours' }), digest(first))).record!;
  const contents = await everything();
  const revise = (previous: MemoryRecordV2, content: string) =>
    ({ ...previous, content, version: previous.version + 1, supersedesSha256: digest(previous) });
  const fork = revise(first, 'fork');
  const extra = { ...first, memoryKey: 'aaa', recordId: `mem_${'0'.repeat(32)}`, content: 'extra' };
  for (const [records, reason] of [
    [[extra, first, fork, revise(fork, 'later')], /different/],
    [[extra, revise(fork, 'later')], /does not follow/],
    [[extra, { ...first, memoryKey: 'note-2', content: 'moved' }], /belongs to another key/],
  ] as Array<[MemoryRecordV2[], RegExp]>) {
    const bundle = formatMemoryBundle(records);
    const plan = await store.planImport(mine, bundle);
    assert.equal(plan.conflicts.length, 1);
    assert.match(plan.conflicts[0].reason, reason);
    await assert.rejects(store.applyImport(mine, bundle, plan.planSha256), /1 conflict/);
    assert.deepEqual(await everything(), contents);
  }
  // A bundle may start at the next revision, because its digest proves what it follows.
  const next = formatMemoryBundle([revise(ours, 'next')]);
  const plan = await store.planImport(mine, next);
  await store.revise(draft('note', { content: 'someone was faster' }), digest(ours));
  await assert.rejects(store.applyImport(mine, next, plan.planSha256), /reviewed plan/);
  assert.equal((await store.get(mine, 'note'))!.content, 'someone was faster');
});

test('a linked import cannot start with a missing predecessor, but a migrated anchor can', async () => {
  const first = await stored(draft('note'));
  const next = { ...first, content: 'later', version: 2, supersedesSha256: digest(first) };
  assert.equal(await store.erase(mine, 'note', digest(first)), true);
  const unrelated = await stored(draft('unrelated'));
  const before = await everything();
  const bundle = formatMemoryBundle([next]);
  const plan = await store.planImport(mine, bundle);
  assert.deepEqual(plan.add, []);
  assert.equal(plan.conflicts.length, 1);
  assert.match(plan.conflicts[0].reason, /predecessor/);
  await assert.rejects(store.applyImport(mine, bundle, plan.planSha256), /conflict/);
  assert.deepEqual(await everything(), before);
  const legacy = { ...next, supersedesSha256: null };
  const anchor = formatMemoryBundle([legacy]);
  await store.applyImport(mine, anchor, (await store.planImport(mine, anchor)).planSha256);
  assert.deepEqual(await store.history(mine, 'note'), [legacy]);
  assert.deepEqual(await store.history(mine, 'note', 1, 2), []);
  assert.deepEqual(await store.history(mine, 'note', 1, 1), []);
  const revised = await store.revise(draft('note', { content: 'after migrated anchor' }), digest(legacy));
  assert.equal(revised.outcome, 'stored');
  assert.deepEqual(await store.history(mine, 'note', 1, 1), []);
  assert.deepEqual(await store.get(mine, 'unrelated'), unrelated);
});

test('the maximum safe revision is visible on the first history page and an explicit cursor remains exclusive', async () => {
  const first = await stored(draft('large-version'));
  assert.equal(await store.erase(mine, first.memoryKey, digest(first)), true);
  const legacy = { ...first, version: Number.MAX_SAFE_INTEGER };
  const anchor = formatMemoryBundle([legacy]);
  await store.applyImport(mine, anchor, (await store.planImport(mine, anchor)).planSha256);
  assert.deepEqual(await store.history(mine, first.memoryKey), [legacy]);
  assert.deepEqual(await store.history(mine, first.memoryKey, 1, Number.MAX_SAFE_INTEGER), []);
  assert.deepEqual(await store.revert(mine, first.memoryKey, 1, digest(legacy)), { outcome: 'conflict', record: legacy });
  await assert.rejects(store.history(mine, first.memoryKey, 1, Number.MAX_SAFE_INTEGER + 1), /invalid memory history cursor/);
  assert.deepEqual(await store.get(mine, first.memoryKey), legacy);
});

test('an erase cannot remove the reviewed history between planning and appending a revision', async () => {
  const first = await stored(draft('note'));
  const next = { ...first, content: 'later', version: 2, supersedesSha256: digest(first) };
  const bundle = formatMemoryBundle([next]);
  const preview = new PostgresMemoryHistoryStore(work => transaction(async query => {
    await query('SET TRANSACTION READ ONLY');
    return work(query);
  }));
  const plan = await preview.planImport(mine, bundle);
  const eraser = new PostgresMemoryHistoryStore(work => transaction(async query => {
    await query("SET LOCAL lock_timeout = '100ms'");
    return work(query);
  }));
  let attempted = false;
  const importer = new PostgresMemoryHistoryStore(work => transaction(query => work(async (sql, values) => {
    // Pause the import before its first write. A second transaction must wait for the head.
    if (sql.includes('INSERT INTO glorifier_memory_revisions')) {
      attempted = true;
      await assert.rejects(eraser.erase(mine, 'note', digest(first)), { code: '55P03' });
    }
    return query(sql, values);
  })));
  await importer.applyImport(mine, bundle, plan.planSha256);
  assert.equal(attempted, true);
  assert.equal(await store.erase(mine, 'note', digest(first)), false);
  assert.deepEqual(await store.history(mine, 'note'), [next, first]);
  assert.deepEqual(await store.get(mine, 'note'), next);
});

test('apply uses a repeatable snapshot and refuses a concurrent writer without replay or partial writes', async () => {
  const first = await stored(draft('note'));
  const next = { ...first, content: 'reviewed', version: 2, supersedesSha256: digest(first) };
  const extra = { ...first, memoryKey: 'extra', recordId: `mem_${'0'.repeat(32)}`, content: 'extra' };
  const bundle = formatMemoryBundle([extra, next]);
  const plan = await store.planImport(mine, bundle);
  assert.deepEqual(plan.conflicts, []);
  let attempts = 0;
  let winner: MemoryRecordV2 | null = null;
  let stateAfterWriter: Awaited<ReturnType<typeof everything>> | null = null;
  const importer = new PostgresMemoryHistoryStore(work => transaction(async query => {
    attempts += 1;
    return work(async (sql, values) => {
      const result = await query(sql, values);
      if (sql.includes('pg_advisory_xact_lock')) {
        // This transaction has already obtained its REPEATABLE READ snapshot.
        assert.equal((await query('SHOW transaction_isolation')).rows[0].transaction_isolation, 'repeatable read');
        // A separate pooled session commits a change before apply locks the head.
        const revised = await store.revise(draft('note', { content: 'concurrent winner' }), digest(first));
        assert.equal(revised.outcome, 'stored');
        winner = revised.record;
        stateAfterWriter = await everything();
      }
      return result;
    });
  }));
  await assert.rejects(importer.applyImport(mine, bundle, plan.planSha256), { code: '40001' });
  assert.equal(attempts, 1, 'the approved plan must never be retried on a new snapshot');
  assert.ok(winner && stateAfterWriter);
  assert.deepEqual(await everything(), stateAfterWriter, 'neither revision nor new key may partially commit');
  assert.deepEqual(await store.get(mine, 'note'), winner);
  assert.equal(await store.get(mine, 'extra'), null);
  // A new call with the old approval is stale even after the competing transaction commits.
  await assert.rejects(store.applyImport(mine, bundle, plan.planSha256), /reviewed plan/);
  assert.deepEqual(await everything(), stateAfterWriter);
});

for (const [later, retry] of [['right', 'is applied'], ['left', 'no longer matches']] as const) {
  test(`two reviewed imports at once: the later one, of ${later}, is refused whole, and sent again it ${retry}`, async () => {
    // Both bundles hold the same statement. A second import of 'left' is one approval sent twice.
    const bundles = new Map<string, Buffer>();
    for (const memoryKey of ['left', 'right']) {
      const record = await stored(draft(memoryKey, { content: 'the same statement' }));
      bundles.set(memoryKey, formatMemoryBundle([record]));
      assert.equal(await store.erase(mine, memoryKey, digest(record)), true);
    }
    const apply = async (importer: PostgresMemoryHistoryStore, key: string, sha: string) => importer.applyImport(mine, bundles.get(key)!, sha);
    const firstPlan = await store.planImport(mine, bundles.get('left')!);
    const laterPlan = await store.planImport(mine, bundles.get(later)!);
    let refusal: Promise<unknown> | null = null;
    const first = new PostgresMemoryHistoryStore(work => transaction(async query => {
      const result = await work(query);
      // The later import takes its snapshot now, then waits for this scope's import lock.
      refusal = apply(store, later, laterPlan.planSha256).then(() => null, error => error);
      for (let tries = 0; ; tries += 1) {
        const { rows } = await pool.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (rows.length === 1) return result;
        assert.ok(tries < 500, 'the later import never waited for the first');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }));
    await apply(first, 'left', firstPlan.planSha256);
    const afterFirst = await everything();
    assert.match(String(await refusal), /memory import refused: a record changed during the import/);
    assert.deepEqual(await everything(), afterFirst, 'a refused import leaves no part of itself');
    if (retry === 'no longer matches') {
      await assert.rejects(apply(store, later, laterPlan.planSha256), /the reviewed plan no longer matches/);
      assert.deepEqual(await everything(), afterFirst);
      return;
    }
    // Its reviewed plan is still true, so the same approval works on a new snapshot.
    await apply(store, later, laterPlan.planSha256);
    assert.deepEqual((await everything()).heads.map(head => [head.memory_key, head.dedup_sha256 === null]), [['left', false], ['right', true]]);
  });
}

test('an aborted transaction never reports its callback result as committed', async () => {
  const first = await stored(draft('transaction'));
  const before = await everything();
  await assert.rejects(transaction(async query => {
    await query('UPDATE glorifier_memory_heads SET content=$1', ['pending change']);
    // Catching a statement error leaves PostgreSQL in the aborted state. COMMIT
    // then succeeds on the wire with a ROLLBACK command tag.
    await assert.rejects(query('SELECT 1 / 0'), { code: '22012' });
    return 'stored';
  }), /memory transaction did not commit/);
  assert.deepEqual(await everything(), before);
  assert.deepEqual(await store.get(mine, first.memoryKey), first);
});

test('a failure or lost connection halfway through a write leaves no part of it', async () => {
  const first = await stored(draft('note'));
  const contents = await everything();
  const failing = (at: RegExp, how: 'error' | 'disconnect'): MemoryTransaction => work => transaction(query => work(async (sql, values) => {
    if (!at.test(sql)) return query(sql, values);
    if (how === 'disconnect') return query('SELECT pg_terminate_backend(pg_backend_pid())');
    throw new Error('simulated failure');
  }));
  const bundle = formatMemoryBundle([{ ...first, memoryKey: 'aaa', recordId: `mem_${'0'.repeat(32)}`, content: 'extra' }]);
  const { planSha256 } = await store.planImport(mine, bundle);
  for (const how of ['error', 'disconnect'] as const) {
    const unlucky = new PostgresMemoryHistoryStore(failing(/INSERT INTO glorifier_memory_revisions/, how), () => now);
    await assert.rejects(unlucky.create(draft('new')));
    await assert.rejects(unlucky.revise(draft('note', { content: 'second' }), digest(first)));
    await assert.rejects(new PostgresMemoryHistoryStore(failing(/INSERT INTO glorifier_memory_heads AS head/, how), () => now)
      .applyImport(mine, bundle, planSha256));
    await assert.rejects(new PostgresMemoryHistoryStore(failing(/DELETE FROM glorifier_memory_revisions/, how), () => now)
      .erase(mine, 'note', digest(first)));
    assert.deepEqual(await everything(), contents, how);
  }
  assert.equal((await store.create(draft('new'))).outcome, 'stored', 'the pool still works afterwards');
});

test('a damaged stored line is refused, not exported', async () => {
  await stored(draft('note'));
  await pool.query(`UPDATE glorifier_memory_revisions SET line = replace(line, 'Text of', 'Text off')`);
  await assert.rejects(store.exportBundle(mine), /stored memory revision integrity/);
  await pool.query(`UPDATE glorifier_memory_revisions SET line = line || ' '`);
  await assert.rejects(store.exportBundle(mine), /invalid memory line/);
});

test('export rejects mismatched stored revision keys and versions even with valid line digests', async () => {
  await stored(draft('note'));
  await assert.doesNotReject(store.exportBundle(mine));
  await pool.query("UPDATE glorifier_memory_revisions SET memory_key = 'different'");
  await assert.rejects(store.exportBundle(mine), /stored memory revision integrity/);
  await pool.query("UPDATE glorifier_memory_revisions SET memory_key = 'note', version = 2");
  await assert.rejects(store.exportBundle(mine), /stored memory revision integrity/);
});

test('export refuses orphaned and stale heads in its scoped snapshot', async () => {
  const first = await stored(draft('note'));
  const second = await store.revise(draft('note', { content: 'updated' }), digest(first));
  assert.equal(second.outcome, 'stored');
  await pool.query("DELETE FROM glorifier_memory_revisions WHERE memory_key='note' AND version=2");
  await assert.rejects(store.exportBundle(mine), /export head integrity/);
  await pool.query("DELETE FROM glorifier_memory_revisions WHERE memory_key='note'");
  await assert.rejects(store.exportBundle(mine), /export head integrity/);
  assert.deepEqual(await store.exportBundle(theirs), { bundle: Buffer.alloc(0), sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', nextAfterKey: null });
  await pool.query('TRUNCATE glorifier_memory_heads, glorifier_memory_revisions');
  await stored(draft('note'));
  await pool.query('DELETE FROM glorifier_memory_heads');
  await assert.rejects(store.exportBundle(mine), /export head integrity/);
});

test('export refuses two canonical lines stored in one revision row', async () => {
  const first = await stored(draft('note'));
  const extra = { ...first, memoryKey: 'other', recordId: 'mem_' + 'f'.repeat(32) };
  const lines = formatMemoryBundle([first, extra]).toString('utf8').slice(0, -1);
  await pool.query('UPDATE glorifier_memory_revisions SET line = $1', [lines]);
  await assert.rejects(store.exportBundle(mine), /stored memory revision integrity/);
});

test('a scope larger than one bundle is split between records and restores completely', async () => {
  const base = await stored(draft('base'));
  await pool.query('TRUNCATE glorifier_memory_heads, glorifier_memory_revisions');
  const make = (from: number, count: number) => formatMemoryBundle(Array.from({ length: count }, (_, i) => ({ ...base,
    memoryKey: `k${String(from + i).padStart(5, '0')}`, recordId: `mem_${(from + i).toString(16).padStart(32, '0')}`, content: `row ${from + i}` })));
  for (const part of [make(0, 9_000), make(9_000, 3_000)]) {
    await store.applyImport(mine, part, (await store.planImport(mine, part)).planSha256);
  }
  const one = await store.exportBundle(mine);
  assert.equal(one.nextAfterKey, 'k09999', 'the next key starts after the line budget so the previous key is complete');
  const two = await store.exportBundle(mine, one.nextAfterKey!);
  assert.equal(two.nextAfterKey, null);
  assert.deepEqual(Buffer.concat([one.bundle, two.bundle]), Buffer.concat([make(0, 9_000), make(9_000, 3_000)]));
  await pool.query("DELETE FROM glorifier_memory_revisions WHERE memory_key='k10000'");
  // k10000 is now an orphan between the last and next exported keys; the
  // first page audits this entire bounded key range, so fail immediately.
  await assert.rejects(store.exportBundle(mine), /export head integrity/);
  await assert.rejects(store.exportBundle(mine, one.nextAfterKey!), /export head integrity/);
});

test('a single key at the line limit remains stored after a revision exceeds the portable limit', async () => {
  const first = await stored(draft('hot'));
  const chain = [first];
  while (chain.length < maxBundleLines) {
    const previous = chain.at(-1)!;
    chain.push({ ...previous, version: previous.version + 1, content: `revision ${previous.version + 1}`,
      supersedesSha256: digest(previous) });
  }
  const initial = formatMemoryBundle(chain);
  const plan = await store.planImport(mine, initial);
  assert.deepEqual(plan.conflicts, []);
  await store.applyImport(mine, initial, plan.planSha256);
  const atLimit = await store.exportBundle(mine);
  assert.equal(atLimit.nextAfterKey, null);
  assert.deepEqual(atLimit.bundle, initial);
  const next = await store.revise(draft('hot', { content: 'boundary append' }), digest(chain.at(-1)!));
  assert.equal(next.outcome, 'stored');
  assert.equal(next.record!.version, maxBundleLines + 1);
  await assert.rejects(store.exportBundle(mine), /one memory record is larger than a bundle/);
  assert.deepEqual(await store.get(mine, 'hot'), next.record);
  assert.deepEqual(await store.history(mine, 'hot', 2), [next.record, chain.at(-1)]);
  const earlier = await stored(draft('aaa'));
  const before = await store.exportBundle(mine);
  assert.equal(before.nextAfterKey, 'aaa', 'the hot key must not be silently dropped');
  assert.deepEqual(parseMemoryBundle(before.bundle, mine.tenantId, mine.subjectId), [earlier]);
  await assert.rejects(store.exportBundle(mine, before.nextAfterKey!), /one memory record is larger than a bundle/);
  const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM glorifier_memory_revisions WHERE tenant_id=$1 AND subject_id=$2 AND memory_key=$3',
    [mine.tenantId, mine.subjectId, 'hot']);
  assert.equal(rows[0].count, maxBundleLines + 1);
});

test('a reviewed bundle keeps an offline C store and PostgreSQL in step, in both directions', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'memory-replica-'));
  try {
    const program = path.join(folder, 'glorifier-memory');
    const file = path.join(folder, 'bundle.jsonl');
    execFileSync('cc', ['-std=c11', '-O2', '-o', program, path.resolve('native/memory/memory.c'), '-lsqlite3']);
    const replica = (...args: string[]) => execFileSync(program, [path.join(folder, 'replica.sqlite'), ...args], { stdio: 'pipe' });
    const pull = (bundle: Uint8Array) => {
      writeFileSync(file, bundle);
      return replica('import-v2', mine.tenantId, mine.subjectId, file);
    };
    const offline = () => replica('export-v2', mine.tenantId, mine.subjectId);

    const first = await stored(draft('note', { content: 'caf\u00e9 \u{1f9ea} "quoted"' }));
    await stored({ ...draft('private'), ...theirs, content: 'another owner' });
    pull((await store.exportBundle(mine)).bundle);
    assert.deepEqual(offline(), (await store.exportBundle(mine)).bundle);

    // PostgreSQL moves on, and the replica follows. Then the replica restores an emptied database.
    now = new Date('2026-12-28T00:01:00.000Z');
    await store.revise(draft('note', { content: 'second' }), digest(first));
    await stored(draft('later'));
    const current = (await store.exportBundle(mine)).bundle;
    pull(current);
    assert.deepEqual(offline(), current);
    await pool.query('TRUNCATE glorifier_memory_heads, glorifier_memory_revisions');
    const plan = await store.planImport(mine, offline());
    assert.deepEqual([plan.add.length, plan.conflicts], [2, []]);
    await store.applyImport(mine, offline(), plan.planSha256);
    assert.deepEqual((await store.exportBundle(mine)).bundle, current);

    // A fork is refused on either side and changes neither.
    const before = offline();
    const fork = formatMemoryBundle(parseMemoryBundle(current, mine.tenantId, mine.subjectId)
      .map(record => record.memoryKey === 'note' && record.version === 2 ? { ...record, content: 'fork' } : record));
    assert.throws(() => pull(fork), /conflict/i);
    assert.deepEqual(offline(), before);
    assert.equal((await store.planImport(mine, fork)).conflicts.length, 1);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('of two workers one starts the action, and after a crash another language refuses to repeat it', async () => {
  const history = new CheckpointHistory(store, mine);
  const at = (state: 'planned' | 'started' | 'done', claim: string | null = null): Checkpoint => ({
    format: checkpointFormat, taskId: 'task-7', goal: 'Open the draft', next: ['Report'],
    effects: [{ id: 'push', action: 'open draft', target: 'repository', state, claim, evidenceSha256: state === 'done' ? 'a1'.repeat(32) : null }],
    contextArchiveSha256: null, memoryBundleSha256: null,
  });
  const { record: planned } = await history.begin(at('planned'));
  // Eight workers read the same plan and all try to start it.
  const claims = await Promise.all(Array.from({ length: 8 }, (_, worker) => history.advance(planned!, at('started', `worker-${worker}`))));
  assert.deepEqual(claims.map(claim => claim.outcome).sort(), [...Array(7).fill('conflict'), 'stored']);
  const winner = claims.find(claim => claim.outcome === 'stored')!.record!;
  const claim = `worker-${claims.findIndex(({ outcome }) => outcome === 'stored')}`;
  // The winner may repeat its own write after a lost reply, and nobody else can.
  assert.equal((await history.advance(planned!, at('started', claim))).outcome, 'unchanged');

  const folder = mkdtempSync(path.join(tmpdir(), 'memory-checkpoint-'));
  try {
    const elsewhere = async () => {
      writeFileSync(path.join(folder, 'bundle.jsonl'), (await store.exportBundle(mine)).bundle);
      const { run, reconcile, settled } = JSON.parse(execFileSync('python3', ['scripts/memory/portable_checkpoint.py',
        path.join(folder, 'bundle.jsonl'), '--tenant', mine.tenantId, '--subject', mine.subjectId, '--task', 'task-7'], { encoding: 'utf8' }));
      return { run, reconcile, settled };
    };
    assert.deepEqual(await elsewhere(), { run: [], reconcile: ['push'], settled: [] });
    assert.throws(() => history.advance(winner, at('planned')), /invalid checkpoint step/);
    assert.equal((await history.advance(winner, at('done', claim))).outcome, 'stored');
    assert.deepEqual(await elsewhere(), { run: [], reconcile: [], settled: ['push'] });
    assert.deepEqual(resumeCheckpoint((await history.read('task-7'))!.checkpoint), await elsewhere());
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// AgentMemory ranked retrieval must not consume canonical but corrupt search rows.
test('search rejects wrong embedded scope, tampering and inconsistent head metadata', async () => {
  const record = await stored(draft('search-integrity'));
  const canonicalLine = formatMemoryBundle([record]).toString('utf8').slice(0, -1);
  assert.deepEqual((await store.search(mine, 'search-integrity')).records, [record]);
  for (const corrupted of [
    { ...record, tenantId: theirs.tenantId },
    { ...record, subjectId: 'different-subject' },
    { ...record, memoryKey: 'changed-key' },
    { ...record, recordId: 'mem_' + 'f'.repeat(32) },
    { ...record, content: 'changed content' },
    { ...record, expiresAt: now.toISOString() },
  ]) {
    await pool.query('UPDATE glorifier_memory_revisions SET line=$1', [formatMemoryBundle([corrupted]).toString('utf8').slice(0, -1)]);
    const beforeSearch = await everything();
    await assert.rejects(store.search(mine, 'search-integrity'), /stored memory search integrity/);
    assert.deepEqual(await everything(), beforeSearch, 'refusal must not change storage');
    await pool.query('UPDATE glorifier_memory_revisions SET line=$1', [canonicalLine]);
  }
  await pool.query("UPDATE glorifier_memory_heads SET content='changed head content'");
  await assert.rejects(store.search(mine, 'search-integrity'), /stored memory search integrity/);
  await pool.query('UPDATE glorifier_memory_heads SET content=$1', [record.content]);
  assert.deepEqual((await store.search(mine, 'search-integrity')).records, [record]);
  await pool.query('DELETE FROM glorifier_memory_revisions');
  const dangling = await everything();
  await assert.rejects(store.search(mine, 'search-integrity'), /stored memory search integrity/);
  assert.deepEqual(await everything(), dangling);
});

// Real database recall must not resurrect an old public revision or leak other owners.
test('ranked recall uses an audited complete snapshot and refuses dangling or inconsistent heads', async () => {
  const { recallMemoryHistory } = await import('./memory-recall');
  const policy = { ...mine, allowedClassifications: ['public'] as const };
  const old = await stored(draft('ranked-note', { classification: 'public', content: 'review release' }));
  const revised = (await store.revise(draft('ranked-note', { classification: 'public', content: 'release requires review' }), digest(old))).record!;
  const query = { query: 'review release', limit: 10 };
  const intact = await recallMemoryHistory(store, policy, query);
  assert.equal(intact.evidence[0].revisionSha256, digest(revised));
  assert.equal(intact.evidence[0].version, 2);
  await stored(draft('foreign', { ...theirs, classification: 'public', content: 'review release '.repeat(20) }));
  await stored(draft('other-subject', { subjectId: 'other-agent', classification: 'public', content: 'review release '.repeat(20) }));
  await stored(draft('restricted', { classification: 'restricted', content: 'review release '.repeat(20) }));
  await stored(draft('expired', { classification: 'public', expiresAt: now.toISOString(), content: 'review release '.repeat(15) }));
  assert.deepEqual(await recallMemoryHistory(store, policy, query), intact);
  const before = await everything();
  const refuse = async () => { const corrupted = await everything();
    await assert.rejects(recallMemoryHistory(store, policy, query), /recall head integrity/);
    assert.deepEqual(await everything(), corrupted);
  };
  const where = [mine.tenantId, mine.subjectId, 'ranked-note'];
  await pool.query('UPDATE glorifier_memory_heads SET revision_sha256=$4 WHERE tenant_id=$1 AND subject_id=$2 AND memory_key=$3', [...where, 'f'.repeat(64)]);
  await refuse();
  await pool.query('UPDATE glorifier_memory_heads SET revision_sha256=$4 WHERE tenant_id=$1 AND subject_id=$2 AND memory_key=$3', [...where, digest(revised)]);
  assert.deepEqual(await everything(), before);
  await pool.query('DELETE FROM glorifier_memory_revisions WHERE tenant_id=$1 AND subject_id=$2 AND memory_key=$3 AND version=2', where);
  await refuse();
  await pool.query('DELETE FROM glorifier_memory_heads WHERE tenant_id=$1 AND subject_id=$2 AND memory_key=$3', where);
  await refuse();
});

test('historical read and selective restore reject corrupted scoped data without writes', async () => {
  const first = await stored(draft('history-integrity'));
  const second = (await store.revise(draft('history-integrity', { content: 'second version' }), digest(first))).record!;
  assert.deepEqual(await store.history(mine, first.memoryKey), [second, first]);
  const original = await everything();
  const foreign = { ...first, tenantId: theirs.tenantId };
  for (const corrupted of [{ ...first, content: 'corrupt old revision' }, foreign]) {
    await pool.query('UPDATE glorifier_memory_revisions SET line=$1, revision_sha256=$2 WHERE version=1',
      [formatMemoryBundle([corrupted]).toString('utf8').slice(0, -1), corrupted === foreign ? digest(foreign) : digest(first)]);
    const beforeRead = await everything();
    await assert.rejects(store.history(mine, first.memoryKey), /stored memory history integrity/);
    await assert.rejects(store.revert(mine, first.memoryKey, 1, digest(second)), /stored memory history integrity/);
    assert.deepEqual(await everything(), beforeRead);
    await pool.query('UPDATE glorifier_memory_revisions SET line=$1, revision_sha256=$2 WHERE version=1',
      [formatMemoryBundle([first]).toString('utf8').slice(0, -1), digest(first)]);
  }
  assert.deepEqual(await everything(), original);
  const restored = await store.revert(mine, first.memoryKey, 1, digest(second));
  assert.deepEqual([restored.outcome, restored.record?.version, restored.record?.content], ['stored', 3, first.content]);
});

test('single-revision history and restore verify the link across the page boundary', async () => {
  const key = 'history-page';
  const first = await stored(draft(key));
  const second = await revised(draft(key, { content: 'second' }), first);
  const third = await revised(draft(key, { content: 'third' }), second);
  assert.deepEqual(await store.history(mine, key, 1), [third]);
  assert.deepEqual(await store.history(mine, key, 1, 3), [second]);
  assert.deepEqual(await store.history(mine, key, 1, 2), [first]);
  assert.deepEqual(await store.history(mine, key, 1, 1), []);

  // A valid row and its matching digest can still belong to a different history.
  const fork = { ...first, content: 'different revision' };
  await pool.query('UPDATE glorifier_memory_revisions SET line=$1, revision_sha256=$2 WHERE version=1',
    [formatMemoryBundle([fork]).toString('utf8').slice(0, -1), digest(fork)]);
  const before = await everything();
  await assert.rejects(store.history(mine, key, 1, 2), /stored memory history integrity/);
  await assert.rejects(store.revert(mine, key, 1, digest(third)), /stored memory history integrity/);
  assert.deepEqual(await everything(), before);

  // Two individually valid rows can agree with one another but not with the head.
  const detached = { ...second, supersedesSha256: digest(fork) };
  await pool.query('UPDATE glorifier_memory_revisions SET line=$1, revision_sha256=$2 WHERE version=2',
    [formatMemoryBundle([detached]).toString('utf8').slice(0, -1), digest(detached)]);
  const changed = await everything();
  await assert.rejects(store.history(mine, key), /stored memory history integrity/);
  await assert.rejects(store.revert(mine, key, 1, digest(third)), /stored memory history integrity/);
  assert.deepEqual(await everything(), changed);
});

test('selective restore verifies each page against the preceding read and tolerates a lost reply', async () => {
  const key = 'restore-pages';
  const first = await stored(draft(key));
  const chain = [first];
  while (chain.length < 103) {
    const previous = chain.at(-1)!;
    chain.push({ ...previous, version: previous.version + 1, content: `revision ${previous.version + 1}`,
      supersedesSha256: digest(previous) });
  }
  const bundle = formatMemoryBundle(chain);
  await store.applyImport(mine, bundle, (await store.planImport(mine, bundle)).planSha256);
  const head = chain.at(-1)!;
  const fork = { ...first, content: 'unrelated history' };
  const second = { ...chain[1], supersedesSha256: digest(fork) };
  const third = { ...chain[2], supersedesSha256: digest(second) };
  const replace = async (rows: MemoryRecordV2[]) => {
    for (const record of rows) {
      await pool.query('UPDATE glorifier_memory_revisions SET line=$1, revision_sha256=$2 WHERE version=$3',
        [formatMemoryBundle([record]).toString('utf8').slice(0, -1), digest(record), record.version]);
    }
  };
  // Simulate the cursor revision changing after the first 100 predecessors were read.
  const changingStore = new PostgresMemoryHistoryStore(work => transaction(query => work(async (sql, values) => {
    if (values?.[3] === 3 && sql.includes('FROM glorifier_memory_revisions')) {
      await replace([fork, second, third]);
    }
    return query(sql, values);
  })));
  await assert.rejects(changingStore.revert(mine, key, 1, digest(head)), /stored memory history integrity/);
  assert.deepEqual(await store.get(mine, key), head);
  await replace(chain.slice(0, 3));
  const back = await store.revert(mine, key, 1, digest(head));
  assert.deepEqual([back.outcome, back.record?.version, back.record?.content], ['stored', 104, first.content]);
  assert.deepEqual(await store.revert(mine, key, 1, digest(head)), { outcome: 'unchanged', record: back.record });
});

for (const [what, replacement] of [['erased', null], ['erased and recorded again', 'a new record']] as const) {
  test(`a record ${what} during a selective restore is a conflict and not damage`, async () => {
    const key = 'restore-race';
    const first = await stored(draft(key));
    const second = await revised(draft(key, { content: 'second' }), first);
    const third = await revised(draft(key, { content: 'third' }), second);
    let reads = 0;
    // The head is read first. Another client takes the record away before the older revisions are read.
    const racing = new PostgresMemoryHistoryStore(async work => {
      reads += 1;
      if (reads === 2) {
        assert.equal(await store.erase(mine, key, digest(third)), true);
        if (replacement) await stored(draft(key, { content: replacement }));
      }
      return transaction(work);
    }, () => now);
    const lost = await racing.revert(mine, key, 1, digest(third));
    assert.equal(lost.outcome, 'conflict');
    assert.deepEqual(lost.record, await store.get(mine, key));
    assert.equal(lost.record?.content ?? null, replacement);
  });
}

test('history refuses a missing successor, stale pointer or orphaned revision', async () => {
  const key = 'history-pointer';
  const first = await stored(draft(key));
  const second = await revised(draft(key, { content: 'second' }), first);
  await store.revise(draft(key, { content: 'third' }), digest(second));
  await pool.query('DELETE FROM glorifier_memory_revisions WHERE version=2');
  await assert.rejects(store.history(mine, key, 1, 2), /stored memory history integrity/);
  await pool.query('UPDATE glorifier_memory_heads SET revision_sha256=$1', [digest(first)]);
  await assert.rejects(store.history(mine, key, 1), /stored memory history integrity/);
  await pool.query('DELETE FROM glorifier_memory_heads');
  await assert.rejects(store.history(mine, key, 1), /stored memory history integrity/);
});

test('history refuses an empty cursor page after predecessor deletion', async () => {
  const key = 'missing-before-cursor';
  const first = await stored(draft(key));
  const second = await revised(draft(key, { content: 'second' }), first);
  await store.revise(draft(key, { content: 'third' }), digest(second));
  await pool.query('DELETE FROM glorifier_memory_revisions WHERE version <= 2');
  const before = await everything();
  await assert.rejects(store.history(mine, key, 1, 2), /stored memory history integrity/);
  assert.deepEqual(await everything(), before);
});

test('duplicate lookup refuses tampered or dangling head instead of returning a false duplicate', async () => {
  const first = await stored(draft('duplicate-integrity'));
  const other = await stored(draft('other-record'));
  const copy = draft('would-be-copy', { content: first.content });
  const firstLine = formatMemoryBundle([first]).toString('utf8').slice(0, -1);
  const refuse = async () => {
    const before = await everything();
    await assert.rejects(store.create(copy), /stored memory duplicate integrity/);
    await assert.rejects(store.revise(draft(other.memoryKey, { content: first.content }), digest(other)), /stored memory duplicate integrity/);
    assert.deepEqual(await everything(), before);
  };
  await pool.query('UPDATE glorifier_memory_revisions SET line=$1 WHERE memory_key=$2',
    [formatMemoryBundle([{ ...first, tenantId: theirs.tenantId }]).toString('utf8').slice(0, -1), first.memoryKey]);
  await refuse();
  await pool.query('UPDATE glorifier_memory_revisions SET line=$1 WHERE memory_key=$2', [firstLine, first.memoryKey]);
  assert.deepEqual(await store.create(copy), { outcome: 'duplicate', record: first });
  // An imported copy has no indexed digest, so the statement itself is compared. Damaged bytes
  // must be refused by name, and must never make the copy look like another statement.
  await pool.query('UPDATE glorifier_memory_heads SET dedup_sha256=NULL WHERE memory_key=$1', [first.memoryKey]);
  assert.deepEqual(await store.create(copy), { outcome: 'duplicate', record: first });
  for (const damaged of ['not json', firstLine.replace('"category":"fact"', '"category":"decision"'), firstLine.replace('SECURITY.md', 'OTHER.md')]) {
    assert.notEqual(damaged, firstLine);
    await pool.query('UPDATE glorifier_memory_revisions SET line=$1 WHERE memory_key=$2', [damaged, first.memoryKey]);
    await refuse();
  }
  await pool.query('DELETE FROM glorifier_memory_revisions WHERE memory_key=$1', [first.memoryKey]);
  await refuse();
});

test('reviewed imports never treat a damaged persisted revision as unchanged', async () => {
  const first = await stored(draft('import-integrity'));
  const next = (await store.revise(draft(first.memoryKey, { content: 'next version' }), digest(first))).record!;
  const saved = (await store.exportBundle(mine)).bundle;
  const approved = await store.planImport(mine, saved);
  assert.equal(approved.unchangedRevisions, 2);
  const original = await everything();
  const firstLine = formatMemoryBundle([first]).toString('utf8').slice(0, -1);
  const nextLine = formatMemoryBundle([next]).toString('utf8').slice(0, -1);
  const rejectCorruption = async () => {
    const before = await everything();
    await assert.rejects(store.planImport(mine, saved), /stored memory import integrity/);
    await assert.rejects(store.applyImport(mine, saved, approved.planSha256), /stored memory import integrity/);
    assert.deepEqual(await everything(), before);
  };
  await pool.query('UPDATE glorifier_memory_revisions SET line=$1 WHERE version=1',
    [formatMemoryBundle([{ ...first, content: 'altered old content' }]).toString('utf8').slice(0, -1)]);
  await rejectCorruption();
  await pool.query('UPDATE glorifier_memory_revisions SET line=$1 WHERE version=1', [firstLine]);
  await pool.query('UPDATE glorifier_memory_revisions SET line=$1 WHERE version=2',
    [formatMemoryBundle([{ ...next, content: 'altered head content' }]).toString('utf8').slice(0, -1)]);
  await rejectCorruption();
  await pool.query('UPDATE glorifier_memory_revisions SET line=$1 WHERE version=2', [nextLine]);
  assert.deepEqual(await everything(), original);
  await store.applyImport(mine, saved, approved.planSha256);
  assert.deepEqual(await everything(), original);
  await pool.query('DELETE FROM glorifier_memory_revisions WHERE version=2');
  await rejectCorruption();
});
