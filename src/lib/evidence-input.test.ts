import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { EvidenceInputError, readEvidenceEdgeInput, readEvidenceNodeInput, readOutcomeInput } from './evidence-input';
import { evidenceGraphFromRecords, getEvidenceGraph, hasEvidenceNodes } from './governance/evidence-graph';

test('an outcome never invents who authorized it', () => {
  const plain = readOutcomeInput({ opportunityRef: 'order-1' });
  assert.equal(plain.authorizedBy, null);
  assert.equal(plain.authorizationAt, null);
  assert.deepEqual(plain.evidence, []);
  const stated = readOutcomeInput({ opportunityRef: 'order-1', authorizedBy: 'owner', authorizationAt: '2026-01-02T03:04:05Z', evidence: [{ ref: 'a' }] });
  assert.equal(stated.authorizedBy, 'owner');
  assert.equal(stated.authorizationAt, '2026-01-02T03:04:05.000Z');
  for (const body of [
    undefined, null, [], {}, { opportunityRef: ' ' },
    { opportunityRef: 'x', authorizedBy: 'owner' },
    { opportunityRef: 'x', authorizationAt: '2026-01-02T03:04:05Z' },
    { opportunityRef: 'x', authorizedBy: 'owner', authorizationAt: 'soon' },
    { opportunityRef: 'x', authorizedBy: 'owner', authorizationAt: '2999-01-01T00:00:00Z' },
    { opportunityRef: 'x', evidence: ['text'] }, { opportunityRef: 'x', evidence: 'text' }, { opportunityRef: 'x', observedWhat: 'text' },
  ]) assert.throws(() => readOutcomeInput(body), EvidenceInputError, JSON.stringify(body));
});

test('an evidence node needs a known type, and a link needs both ends', () => {
  for (const body of [undefined, {}, { type: 'rumour' }, { type: 'evidence', payload: 'text' }, { type: 'evidence', ref: 5 }]) {
    assert.throws(() => readEvidenceNodeInput(body), EvidenceInputError, JSON.stringify(body));
  }
  assert.deepEqual(readEvidenceNodeInput({ type: 'evidence', ref: 'run:1' }), { type: 'evidence', payload: {}, ref: 'run:1' });
  for (const body of [undefined, {}, { from: 'a' }, { from: 'a', to: ' ' }, { from: 'a', to: 'b', relation: {} }]) {
    assert.throws(() => readEvidenceEdgeInput(body), EvidenceInputError, JSON.stringify(body));
  }
  assert.deepEqual(readEvidenceEdgeInput({ from: 'a', to: 'b' }), { from: 'a', to: 'b', relation: 'supports' });
});

test('the evidence graph is what the stored records say', () => {
  const at = '2026-01-02T03:04:05.000Z';
  const graph = evidenceGraphFromRecords([
    { type: 'observation', payload: { evidenceNodeId: 'n1', payload: { seen: 1 } }, sourceRef: 'run:1', createdAt: at },
    { type: 'evidence', payload: { evidenceNodeId: 'n2' }, createdAt: at },
    { type: 'evidence', payload: { evidenceNodeId: 'n1', payload: { seen: 2 } }, createdAt: at },
    { type: 'evidence', payload: { evidenceEdge: { from: 'n1', to: 'n2', relation: 'supports' } }, createdAt: at },
    { type: 'evidence', payload: { evidenceEdge: { from: 'n1', to: 'gone', relation: 'supports' } }, createdAt: at },
    { type: 'decision', payload: { evidenceEdge: null }, createdAt: at },
  ]);
  assert.deepEqual(graph, {
    nodes: [
      { id: 'n1', type: 'observation', ref: 'run:1', payload: { seen: 1 }, createdAt: at },
      { id: 'n2', type: 'evidence', payload: {}, createdAt: at },
    ],
    edges: [{ from: 'n1', to: 'n2', relation: 'supports' }],
  });
});

test('no ledger yet means no evidence, and an unreachable ledger is an error', async t => {
  const old = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1:1/fixture';
  t.after(() => { if (old === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = old; });
  let failure = Object.assign(new Error('relation does not exist'), { code: '42P01' });
  t.mock.method(Pool.prototype, 'query', async () => { throw failure; });
  assert.deepEqual(await getEvidenceGraph(), { nodes: [], edges: [], truncated: false });
  assert.equal(await hasEvidenceNodes('n1', 'n2'), false);
  failure = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
  await assert.rejects(getEvidenceGraph(), /connection refused/);
  await assert.rejects(hasEvidenceNodes('n1'), /connection refused/);
});
