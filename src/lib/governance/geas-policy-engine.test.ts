import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateGeasPolicy, type PolicyContext } from './geas-policy-engine';

const base: PolicyContext = { actorType: 'agent', action: 'read.repository', risk: 'low' };

test('GEAS policy allows a low-risk agent read and gates high-risk agent actions', () => {
  assert.equal(evaluateGeasPolicy(base).decision, 'allow');
  assert.equal(evaluateGeasPolicy({ ...base, risk: 'high' }).decision, 'require_approval');
  assert.equal(evaluateGeasPolicy({ ...base, risk: 'critical' }).decision, 'require_approval');
  assert.equal(evaluateGeasPolicy({ ...base, externallyIrreversible: true }).decision, 'require_approval');
});

test('GEAS policy denies unrecognised actor types instead of treating them as non-agents', () => {
  for (const actorType of ['bot', 'Agent', '', 'admin']) {
    const result = evaluateGeasPolicy({ ...base, actorType: actorType as PolicyContext['actorType'], risk: 'critical' });
    assert.equal(result.decision, 'deny', `actorType=${JSON.stringify(actorType)}`);
  }
});

test('GEAS policy denies unrecognised risk levels instead of allowing them', () => {
  for (const risk of ['Critical', 'HIGH', 'emergency', '', undefined]) {
    const result = evaluateGeasPolicy({ ...base, risk: risk as PolicyContext['risk'] });
    assert.equal(result.decision, 'deny', `risk=${JSON.stringify(risk)}`);
  }
});

test('GEAS policy requires an action and matches payment actions case-insensitively', () => {
  assert.equal(evaluateGeasPolicy({ ...base, action: '' }).decision, 'deny');
  assert.equal(evaluateGeasPolicy({ ...base, action: '   ' }).decision, 'deny');
  assert.equal(evaluateGeasPolicy({ ...base, action: 'Payment.refund' }).decision, 'require_approval');
  assert.equal(evaluateGeasPolicy({ ...base, action: 'PAYMENT.capture' }).decision, 'require_approval');
  assert.equal(evaluateGeasPolicy({ ...base, action: 'payment.capture', evidenceVerified: true }).decision, 'allow');
});

test('GEAS policy never treats claimed revenue as verified without verified evidence', () => {
  assert.equal(evaluateGeasPolicy({ ...base, verifiedRevenue: true }).decision, 'deny');
});
