import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateGeasPolicy, evaluateGeasPolicyPreview, type PolicyContext } from './geas-policy-engine';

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

test('high-impact and irreversible actions never get an automatic allow, regardless of actor labels', () => {
  for (const actorType of ['human', 'agent', 'system'] as const) {
    for (const risk of ['high', 'critical'] as const) {
      const result = evaluateGeasPolicy({
        actorType, risk, action: 'advisory.review', hasEvidence: true, evidenceVerified: true,
      });
      assert.equal(result.decision, 'require_approval', actorType + '/' + risk);
    }
    for (const risk of ['low', 'medium'] as const) {
      assert.equal(evaluateGeasPolicy({
        actorType, risk, action: 'external.action', externallyIrreversible: true,
      }).decision, 'require_approval', actorType + '/' + risk + '/irreversible');
    }
  }
});

test('the public policy preview is non-authorizing and cannot verify its own evidence', () => {
  const payment = evaluateGeasPolicyPreview({
    actorType: 'human', action: 'payment.capture', risk: 'low', evidenceVerified: true,
  });
  assert.equal(payment.decision, 'require_approval');
  assert.equal(payment.executionAuthorized, false);
  assert.equal(evaluateGeasPolicyPreview({ ...base, risk: 'critical', actorType: 'system',
    humanAuthorized: true }).decision, 'require_approval');
  assert.equal(evaluateGeasPolicyPreview({ ...base, verifiedRevenue: true,
    evidenceVerified: true }).decision, 'deny');
  assert.deepEqual(evaluateGeasPolicyPreview(base), {
    decision: 'allow', reasons: ['policy requirements satisfied'], executionAuthorized: false,
  });
});

test('policy preview refuses malformed or ambiguous inputs rather than coercing them', () => {
  for (const malformed of [null, [], { ...base, risk: undefined },
    { ...base, action: 123 }, { ...base, action: '   ' }, { ...base, externallyIrreversible: 'false' },
    { ...base, evidenceVerified: 1 }]) {
    const decision = evaluateGeasPolicyPreview(malformed);
    assert.equal(decision.decision, 'deny');
    assert.equal(decision.executionAuthorized, false);
  }
});


test('preview requires own explicit fields and ignores inherited optional flags', () => {
  for (const key of ['actorType', 'risk', 'action'] as const) {
    const { [key]: inherited, ...own } = base;
    const input = Object.assign(Object.create({ [key]: inherited }), own);
    assert.equal(evaluateGeasPolicyPreview(input).decision, 'deny', key);
  }
  const input = Object.assign(Object.create({ externallyIrreversible: true }), base);
  assert.equal(evaluateGeasPolicyPreview(input).decision, 'allow');
});

test('trusted GEAS input rejects contradictory or non-boolean evidence and malformed context', () => {
  for (const malformed of [null, [], Object.create(base),
    { ...base, externallyIrreversible: 0 }, { ...base, hasEvidence: 'true' },
    { ...base, verifiedRevenue: 1 }, { ...base, estimatedRevenue: 'false' },
    { ...base, action: 'payment.capture', evidenceVerified: 'false' },
    { ...base, action: 'payment.capture', hasEvidence: false, evidenceVerified: true },
  ]) {
    assert.equal(evaluateGeasPolicy(malformed as PolicyContext).decision, 'deny');
  }
  const payment = { ...base, action: 'payment.capture', get evidenceVerified(): boolean {
    throw new Error('policy must never invoke an accessor');
  }};
  assert.equal(evaluateGeasPolicy(payment).decision, 'deny');
});

test('conflicting revenue classifications and unavailable inputs are denied', () => {
  assert.equal(evaluateGeasPolicy({ ...base, hasEvidence:true, evidenceVerified:true,
    verifiedRevenue:true, estimatedRevenue:true }).decision, 'deny');
  const {proxy, revoke} = Proxy.revocable(base, {});
  revoke();
  assert.equal(evaluateGeasPolicy(proxy).decision, 'deny');
  assert.equal(evaluateGeasPolicyPreview(proxy).decision, 'deny');
  assert.equal(evaluateGeasPolicyPreview(proxy).executionAuthorized, false);
});

test('contradictions and malformed flags retain priority over identity and approval decisions', () => {
  assert.deepEqual(evaluateGeasPolicy({ ...base, actorType: 'invalid' as PolicyContext['actorType'],
    risk: 'critical', evidenceVerified: 'true' as unknown as boolean }), {
    decision: 'deny', reasons: ['invalid policy evidence or action flag'],
  });
  assert.deepEqual(evaluateGeasPolicy({ ...base, actorType: 'invalid' as PolicyContext['actorType'],
    risk: 'critical', estimatedRevenue: true, verifiedRevenue: true }), {
    decision: 'deny', reasons: ['estimated value cannot be treated as verified revenue'],
  });
  assert.deepEqual(evaluateGeasPolicy({ ...base, risk: 'critical', action: 'Payment.capture',
    externallyIrreversible: true, estimatedRevenue: true }), {
    decision: 'require_approval', reasons: ['estimated value cannot be treated as verified revenue',
      'irreversible external actions require explicit authorization'],
  });
});
