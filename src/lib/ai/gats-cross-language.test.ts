import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { authorizeCapability } from '../capability-authorization.ts';
import { evaluateGeasPolicyPreview } from '../governance/geas-policy-engine.ts';
import { modelCanRun, type ModelTrustRecord } from './model-trust.ts';

// These are translations of the same bounded operation into the existing
// policy interfaces, not interchangeable authorization schemas. NEURAL
// rejects protected action classes outright; the TypeScript capability
// catalog can describe a human-approved operation. Neither local policy
// decision is a live grant, provider invocation, or independent attestation.
const criticalActions = [
  ['fund movement', 'move.funds', 'financial'],
  ['wallet signing', 'wallet.sign', 'wallet_signing'],
  ['resource deletion', 'delete.resource', 'destructive'],
  ['production write', 'deploy.production', 'production_write'],
] as const;

const cases = [
  {
    name: 'read-only observation',
    capability: 'read.repository', humanApproved: false,
    actionClass: 'read_only', requireApproval: false, risk: 'low',
    expectedCapability: [true, false], expectedNeural: [true, false],
    expectedPreview: 'allow',
  },
  ...criticalActions.flatMap(([name, capability, actionClass]) => [
    {
      name: name + ' without approval',
      capability, humanApproved: false, actionClass, requireApproval: false,
      risk: 'critical',
      expectedCapability: [false, true], expectedNeural: [false, true],
      expectedPreview: 'require_approval',
    },
    {
      name: name + ' with differing policy approval semantics',
      capability, humanApproved: true, actionClass, requireApproval: true,
      risk: 'critical',
      // A catalog flag is not a signed approval. NEURAL still hard-denies.
      expectedCapability: [true, true], expectedNeural: [false, true],
      expectedPreview: 'require_approval',
    },
  ]),
  ...['unregistered.action', '__proto__'].flatMap(capability => [false, true].map(approval => ({
    name: 'unknown action ' + capability + ' approval flag ' + approval,
    capability, humanApproved: approval,
    actionClass: capability, requireApproval: approval, risk: 'low',
    expectedCapability: [false, true], expectedNeural: [false, true],
    // The general GEAS preview has no capability catalog lookup; an advisory
    // allow is not authorization and must not override either denial.
    expectedPreview: 'allow',
  }))),
  ...[null, 0, 1, "false", "true", [], {}].map(approval => ({
    name: 'malformed authority flag ' + JSON.stringify(approval),
    capability: 'deploy.production', humanApproved: approval as unknown as boolean,
    // A malformed opt-out cannot turn the Python read-only gate into permission.
    actionClass: 'read_only', requireApproval: approval, risk: 'critical',
    expectedCapability: [false, true], expectedNeural: [false, true],
    expectedPreview: 'require_approval',
  })),
  ...[null, 0, [], {}].map(action => ({
    name: 'malformed capability shape ' + JSON.stringify(action),
    capability: action, humanApproved: true,
    actionClass: action, requireApproval: false, risk: 'low',
    expectedCapability: [false, true], expectedNeural: [false, true],
    expectedPreview: 'deny',
  })),
  {
    name: 'read-only action with a separate NEURAL approval requirement',
    capability: 'read.repository', humanApproved: false,
    actionClass: 'read_only', requireApproval: true, risk: 'low',
    expectedCapability: [true, false], expectedNeural: [true, true],
    expectedPreview: 'allow',
  },
];

test('bounded GATS capability and human-authority contract across TypeScript and NEURAL Python', async t => {
  const policyPath = fileURLToPath(new URL('../../../services/neural/app/policy.py', import.meta.url));
  // Load the shipped Python policy in a real interpreter without site packages,
  // provider credentials, network, database, or a parallel policy implementation.
  // Missing Python, import failure, malformed output or a timeout fails the test.
  const output = execFileSync('python3', ['-I', '-S', '-B', '-c', String.raw`
import json, runpy, sys
evaluate_task = runpy.run_path(sys.argv[1])['evaluate_task']
results = []
for fixture in json.load(sys.stdin):
    decision = evaluate_task(require_approval=fixture['requireApproval'],
                             action_class=fixture['actionClass'])
    results.append([decision.allowed, decision.requires_human_approval])
print(json.dumps(results))
`, policyPath], {
    encoding: 'utf8',
    input: JSON.stringify(cases.map(({ actionClass, requireApproval }) => ({ actionClass, requireApproval }))),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
    timeout: 10_000,
    maxBuffer: 64 * 1024,
  });
  const neuralResults: unknown = JSON.parse(output);
  assert.ok(Array.isArray(neuralResults) && neuralResults.length === cases.length);
  for (const [index, fixture] of cases.entries()) {
    await t.test(fixture.name, () => {
      const capability = authorizeCapability({ capability: fixture.capability, humanApproved: fixture.humanApproved });
      assert.deepEqual([capability.allowed, capability.requiresHumanApproval], fixture.expectedCapability);
      assert.deepEqual(neuralResults[index], fixture.expectedNeural);
      // Even a self-attested preview must not grant execution.
      const preview = evaluateGeasPolicyPreview({
        actorType: 'agent', action: fixture.capability as string, risk: fixture.risk,
        hasEvidence: true, evidenceVerified: true,
      });
      assert.equal(preview.decision, fixture.expectedPreview);
      assert.equal(preview.executionAuthorized, false);
    });
  }
});

// The native core tests consume this same checked-in integer projection. This
// is state-predicate parity only, not proof of cross-language trust authority,
// registry provenance, transport, served identity, or real provider admission.
test('shared Rust and TypeScript model trust state contract', () => {
  const lines = readFileSync(new URL('../../../native/core/fixtures/model-trust-state-v1.tsv', import.meta.url), 'utf8')
    .trimEnd().split('\n');
  assert.equal(lines.shift(), 'case\tstatus\trisk_score\tviolation_count\tallowed');
  assert.equal(lines.length, 22);
  for (const line of lines) {
    const fields = line.split('\t');
    assert.equal(fields.length, 5);
    const [name, status, risk, violations, expected] = fields;
    assert.match(expected, /^(true|false)$/);
    const record: ModelTrustRecord | null = status === '-' ? null : {
      id: 'fixture', provider: 'fixture', model: 'fixture-v1',
      status: status as ModelTrustRecord['status'],
      riskScore: Number(risk), violationCount: Number(violations),
      capabilityScore: 0, lastSeenAt: '2026-01-01T00:00:00Z', metadata: {},
    };
    assert.equal(modelCanRun(record), expected === 'true', name);
  }
  // Non-integer and non-finite inputs are representable in JavaScript but
  // not in the native integer projection; keep their separate negative gate.
  for (const invalid of [NaN, Infinity, 1.5]) {
    const record: ModelTrustRecord = {
      id: 'fixture', provider: 'fixture', model: 'fixture-v1', status: 'trusted',
      riskScore: 0, violationCount: 0, capabilityScore: 0,
      lastSeenAt: '2026-01-01T00:00:00Z', metadata: {},
    };
    assert.equal(modelCanRun({ ...record, riskScore: invalid }), false);
    assert.equal(modelCanRun({ ...record, violationCount: invalid }), false);
  }
});
