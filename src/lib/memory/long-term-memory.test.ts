// Include scoped recall in the existing polyglot memory job.
import './memory-recall.test.ts';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { LIMITS, prepareInternetKnowledgeCandidate } from '../../../digital-me/src/knowledge-compute.mjs';
import { PostgresLongTermMemoryStore, type MemoryQuery, type MemoryRecord } from './long-term-memory.ts';
// The hosted memory job runs only this file, so the other unit tests of this folder run with it.
import './portable-memory-line.test.ts';
import './memory-record-v2.test.ts';
import './context-compaction.test.ts';
import './portable-checkpoint.test.ts';

const good = {
  tenantId: 'glorifier', subjectId: 'agent-1', memoryKey: 'governance.approval',
  category: 'decision' as const, content: 'Require independent approval', sourceRef: 'docs/SECURITY.md',
};

function fixture() {
  const data = new Map<string, MemoryRecord>();
  const calls: { sql: string; values: unknown[] }[] = [];
  const key = (tenant: string, subject: string, id: string) => `${tenant}\0${subject}\0${id}`;
  const query: MemoryQuery = async (sql, values = []) => {
    calls.push({ sql, values });
    if (/^\s*CREATE (?:TABLE|INDEX)/i.test(sql)) return { rows: [], rowCount: 0 };
    const [tenant, subject, id] = values as string[];
    const full = key(tenant, subject, id);
    if (sql.includes('INSERT INTO glorifier_long_term_memory')) {
      if (data.has(full)) return { rows: [], rowCount: 0 };
      const now = new Date('2026-11-23T10:00:00Z').toISOString();
      const record: MemoryRecord = { tenantId: tenant, subjectId: subject, memoryKey: id,
        content: values[3] as string, sourceRef: values[4] as string, category: values[5] as MemoryRecord['category'],
        status: 'NOT VERIFIED', version: 1, createdAt: now, updatedAt: now };
      data.set(full, record);
      return { rows: [{ ...record }], rowCount: 1 };
    }
    if (sql.includes('UPDATE glorifier_long_term_memory')) {
      const found = data.get(full);
      if (!found || found.version !== values[6]) return { rows: [], rowCount: 0 };
      const updated = { ...found, content: values[3] as string, sourceRef: values[4] as string,
        category: values[5] as MemoryRecord['category'], status: 'NOT VERIFIED' as const,
        version: found.version + 1 };
      data.set(full, updated);
      return { rows: [{ ...updated }], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM glorifier_long_term_memory')) {
      const found = data.get(full);
      if (!found || found.version !== values[3]) return { rows: [], rowCount: 0 };
      data.delete(full); return { rows: [{ memoryKey: found.memoryKey }], rowCount: 1 };
    }
    if (sql.includes('SELECT') && sql.includes('memory_key = $3')) {
      const found = data.get(full); return { rows: found ? [{ ...found }] : [] };
    }
    if (sql.includes('SELECT') && sql.includes('tenant_id = $1 AND subject_id = $2')) {
      const match = [...data.values()].filter(v => v.tenantId === tenant && v.subjectId === subject);
      const results = sql.includes('position(lower($3)')
        ? match.filter(v => v.content.toLowerCase().includes(String(values[2]).toLowerCase()))
        : match;
      return { rows: results.slice(0, Number(values.at(-1))).map(record => ({ ...record })) };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  return { store: new PostgresLongTermMemoryStore(query), data, calls };
}

test('initialize creates isolated schema and indexes', async () => {
  const { store, calls } = fixture();
  await store.initialize();
  assert.ok(calls.some(v => v.sql.includes('PRIMARY KEY (tenant_id, subject_id, memory_key)')));
  assert.ok(calls.some(v => v.sql.includes('CREATE INDEX IF NOT EXISTS')));
});

// Keep the search-integrity regression in the hosted polyglot memory test entrypoint.
test('v2 literal retrieval binds matched revision bytes to the scoped head', async () => {
  const { PostgresMemoryHistoryStore } = await import('./postgres-memory-history.ts');
  const { canonicalMemoryLine, checkMemoryRecordV2, memoryRevisionSha256, memoryV2Format } =
    await import('./memory-record-v2.ts');
  const scope = { tenantId: 'glorifier', subjectId: 'agent-1' };
  const record = checkMemoryRecordV2({ ...good, classification: 'internal', status: 'NOT VERIFIED',
    format: memoryV2Format, recordId: 'mem_' + 'a'.repeat(32), version: 1, supersedesSha256: null,
    sourceRevision: null, sourceSha256: null, expiresAt: null,
    createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z' });
  const sha = memoryRevisionSha256(record);
  const row = { line: canonicalMemoryLine(record), place: 1, updatedAt: record.updatedAt, memoryKey: record.memoryKey,
    version: record.version, headRecordId: record.recordId, headSha256: sha, revisionSha256: sha,
    headExpiresAt: record.expiresAt, headContent: record.content, matches: true };
  const queryFor = (overrides: Record<string, unknown> = {}): MemoryQuery => async sql => {
    assert.match(sql, /WITH candidates AS MATERIALIZED/);
    return { rows: [{ ...row, ...overrides }] };
  };
  const search = (overrides: Record<string, unknown> = {}) => new PostgresMemoryHistoryStore(
    async work => work(queryFor(overrides)), () => new Date('2026-12-29T00:00:00.000Z')).search(scope, 'Require');
  assert.deepEqual((await search()).records, [record]);
  for (const changes of [
    { tenantId: 'foreign' }, { subjectId: 'foreign' }, { memoryKey: 'another-key' },
    { content: 'tampered' }, { expiresAt: record.updatedAt }, { recordId: 'mem_' + 'f'.repeat(32) },
  ]) await assert.rejects(search({ line: canonicalMemoryLine({ ...record, ...changes }) }), /stored memory search integrity/);
  for (const changes of [
    { version: 2 }, { headRecordId: 'mem_' + 'f'.repeat(32) }, { headSha256: 'f'.repeat(64) },
    { revisionSha256: 'f'.repeat(64) }, { memoryKey: 'another-key' }, { headContent: 'tampered' },
    { updatedAt: '2026-12-29T01:00:00.000Z' }, { headExpiresAt: record.updatedAt }, { line: null },
  ]) await assert.rejects(search(changes), /stored memory search integrity/);
  const marker = await search({ matches: false, line: null, place: 500 });
  assert.deepEqual(marker.records, []);
  assert.equal(marker.scanned, 500);
  assert.ok(marker.cursor);
});

test('create and read preserve provenance and tenant isolation', async () => {
  const { store, calls } = fixture();
  const created = await store.create(good);
  assert.equal(created?.status, 'NOT VERIFIED');
  assert.equal(created?.version, 1);
  assert.equal(created?.sourceRef, 'docs/SECURITY.md');
  assert.deepEqual(await store.get('glorifier', 'agent-1', good.memoryKey), created);
  assert.equal(await store.get('other-tenant', 'agent-1', good.memoryKey), null);
  assert.equal(await store.create(good), null, 'create must not overwrite existing memory');
  assert.match(calls.find(v => v.sql.includes('INSERT INTO'))!.sql, /ON CONFLICT .* DO NOTHING/);
});

test('replace is version-guarded and revokes prior evidence status', async () => {
  const { store } = fixture();
  await store.create(good);
  assert.equal(await store.replace({ ...good, content: 'new' }, 2), null);
  const updated = await store.replace({ ...good, content: 'new' }, 1);
  assert.equal(updated?.version, 2);
  assert.equal(updated?.status, 'NOT VERIFIED');
  assert.equal(updated?.content, 'new');
  assert.equal(await store.replace({ ...good, content: 'stale' }, 1), null);
  assert.equal((await store.get('glorifier', 'agent-1', good.memoryKey))?.content, 'new');
});

test('list and literal search never cross tenant or subject boundaries', async () => {
  const { store, calls } = fixture();
  await store.create({ ...good, memoryKey: 'one', content: '100% reliable' });
  await store.create({ ...good, memoryKey: 'two', content: 'Another memory' });
  await store.create({ ...good, subjectId: 'agent-2', memoryKey: 'three', content: '100% outside subject' });
  await store.create({ ...good, tenantId: 'other', memoryKey: 'four', content: '100% outside tenant' });
  assert.equal((await store.list('glorifier', 'agent-1', 10)).length, 2);
  assert.deepEqual((await store.search('glorifier', 'agent-1', '%')).map(v => v.memoryKey), ['one']);
  assert.equal((await store.search('glorifier', 'agent-1', '100%')).length, 1);
  assert.ok(calls.some(v => v.sql.includes('position(lower($3) in lower(content))')),
    'literal substring search must not interpret user-supplied LIKE wildcards');
  const searchSQL = calls.find(v => v.sql.includes('position(lower($3)'))?.sql ?? '';
  assert.match(searchSQL, /WITH candidates AS MATERIALIZED[\s\S]*ORDER BY updated_at DESC, memory_key ASC LIMIT 500/,
    'substring search must bound indexed scoped candidates before scanning content');
  await store.list('glorifier', 'agent-1', 1000000);
  assert.equal(calls.at(-1)?.values.at(-1), 100);
});

test('delete requires correct version and exact namespace', async () => {
  const { store } = fixture();
  await store.create(good);
  assert.equal(await store.delete('glorifier', 'agent-2', good.memoryKey, 1), false);
  assert.equal(await store.delete('glorifier', 'agent-1', good.memoryKey, 2), false);
  assert.equal(await store.delete('glorifier', 'agent-1', good.memoryKey, 1), true);
  assert.equal(await store.get('glorifier', 'agent-1', good.memoryKey), null);
});

test('rejects invalid identifiers, categories, payload limits, and empty provenance', async () => {
  const { store } = fixture();
  for (const input of [
    { ...good, tenantId: '' }, { ...good, subjectId: '../escape' },
    { ...good, memoryKey: 'space key' }, { ...good, content: '' },
    { ...good, content: 'x'.repeat(8193) }, { ...good, sourceRef: '' },
    { ...good, category: 'financial_action' as any },
  ]) await assert.rejects(() => store.create(input), /invalid|must|exceeds/i);
  await assert.rejects(() => store.get('','agent-1','key'), /invalid/i);
  await assert.rejects(() => store.replace(good, 0), /version/i);
  await assert.rejects(() => store.search('glorifier','agent-1',''), /query/i);
});

test('portable memory v1 fixtures pass and fail with the shared contract', async () => {
  const { readFile } = await import('node:fs/promises');
  const { parsePortableMemoryRecord } = await import('./long-term-memory.ts');
  const contract = JSON.parse(await readFile(
    new URL('../../../docs/architecture/glorifier-memory-v1-fixtures.json', import.meta.url), 'utf8',
  )) as { cases: Array<{ valid: boolean; record: unknown; name: string }> };
  for (const entry of contract.cases) {
    if (entry.valid) assert.deepEqual(parsePortableMemoryRecord(entry.record), entry.record, entry.name);
    else assert.throws(() => parsePortableMemoryRecord(entry.record), /invalid|must|exceeds/, entry.name);
  }
});

test('offline knowledge candidate matches the existing scoped create-only memory contract', async () => {
  const { store, calls } = fixture();
  const proposal = prepareInternetKnowledgeCandidate({
    sourceId: 'public-standard',
    sourceUrl: 'https://www.rfc-editor.org/rfc/rfc9309.html',
    observedAt: '2026-12-21T00:00:00.000Z',
    sourceBytes: Buffer.alloc(LIMITS.maxSourceBytes, 1),
    note: 'é'.repeat(LIMITS.maxNoteBytes / 2),
  });
  const candidate = proposal.memoryCandidate;
  assert.equal(proposal.persistenceAuthorized, false);
  // The caller in this fixture supplies test scope; the candidate cannot grant it.
  const scoped = { ...candidate, category: 'fact' as const, tenantId: 'test-tenant', subjectId: 'test-subject' };
  const created = await store.create(scoped);
  assert.equal(created?.status, 'NOT VERIFIED');
  assert.equal(created?.sourceRef, candidate.sourceRef);
  assert.deepEqual(await store.get('test-tenant', 'test-subject', candidate.memoryKey), created);
  assert.equal(await store.get('other-tenant', 'test-subject', candidate.memoryKey), null);
  assert.equal(await store.create(scoped), null);
  assert.match(calls.find(call => call.sql.includes('INSERT INTO'))!.sql, /ON CONFLICT .* DO NOTHING/);
});

test('memory rejects lossy UTF-16 before portable validation and persistence', async () => {
  const { parsePortableMemoryRecord } = await import('./long-term-memory.ts');
  const { store, calls } = fixture();
  const record = { ...good, status: 'NOT VERIFIED', version: 1,
    createdAt: '2026-11-23T10:00:00.000Z', updatedAt: '2026-11-23T10:00:00.000Z' };
  for (const field of ['content', 'sourceRef'] as const) {
    for (const invalid of ['\ud800', 'x\udc00y', '\udc00\ud800']) {
      assert.throws(() => parsePortableMemoryRecord({ ...record, [field]: invalid }), /well-formed Unicode/);
      await assert.rejects(() => store.create({ ...good, [field]: invalid }), /well-formed Unicode/);
      await assert.rejects(() => store.replace({ ...good, [field]: invalid }, 1), /well-formed Unicode/);
    }
    for (const valid of ['\ud83d\ude00', '\ufffd', 'x\ud83d\ude00y']) {
      assert.equal(parsePortableMemoryRecord({ ...record, [field]: valid })[field], valid);
    }
  }
  for (const field of ['tenantId', 'subjectId', 'memoryKey'] as const) {
    const invalid = 'x\ud800';
    assert.throws(() => parsePortableMemoryRecord({ ...record, [field]: invalid }), /invalid/);
    await assert.rejects(() => store.create({ ...good, [field]: invalid }), /invalid/);
    await assert.rejects(() => store.replace({ ...good, [field]: invalid }, 1), /invalid/);
  }
  assert.equal(calls.length, 0, 'rejected text and identifiers must not reach persistence');
});

test('reports malformed Unicode before UTF-8 size errors at each text limit', async () => {
  const { store, calls } = fixture();
  for (const [field, limit] of [['content', 8192], ['sourceRef', 1024]] as const) {
    const prefix = 'x'.repeat(limit - 1);
    await assert.rejects(() => store.create({ ...good, [field]: prefix + '\ud800' }), /well-formed Unicode/);
    await assert.rejects(() => store.create({ ...good, [field]: prefix + '\ufffd' }), /size limit/);
  }
  await assert.rejects(() => store.search(good.tenantId, good.subjectId, 'x'.repeat(255) + '\udc00'), /well-formed Unicode/);
  assert.equal(calls.length, 0);
});

// The history store must validate stored bytes before returning or revising a head.
// These query fixtures are deterministic; the disposable PostgreSQL suite separately
// exercises the real schema and transaction behavior.
test('v2 current reads and revisions fail closed on corrupt head bindings', async () => {
  const { PostgresMemoryHistoryStore } = await import('./postgres-memory-history.ts');
  const { canonicalMemoryLine, memoryRevisionSha256, checkMemoryRecordV2, memoryV2Format } =
    await import('./memory-record-v2.ts');
  const scope = { tenantId: 'glorifier', subjectId: 'agent-1' };
  const draft = { ...scope, memoryKey: 'knowledge.note', category: 'fact' as const,
    content: 'fixture observation', sourceRef: 'docs/SECURITY.md', classification: 'internal' as const };
  const record = checkMemoryRecordV2({
    ...draft, status: 'NOT VERIFIED', format: memoryV2Format, recordId: 'mem_' + 'a'.repeat(32),
    version: 1, supersedesSha256: null, sourceRevision: null, sourceSha256: null, expiresAt: null,
    createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z',
  });
  const digest = memoryRevisionSha256(record);
  const head = { version: '1', headSha256: digest, headRecordId: record.recordId };
  const row = { line: canonicalMemoryLine(record), revisionSha256: digest };
  const foreign = { ...record, tenantId: 'other-tenant' };
  const foreignDigest = memoryRevisionSha256(foreign);
  const cases = [
    { title: 'changed line', head, row: { ...row, line: canonicalMemoryLine({ ...record, content: 'changed' }) } },
    { title: 'dangling head', head, row: undefined },
    { title: 'head digest', head: { ...head, headSha256: 'b'.repeat(64) }, row },
    { title: 'revision digest', head, row: { ...row, revisionSha256: 'c'.repeat(64) } },
    { title: 'foreign scope with self-consistent digests', head: { ...head, headSha256: foreignDigest },
      row: { line: canonicalMemoryLine(foreign), revisionSha256: foreignDigest } },
  ];

  const mock = (held: typeof head | undefined, revision: typeof row | undefined) => {
    const calls: string[] = [];
    const query: MemoryQuery = async (sql, values = []) => {
      calls.push(sql);
      assert.deepEqual(values.slice(0, 2), [scope.tenantId, scope.subjectId]);
      assert.match(sql, /^SELECT /);
      if (sql.includes('LEFT JOIN')) return { rows: held ? [{ ...held, ...revision }] : [] };
      if (sql.includes('FROM glorifier_memory_heads')) return { rows: held ? [held] : [] };
      if (sql.includes('FROM glorifier_memory_revisions')) return { rows: revision ? [revision] : [] };
      throw new Error('unexpected query in read fixture');
    };
    return { calls, store: new PostgresMemoryHistoryStore(async work => work(query)) };
  };

  for (const item of cases) {
    const subject = mock(item.head, item.row);
    await assert.rejects(subject.store.get(scope, draft.memoryKey), /stored memory head integrity check failed/, item.title);
    assert.equal(subject.calls.length, 1, item.title);
    const writer = mock(item.head, item.row);
    await assert.rejects(writer.store.revise({ ...draft, content: 'replacement' }, digest), /stored memory head integrity check failed/, item.title);
    assert.equal(writer.calls.length, 2, item.title);
    assert.match(writer.calls[0]!, /FOR UPDATE$/);
  }

  const valid = mock(head, row);
  assert.deepEqual(await valid.store.get(scope, draft.memoryKey), record);
  assert.equal(valid.calls.length, 1, 'head and revision read in one statement');
  assert.equal(await mock(undefined, undefined).store.get(scope, draft.memoryKey), null);
});

// Historical restoration and duplicate responses are also trust boundaries: a
// canonical line alone does not bind it to the scoped revision in PostgreSQL.
test('v2 history and revert refuse tampered or foreign revision rows', async () => {
  const { PostgresMemoryHistoryStore } = await import('./postgres-memory-history.ts');
  const { canonicalMemoryLine, memoryRevisionSha256, checkMemoryRecordV2, memoryV2Format } =
    await import('./memory-record-v2.ts');
  const record = checkMemoryRecordV2({ ...good, classification: 'internal', status: 'NOT VERIFIED',
    format: memoryV2Format, recordId: 'mem_' + 'a'.repeat(32), version: 1, supersedesSha256: null,
    sourceRevision: null, sourceSha256: null, expiresAt: null,
    createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z' });
  const digest = memoryRevisionSha256(record);
  const row = { memoryKey: record.memoryKey, version: '1', revisionSha256: digest, line: canonicalMemoryLine(record) };
  const foreign = { ...record, tenantId: 'foreign' };
  const changed = { ...record, content: 'changed bytes' };
  const subject = (rows: Array<Record<string, unknown>>) => {
    const calls: string[] = [];
    const query: MemoryQuery = async (sql, values = []) => {
      calls.push(sql);
      assert.match(sql, /^SELECT /, 'invalid history must never reach a write');
      assert.match(sql, /FROM glorifier_memory_revisions/);
      assert.match(sql, /FROM glorifier_memory_heads/);
      assert.match(sql, /\(\$4::bigint IS NULL OR version <= \$4\) ORDER BY version DESC LIMIT \$5/);
      assert.deepEqual(values.slice(0, 3), [good.tenantId, good.subjectId, good.memoryKey]);
      const head = { headRecordId: record.recordId, headVersion: rows[0]?.version, headSha256: rows[0]?.revisionSha256 };
      return { rows: rows.map(value => ({ ...head, ...value })) };
    };
    return { calls, store: new PostgresMemoryHistoryStore(async work => work(query)) };
  };
  for (const corrupt of [
    { ...row, line: canonicalMemoryLine(changed) },
    { ...row, line: canonicalMemoryLine(foreign), revisionSha256: memoryRevisionSha256(foreign) },
    { ...row, version: '2' },
    { ...row, memoryKey: 'foreign-key' },
    { ...row, revisionSha256: 'f'.repeat(64) },
    { ...row, headRecordId: 'mem_' + 'b'.repeat(32) },
    { ...row, headSha256: 'f'.repeat(64) },
    { ...row, line: null },
  ]) {
    const mocked = subject([corrupt]);
    await assert.rejects(mocked.store.history(good, good.memoryKey), /stored memory history integrity/);
    await assert.rejects(mocked.store.revert(good, good.memoryKey, 1, digest), /stored memory history integrity/);
    assert.equal(mocked.calls.length, 2, 'revert must refuse before any follow-on read or write');
  }
  const second = { ...record, version: 2, supersedesSha256: digest, content: 'replacement' };
  const secondRow = { memoryKey: record.memoryKey, version: '2', revisionSha256: memoryRevisionSha256(second),
    line: canonicalMemoryLine(second) };
  assert.deepEqual(await subject([secondRow, row]).store.history(good, good.memoryKey), [second, record]);
  assert.deepEqual(await subject([]).store.history(good, good.memoryKey), []);
  const fork = { ...second, supersedesSha256: 'f'.repeat(64) };
  await assert.rejects(subject([{ ...secondRow, revisionSha256: memoryRevisionSha256(fork), line: canonicalMemoryLine(fork) }, row])
    .store.history(good, good.memoryKey), /stored memory history integrity/);
});

test('v2 history includes the maximum safe head without an unsafe cursor sentinel', async () => {
  const { PostgresMemoryHistoryStore } = await import('./postgres-memory-history.ts');
  const { canonicalMemoryLine, memoryRevisionSha256, checkMemoryRecordV2, memoryV2Format } =
    await import('./memory-record-v2.ts');
  const head = checkMemoryRecordV2({ ...good, classification: 'internal', status: 'NOT VERIFIED',
    format: memoryV2Format, recordId: 'mem_' + 'a'.repeat(32), version: Number.MAX_SAFE_INTEGER,
    supersedesSha256: null, sourceRevision: null, sourceSha256: null, expiresAt: null,
    createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z' });
  const digest = memoryRevisionSha256(head);
  const row = { memoryKey: head.memoryKey, version: String(head.version), revisionSha256: digest,
    line: canonicalMemoryLine(head), headRecordId: head.recordId, headVersion: String(head.version), headSha256: digest };
  const cursors: unknown[] = [];
  const query: MemoryQuery = async (sql, values = []) => {
    assert.match(sql, /^SELECT /, 'history and refused revert must not write');
    cursors.push(values[3]);
    return { rows: [row] };
  };
  const store = new PostgresMemoryHistoryStore(async work => work(query));
  assert.deepEqual(await store.history(good, good.memoryKey), [head]);
  assert.equal(cursors.at(-1), null, 'uncapped first page uses no numeric sentinel');
  assert.deepEqual(await store.history(good, good.memoryKey, 1, Number.MAX_SAFE_INTEGER), []);
  assert.equal(cursors.at(-1), Number.MAX_SAFE_INTEGER, 'an explicit cursor stays exclusive');
  assert.deepEqual(await store.revert(good, good.memoryKey, head.version, 'b'.repeat(64)), {
    outcome: 'conflict', record: head,
  });
  assert.equal(cursors.at(-1), null);
  const reads = cursors.length;
  for (const invalid of [Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, 1.5]) {
    await assert.rejects(store.history(good, good.memoryKey, 1, invalid), /invalid memory history cursor/);
  }
  assert.equal(cursors.length, reads, 'invalid cursors must not reach the database');
});

test('v2 duplicate detection binds a matched statement to its scoped head', async () => {
  const { PostgresMemoryHistoryStore } = await import('./postgres-memory-history.ts');
  const { canonicalMemoryLine, memoryRevisionSha256, checkMemoryRecordV2, memoryV2Format, sha256 } =
    await import('./memory-record-v2.ts');
  const record = checkMemoryRecordV2({ ...good, classification: 'internal', status: 'NOT VERIFIED',
    format: memoryV2Format, recordId: 'mem_' + 'a'.repeat(32), version: 1, supersedesSha256: null,
    sourceRevision: null, sourceSha256: null, expiresAt: null,
    createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z' });
  const digest = memoryRevisionSha256(record);
  const dedup = sha256(JSON.stringify([record.category, record.content, record.sourceRef]));
  const row = { memoryKey: record.memoryKey, version: '1', revisionSha256: digest, headSha256: digest,
    line: canonicalMemoryLine(record), headRecordId: record.recordId, headContent: record.content, headDedupSha256: dedup };
  const subject = (other: Record<string, unknown>) => {
    const calls: string[] = [];
    const query: MemoryQuery = async (sql, values = []) => {
      calls.push(sql);
      assert.match(sql, /^SELECT /, 'an invalid duplicate must never reach a write');
      if (sql.includes('dedup_sha256 = $3')) {
        assert.deepEqual(values.slice(0, 4), [good.tenantId, good.subjectId, dedup, 'copy']);
        return { rows: [other] };
      }
      assert.match(sql, /FROM glorifier_memory_heads/);
      return { rows: [] };
    };
    return { calls, store: new PostgresMemoryHistoryStore(async work => work(query)) };
  };
  const next = { ...record, memoryKey: 'copy' };
  assert.deepEqual(await subject(row).store.create(next), { outcome: 'duplicate', record });
  assert.deepEqual(await subject({ ...row, headDedupSha256: null }).store.create(next), { outcome: 'duplicate', record });
  const foreign = { ...record, tenantId: 'foreign' };
  const altered = { ...record, content: 'different statement' };
  for (const corrupt of [
    { ...row, line: canonicalMemoryLine(altered) },
    { ...row, line: canonicalMemoryLine(foreign), revisionSha256: memoryRevisionSha256(foreign), headSha256: memoryRevisionSha256(foreign) },
    { ...row, line: canonicalMemoryLine(altered), revisionSha256: memoryRevisionSha256(altered), headSha256: memoryRevisionSha256(altered),
      headContent: altered.content },
    { ...row, headSha256: 'f'.repeat(64) },
    { ...row, headRecordId: 'mem_' + 'f'.repeat(32) },
    { ...row, version: '2' },
    { ...row, memoryKey: 'copy' },
    { ...row, line: null },
  ]) {
    const mocked = subject(corrupt);
    await assert.rejects(mocked.store.create(next), /stored memory duplicate integrity/);
    assert.equal(mocked.calls.length, 1);
  }
});

test('v2 reviewed import refuses corrupt stored revisions and dangling head pointers', async () => {
  const { PostgresMemoryHistoryStore } = await import('./postgres-memory-history.ts');
  const { canonicalMemoryLine, memoryRevisionSha256, checkMemoryRecordV2, memoryV2Format, formatMemoryBundle } =
    await import('./memory-record-v2.ts');
  const record = checkMemoryRecordV2({ ...good, classification: 'internal', status: 'NOT VERIFIED',
    format: memoryV2Format, recordId: 'mem_' + 'a'.repeat(32), version: 1, supersedesSha256: null,
    sourceRevision: null, sourceSha256: null, expiresAt: null,
    createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z' });
  const digest = memoryRevisionSha256(record);
  const revision = { memoryKey: record.memoryKey, version: '1', revisionSha256: digest, line: canonicalMemoryLine(record) };
  const head = { ...revision, recordId: record.recordId, headSha256: digest };
  const bundle = formatMemoryBundle([record]);
  const subject = (heads: Array<Record<string, unknown>>, revisions: Array<Record<string, unknown>>) => {
    const calls: string[] = [];
    const query: MemoryQuery = async sql => {
      calls.push(sql);
      assert.match(sql, /^SELECT |^SET TRANSACTION /, 'corrupt imports must never reach a write');
      if (sql.startsWith('SET TRANSACTION') || sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('FROM glorifier_memory_heads')) return { rows: heads };
      if (sql.includes('FROM glorifier_memory_revisions')) return { rows: revisions };
      throw new Error('unexpected query');
    };
    return { calls, store: new PostgresMemoryHistoryStore(async work => work(query)) };
  };
  const valid = await subject([head], [revision]).store.planImport(good, bundle);
  assert.deepEqual([valid.unchangedRevisions, valid.conflicts, valid.add], [1, [], []]);
  const changed = { ...record, content: 'corrupt persisted bytes' };
  const foreign = { ...record, subjectId: 'foreign' };
  for (const [heads, revisions] of [
    [[head], [{ ...revision, line: canonicalMemoryLine(changed) }]],
    [[{ ...head, line: canonicalMemoryLine(changed) }], [revision]],
    [[{ ...head, line: null }], [revision]],
    [[{ ...head, recordId: 'mem_' + 'f'.repeat(32) }], [revision]],
    [[{ ...head, headSha256: 'f'.repeat(64) }], [revision]],
    [[head], [{ ...revision, revisionSha256: memoryRevisionSha256(foreign), line: canonicalMemoryLine(foreign) }]],
    [[], [revision]],
  ] satisfies Array<[Array<Record<string, unknown>>, Array<Record<string, unknown>>]>) {
    const mocked = subject(heads, revisions);
    await assert.rejects(mocked.store.planImport(good, bundle), /stored memory import integrity/);
    await assert.rejects(mocked.store.applyImport(good, bundle, valid.planSha256), /stored memory import integrity/);
    assert.ok(mocked.calls.every(sql => !/^(?:INSERT|UPDATE|DELETE) /.test(sql)));
  }
});


test('v2 apply establishes repeatable read before lock and never retries a serialization refusal', async () => {
  const { PostgresMemoryHistoryStore } = await import('./postgres-memory-history.ts');
  const { formatMemoryBundle } = await import('./memory-record-v2.ts');
  const calls: string[] = [];
  let attempts = 0;
  const serialization = Object.assign(new Error('concurrent memory update'), { code: '40001' });
  const store = new PostgresMemoryHistoryStore(async work => {
    attempts += 1;
    return work(async sql => {
      calls.push(sql);
      if (sql.includes('FOR UPDATE OF head')) throw serialization;
      return { rows: [] };
    });
  });
  await assert.rejects(store.applyImport(good, formatMemoryBundle([]), 'f'.repeat(64)), error => error === serialization);
  assert.equal(attempts, 1);
  assert.equal(calls[0], 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  assert.match(calls[1], /^SELECT pg_advisory_xact_lock/);
  assert.match(calls[2], /FOR UPDATE OF head$/);
  assert.equal(calls.length, 3);
});

test('v2 an empty cursor page proves a migrated anchor and its scoped head', async () => {
  const { PostgresMemoryHistoryStore } = await import('./postgres-memory-history.ts');
  const { canonicalMemoryLine, memoryRevisionSha256, checkMemoryRecordV2, memoryV2Format } =
    await import('./memory-record-v2.ts');
  const anchor = checkMemoryRecordV2({ ...good, classification: 'internal', status: 'NOT VERIFIED',
    format: memoryV2Format, recordId: `mem_${'a'.repeat(32)}`, version: 3,
    supersedesSha256: null, sourceRevision: null, sourceSha256: null, expiresAt: null,
    createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z' });
  const head = { ...anchor, version: 4, supersedesSha256: memoryRevisionSha256(anchor), content: 'later revision' };
  const row = { memoryKey: null, version: null, line: null, headRecordId: head.recordId,
    headVersion: String(head.version), headSha256: memoryRevisionSha256(head),
    anchorVersion: String(anchor.version), anchorLine: canonicalMemoryLine(anchor),
    anchorSha256: memoryRevisionSha256(anchor), headLine: canonicalMemoryLine(head),
    headRevisionSha256: memoryRevisionSha256(head) };
  const store = (result: Record<string, unknown>) => {
    const query: MemoryQuery = (sql, values = []) => {
      assert.match(sql, /^SELECT /);
      assert.deepEqual(values.slice(0, 4), [good.tenantId, good.subjectId, good.memoryKey, 2]);
      return Promise.resolve({ rows: [result] });
    };
    return new PostgresMemoryHistoryStore(work => work(query));
  };
  const linked = { ...anchor, supersedesSha256: 'b'.repeat(64) };
  for (const malformed of [{ ...row, anchorLine: canonicalMemoryLine(linked), anchorSha256: memoryRevisionSha256(linked) },
    { ...row, headLine: null }, { ...row, anchorLine: null }, { ...row, anchorSha256: 'f'.repeat(64) },
    { ...row, headRevisionSha256: 'f'.repeat(64) }, { ...row, headRecordId: `mem_${'b'.repeat(32)}` }]) {
    await assert.rejects(store(malformed).history(good, good.memoryKey, 1, 2), /stored memory history integrity/);
  }
  assert.deepEqual(await store(row).history(good, good.memoryKey, 1, 2), []);
});
