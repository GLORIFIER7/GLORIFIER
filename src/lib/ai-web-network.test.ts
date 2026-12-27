import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { getAIWebNetworkPolicy, synchronizeAIWebNetwork } from './ai-web-network';
import { toUpsertBatches } from './db/upsert-batches';
import { before, test } from 'node:test';

let assertionsCompleted = false;

before(async () => {
const policy = getAIWebNetworkPolicy();
assert.equal(policy.architecture, 'GLORIFIER_AI_WEB_NETWORK');
assert.equal(policy.version, 'G-AI-WEB-2.0');
assert.equal(policy.humanAuthorityRemainsHighest, true);
assert.equal(policy.automaticFinancialTransfers, false);
assert.equal(policy.automaticIrreversibleProductionChanges, false);
assert.equal(policy.automaticCredentialRotation, false);
assert.equal(policy.universalInternetControlClaim, false);
assert.ok(policy.lifecycle.includes('EXECUTABLE'));
assert.ok(policy.lifecycle.includes('SETTLED'));
console.log('AI Web Network v2 governance invariants: PASS');
  assertionsCompleted = true;
});

test('existing assertions completed in setup hook', () => {
  assert.ok(assertionsCompleted, 'existing assertions completed before the test case');
});

test('upsert batches keep the last row per key, in key order, within the size limit', () => {
  const rows = [{ id: 'b', v: 1 }, { id: 'a', v: 1 }, { id: 'b', v: 2 }, { id: 'c', v: 1 }];
  assert.deepEqual(toUpsertBatches(rows, row => row.id, 2), [[{ id: 'a', v: 1 }, { id: 'b', v: 2 }], [{ id: 'c', v: 1 }]]);
  assert.deepEqual(toUpsertBatches([], () => ''), []);
  for (const size of [0, -1, 1.5, Number.NaN]) assert.throws(() => toUpsertBatches(rows, row => row.id, size), RangeError);
});

test('a re-index of 1,000 models needs a few dozen database round trips, not thousands', async () => {
  const written: Record<'nodes' | 'edges', Array<Record<string, unknown>>> = { nodes: [], edges: [] };
  const addedEdges: Array<Record<string, unknown>> = [];
  let statements = 0;
  let recordedCounts: unknown[] = [];
  const skippedId = 'model:provider-3:vendor/model-7';
  const isNewEdge = (row: Record<string, unknown>) => row.from_node === 'model:provider-0:vendor/model-8' && row.capability === 'code';
  const originalQuery = Pool.prototype.query;
  const previousUrl = process.env.DATABASE_URL;
  // No connection is opened: every query on the pool is answered by this stub.
  process.env.DATABASE_URL ??= 'postgresql://offline-fixture.invalid/glorifier';
  (Pool.prototype as any).query = async function (sql: string, params: unknown[] = []) {
    statements += 1;
    if (/FROM glorifier_model_network_nodes ORDER BY/.test(sql)) {
      return { rows: Array.from({ length: 1000 }, (_, i) => ({
        provider_id: 'provider-' + (i % 4), provider_name: 'Provider', model: 'vendor/model-' + i,
        // A provider can list one capability twice with different casing.
        capabilities: ['Reasoning', 'reasoning', 'code', 'vision', 'tools'], state: 'AVAILABLE', evidence_refs: ['probe:' + i],
      })) };
    }
    const table = /INSERT INTO glorifier_ai_web_(nodes|edges)\(/.exec(sql)?.[1] as 'nodes' | 'edges' | undefined;
    if (table && String(params[0]).startsWith('[')) {
      assert.ok(sql.includes('ORDER BY id COLLATE "C"'));
      const batch = JSON.parse(String(params[0])) as Array<Record<string, unknown>>;
      if (table === 'edges' && /ON CONFLICT DO NOTHING\s*$/.test(sql)) {
        // One edge is new here. All others are stored already.
        addedEdges.push(...batch);
        return { rows: [], rowCount: batch.filter(isNewEdge).length };
      }
      assert.ok(sql.includes(`WHERE glorifier_ai_web_${table}.observed_at < EXCLUDED.observed_at`));
      if (table === 'edges') {
        // The table has two unique keys. DO UPDATE covers one of them, so an edge that another
        // sync adds at the same moment fails on the other key unless it was added first.
        assert.deepEqual(addedEdges.slice(-batch.length), batch, 'new edges are added before the update');
      }
      assert.equal(new Set(batch.map(row => row.id)).size, batch.length, 'PostgreSQL rejects a statement that updates one row twice');
      assert.ok(batch.length <= 500, 'batch must obey the 500-row default');
      written[table].push(...batch);
      const accepted = batch.filter(row => row.id !== skippedId && row.from_node !== skippedId && !isNewEdge(row));
      return { rows: accepted.map(row => ({ id: row.id })), rowCount: accepted.length };
    }
    if (sql.includes('INSERT INTO glorifier_ai_web_sync_runs')) recordedCounts = params.slice(3, 5);
    // Listing agents first records their connections, which reads each stored row back.
    return /RETURNING/.test(sql) ? { rows: [{ id: String(params[0]) }], rowCount: 1 } : { rows: [], rowCount: 0 };
  };
  try {
    const result = await synchronizeAIWebNetwork('fixture');
    assert.equal(result.ok, true);
    assert.ok(statements < 60, `the re-index sent ${statements} statements`);
    const models = written.nodes.filter(row => row.node_type === 'model');
    assert.equal(models.length, 1000);
    assert.equal(written.nodes.length, result.nodeCount);
    assert.equal(written.edges.length, result.edgeCount);
    assert.deepEqual(addedEdges, written.edges);
    assert.equal(addedEdges.filter(isNewEdge).length, 1);
    assert.deepEqual(recordedCounts, [result.nodeCount, result.edgeCount]);
    assert.equal(result.acceptedNodeCount, result.nodeCount - 1);
    assert.equal(result.acceptedEdgeCount, result.edgeCount - 5);
    assert.equal(result.nodes.find(row => row.id === skippedId)?.writeAccepted, false);
    assert.equal(result.nodes.filter(row => row.writeAccepted).length, result.acceptedNodeCount);
    const from = `model:provider-3:vendor/model-7`;
    assert.deepEqual(models.find(row => row.id === from)?.evidence_refs, ['probe:7']);
    assert.deepEqual(
      written.edges.filter(row => row.from_node === from).map(row => [row.edge_type, row.to_node, row.capability]).sort(),
      [['capability', 'capability:code', 'code'], ['capability', 'capability:reasoning', 'reasoning'],
        ['capability', 'capability:tools', 'tools'], ['capability', 'capability:vision', 'vision'], ['provider', 'provider:provider-3', null]],
    );
  } finally {
    (Pool.prototype as any).query = originalQuery;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  }
});
