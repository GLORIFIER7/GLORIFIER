/** Reproducible synthetic-only comparison. Run against a fresh disposable local DB; never production. */
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Pool } from 'pg';
import { PostgresMemoryHistoryStore } from '../../src/lib/memory/postgres-memory-history.ts';
import { createPostgresMemoryTransaction } from '../../src/lib/memory/postgres-memory-adapter.ts';
import { formatMemoryBundle, memoryRevisionSha256, sha256 } from '../../src/lib/memory/memory-record-v2.ts';
import { recallMemory } from '../../src/lib/memory/memory-recall.ts';

const connectionString = process.env.MEMORY_TEST_DATABASE_URL ?? '';
const target = new URL(connectionString || 'postgresql://missing');
if (connectionString === process.env.DATABASE_URL || target.hostname !== '127.0.0.1' ||
    target.pathname !== '/glorifier_test' || target.username !== 'glrtest' || !['postgresql:', 'postgres:'].includes(target.protocol) || target.password || target.search || target.hash || !target.port) {
  throw new Error('MEMORY_TEST_DATABASE_URL must identify a disposable loopback glorifier_test database');
}
const pool = new Pool({ connectionString, max: 4 });
const clock = () => new Date('2026-12-29T00:00:00.000Z');
const scope = { tenantId: `benchmark-${randomUUID().replaceAll('-', '')}`, subjectId: 'agent-fixture' };
const policy = { ...scope, allowedClassifications: ['internal'] };
const store = new PostgresMemoryHistoryStore(createPostgresMemoryTransaction(pool), clock);
const scenarios = [
  ['database transaction', 'database transaction', 'database write in a transaction'],
  ['memory recovery', 'memory recovery', 'memory restore and recovery'],
  ['agent authorization', 'agent authorization', 'agent action with approval'],
  ['digital me', 'digital me', 'digital counterpart'],
];
const fixed = '2026-12-28T00:00:00.000Z';
const rows = Array.from({ length: 10000 }, (_, i) => {
  const scenario = i % 250 === 0 ? scenarios[Math.floor(i / 250) % 4] : null;
  const content = scenario ? `${Math.floor(i / 1000) % 2 ? scenario[2] : scenario[1]} fixture ${i}` : `unrelated fixture ${i}`;
  return { ...scope, memoryKey: `doc-${String(i).padStart(5, '0')}`, category: 'fact', content,
    sourceRef: `fixture:${i}`, status: 'NOT VERIFIED', version: 1, createdAt: fixed, updatedAt: fixed,
    format: 'glorifier-memory-v2', recordId: `mem_${i.toString(16).padStart(32, '0')}`, classification: 'internal',
    sourceRevision: null, sourceSha256: null, supersedesSha256: null, expiresAt: null };
});
const byKey = new Map(rows.map(row => [row.memoryKey, row]));
const k = 10, maxBytes = 65536;
async function literal(query, pageLimit = 25) {
  let cursor = null, scanned = 0, pages = 0;
  const keys = [];
  do {
    const page = await store.search(scope, query, k - keys.length, cursor);
    keys.push(...page.records.map(row => row.memoryKey)); scanned += page.scanned; pages++; cursor = page.cursor;
    assert.ok(page.scanned <= 500);
  } while (cursor && keys.length < k && pages < pageLimit);
  return { keys, scanned, pages, incomplete: Boolean(cursor && keys.length < k) };
}
function ranked(snapshot, query) {
  const result = recallMemory(snapshot, policy, { query, limit: k, maxBytes }, clock());
  for (const citation of result.evidence) {
    const row = byKey.get(citation.memoryKey);
    assert.ok(row); assert.equal(citation.revisionSha256, memoryRevisionSha256(row));
    assert.equal(citation.recordId, row.recordId); assert.equal(citation.version, row.version); assert.equal(citation.sourceRef, row.sourceRef);
    assert.equal(row.content.slice(citation.startUtf16, citation.startUtf16 + citation.quote.length), citation.quote);
  }
  return { keys: result.evidence.map(hit => hit.memoryKey), responseBytes: Buffer.byteLength(JSON.stringify(result)), truncated: result.truncated };
}
const metrics = (keys, relevant) => {
  const hits = keys.filter(key => relevant.has(key)).length;
  const rank = keys.findIndex(key => relevant.has(key));
  return { returned: keys.length, precisionAt10: hits / k, recallAt10: hits / relevant.size, reciprocalRank: rank < 0 ? 0 : 1 / (rank + 1) };
};
const pct = (values, q) => +[...values].sort((a,b)=>a-b)[Math.ceil(values.length*q)-1].toFixed(3);
try {
  await store.initialize();
  const bundle = formatMemoryBundle(rows);
  const plan = await store.planImport(scope, bundle);
  await store.applyImport(scope, bundle, plan.planSha256);
  const snapshot = await store.exportRecallBundle(scope);
  assert.equal(snapshot.nextAfterKey, null); assert.equal(snapshot.sha256, sha256(bundle));
  const allTimes = { literal: [], rankOnly: [], auditedRecall: [] }, results = [];
  for (const [query, phrase, alternate] of scenarios) {
    const relevant = new Set(rows.filter(row => row.content.startsWith(`${phrase} fixture`) || row.content.startsWith(`${alternate} fixture`)).map(row => row.memoryKey));
    const firstWindow = await literal(query, 1), exhaustive = await literal(query), recall = ranked(snapshot, query);
    for (let n=0;n<3;n++) {
      const methods = n%2 ? ['auditedRecall','rankOnly','literal'] : ['literal','rankOnly','auditedRecall'];
      for (const method of methods) {
        const start = performance.now();
        const output = method === 'literal' ? await literal(query) : ranked(method === 'rankOnly' ? snapshot : await store.exportRecallBundle(scope), query);
        allTimes[method].push(performance.now()-start);
        assert.deepEqual(output.keys, method === 'literal' ? exhaustive.keys : recall.keys);
      }
    }
    results.push({ query, relevant: relevant.size, firstWindow: { ...metrics(firstWindow.keys,relevant), scanned:firstWindow.scanned, pages:firstWindow.pages,incomplete:firstWindow.incomplete },
      literal: { ...metrics(exhaustive.keys,relevant), scanned:exhaustive.scanned,pages:exhaustive.pages,incomplete:exhaustive.incomplete },
      ranked: { ...metrics(recall.keys,relevant), responseBytes:recall.responseBytes,truncated:recall.truncated, citationsVerified:recall.keys.length } });
  }
  // Separate fixed hard negatives: no token overlap is never semantic retrieval.
  const small = rows.slice(0, 4).map((row, i) => ({ ...row, content: ['database transaction safety policy','database transaction unrelated sales phrase','recovering durable data after restart','restore persisted records after restart'][i] }));
  const smallBundle = formatMemoryBundle(small);
  const smallSnap = { bundle: smallBundle, sha256:sha256(smallBundle), nextAfterKey:null };
  const negatives = ['database transaction','memory recovery','zzzz no answer'].map(query => ({query, keys:recallMemory(smallSnap,policy,{query,limit:k,maxBytes},clock()).evidence.map(hit=>hit.memoryKey)}));
  console.log(JSON.stringify({ node:process.version,icu:process.versions.icu,records:rows.length,repeatsPerQuery:3,maxBytes,results,
    timingMs:Object.fromEntries(Object.entries(allTimes).map(([method,times])=>[method,{samples:times.length,p50:pct(times,.5),p95:pct(times,.95)}])),
    hardNegativeExamples:negatives,combinedProcessRssBytes:process.memoryUsage().rss,classification:'synthetic lexical content+key fusion; no semantic or production claim'},null,2));
} finally { await pool.end(); }
