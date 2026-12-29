import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EvidenceInputError, readEvidenceNodeInput, readOutcomeInput } from './evidence-input';
import { getEvidenceGraph, hasEvidenceNode, recordEvidenceNode } from './governance/evidence-graph';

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

test('an evidence node needs a known type, and is shown only after it was recorded', async () => {
  for (const body of [undefined, {}, { type: 'rumour' }, { type: 'evidence', payload: 'text' }, { type: 'evidence', ref: 5 }]) {
    assert.throws(() => readEvidenceNodeInput(body), EvidenceInputError, JSON.stringify(body));
  }
  const input = readEvidenceNodeInput({ type: 'evidence', ref: 'run:1' });
  assert.deepEqual(input, { type: 'evidence', payload: {}, ref: 'run:1' });
  const before = getEvidenceGraph().nodes.length;
  await assert.rejects(recordEvidenceNode(input, async () => { throw new Error('ledger down'); }), /ledger down/);
  assert.equal(getEvidenceGraph().nodes.length, before);
  const { node, provenance } = await recordEvidenceNode(input, async recorded => `event for ${recorded.id}`);
  assert.equal(provenance, `event for ${node.id}`);
  assert.equal(hasEvidenceNode(node.id), true);
});
