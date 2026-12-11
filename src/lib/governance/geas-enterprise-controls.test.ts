import { decodeGeasDashboard } from './geas-dashboard-adapter.ts';
// Registers the standalone decoder regressions in this CI-run suite (no package.json change).
import './geas-dashboard-adapter.test.ts';
// Same pattern: the GEAS policy engine and agent authorization regressions run in GLORIFIER CI on every PR,
// not only when the path-filtered GEAS workflow triggers.
import './geas-policy-engine.test.ts';
import './agent-control-plane.test.ts';
import { strict as assert } from 'node:assert';
import {
  assertNoIrreversibleExecutionWithoutApproval,
  assessProductionCommitMatch,
  bindApproval,
  verifyApprovalBinding,
  calculateCostPerVerifiedOutcome,
  createGovernedAction,
  createProblemDetails,
  deriveVerificationStatus,
} from './geas-enterprise-controls';
import { before, test } from 'node:test';

let assertionsCompleted = false;

before(async () => {
const action=createGovernedAction({contextId:'ctx-test',capability:'deployment:write',resource:'production',payload:{commit:'abc123'},authorityEnvelopeId:'env-1',policyVersion:'GEAS-POLICY-1',risk:'high',irreversible:true,humanApprovalRequired:true,status:'AUTHORIZED'});
assert.throws(()=>assertNoIrreversibleExecutionWithoutApproval(action));
const approval=bindApproval(action,'human-owner');
assert.equal(assertNoIrreversibleExecutionWithoutApproval(action,approval),undefined);
assert.equal(verifyApprovalBinding(action,approval),true);
assert.throws(()=>bindApproval(action,'   '),/non-empty human approver ID/);
assert.throws(()=>bindApproval(action,'human-owner',0),/positive integer/);
assert.throws(()=>bindApproval(action,'human-owner',-1),/positive integer/);
assert.throws(()=>bindApproval(action,'human-owner',24*60*60_000+1),/no greater than 24 hours/);
assert.equal(verifyApprovalBinding(action,{...approval,expiresAt:new Date(Date.now()-1_000).toISOString()}),false);
assert.equal(verifyApprovalBinding(action,{...approval,revokedAt:new Date().toISOString()}),false);
assert.equal(verifyApprovalBinding(action,{...approval,actionHash:'0'.repeat(64)}),false);
const expectedCommitSha = 'a'.repeat(40);
const matchingCommit = assessProductionCommitMatch(expectedCommitSha, {
  contextId: 'ctx-test',
  commitSha: expectedCommitSha,
  environment: 'production',
  deployedAt: new Date().toISOString(),
});
assert.deepEqual(matchingCommit, {
  status: 'MATCH',
  commitMatches: true,
  deploymentAuthenticity: 'NOT_VERIFIED',
  runtimeHealth: 'NOT_VERIFIED',
  reason: 'commit identifiers match; deployment authenticity and runtime health remain not verified',
});
assert.equal('verified' in matchingCommit, false,
  'a matching commit identifier must never be exposed as deployment verification');

const mismatchedCommit = assessProductionCommitMatch(expectedCommitSha, {
  contextId: 'ctx-test',
  commitSha: 'b'.repeat(40),
  environment: 'production',
  deployedAt: new Date().toISOString(),
});
assert.equal(mismatchedCommit.status, 'MISMATCH');
assert.equal(mismatchedCommit.commitMatches, false);
assert.equal(mismatchedCommit.deploymentAuthenticity, 'NOT_VERIFIED');

const nonProductionCommit = assessProductionCommitMatch(expectedCommitSha, {
  contextId: 'ctx-test',
  commitSha: expectedCommitSha,
  environment: 'staging',
  deployedAt: new Date().toISOString(),
});
assert.equal(nonProductionCommit.status, 'UNKNOWN');
assert.equal(nonProductionCommit.commitMatches, null);

const incompleteCommitDigest = assessProductionCommitMatch('abc123', {
  contextId: 'ctx-test',
  commitSha: 'abc123',
  environment: 'production',
  deployedAt: new Date().toISOString(),
});
assert.equal(incompleteCommitDigest.status, 'UNKNOWN');
assert.equal(incompleteCommitDigest.commitMatches, null);
assert.equal(deriveVerificationStatus({deployment:{verified:true},authentication:{verified:true},authorization:{verified:true},evidence:{authoritative:true,fresh:true,contradicted:false},e2e:{passed:false}}),'PARTIALLY_VERIFIED');
const economics=calculateCostPerVerifiedOutcome({contextId:'ctx-test',workload:'test',computeCost:2,infrastructureCost:1,humanReviewCost:1,currency:'USD',verifiedOutcomeValue:20,verifiedOutcome:true});
assert.equal(economics.totalCost,4); assert.equal(economics.costPerVerifiedOutcome,0.2);
const problem=createProblemDetails({title:'Provider unavailable',status:503,detail:'No authorized provider is currently available.',code:'PROVIDER_UNAVAILABLE',retryable:true,evidenceState:'observed'});
assert.equal(problem.type,'https://glorifier.local/problems/provider_unavailable');
console.log('GEAS enterprise control tests passed');
  assertionsCompleted = true;
});

test('existing assertions completed in setup hook', () => {
  assert.ok(assertionsCompleted, 'existing assertions completed before the test case');
});

const finding = { id: 'f', controlId: 'c', status: 'unknown', severity: 'low', recommendation: 'Review' };
const baseline = { ok: true, model: { controls: [{ id: 'c' }], patterns: [], drift: [finding] } };
const completedAt = '2026-12-06T00:00:00Z';

test('does not treat unsuccessful HTTP or an unknown envelope as dashboard evidence', () => {
  for (const input of [null, {}, { ...baseline, ok: false }]) assert.equal(decodeGeasDashboard(true, input), null);
  assert.equal(decodeGeasDashboard(false, baseline), null);
});
test('never treats configured drift as observed or unavailability as zero', () => {
  assert.deepEqual(decodeGeasDashboard(true, baseline), { patterns: [], controlCount: 1, scan: null });
  assert.deepEqual(decodeGeasDashboard(true, { ok: true, model: {} }), {
    patterns: null, controlCount: null, scan: null,
  });
  assert.equal(decodeGeasDashboard(true, { ...baseline, latestScan: { completedAt: 'bad' } })?.scan, null);
});
test('preserves valid empty observations and uses strict booleans for counts', () => {
  const scan = { completedAt, sources: [{ sourceId: 's1', ok: true }, { sourceId: 's2', ok: false }], drift: [] };
  assert.deepEqual(decodeGeasDashboard(true, { ...baseline, latestScan: scan })?.scan, {
    completedAt, sourceResponses: { total: 2, responding: 1 }, findings: [],
  });
  assert.equal(decodeGeasDashboard(true, { ...baseline, latestScan: {
    ...scan, sources: [{ sourceId: 's1', ok: 'false' }], drift: [finding, finding],
  } })?.scan?.sourceResponses, null);
  assert.equal(decodeGeasDashboard(true, { ...baseline, latestScan: {
    ...scan, drift: [finding, finding],
  } })?.scan?.findings, null);
});
test('retains unknown findings and suppresses unsupported or credential-bearing evidence links', () => {
  const pattern = { id: 'p', domain: 'domain', title: 'Title', pattern: 'Text' };
  const urls = ['javascript:void(0)', 'https://user:pass@host.test/', 'https://host.test/'];
  const model = { ...baseline.model, patterns: urls.map((evidenceUrl, id) => ({ ...pattern, id: String(id), evidenceUrl })) };
  const result = decodeGeasDashboard(true, { ...baseline, model, latestScan: { completedAt, drift: [finding] } });
  assert.deepEqual(result?.patterns?.map(row => row.evidenceUrl), [null, null, urls[2]]);
  assert.equal(result?.scan?.findings?.[0].status, 'unknown');
});

test('accepts the protected GET route envelope and current GEAS scan statuses', () => {
  // Shape matches server.ts GET /api/governance/geas/architecture and
  // ArchitectureScanResult in src/lib/governance/geas-architecture-scientist.ts.
  const statuses = ['aligned', 'partial', 'drift', 'unknown'] as const;
  const severities = ['low', 'medium', 'high', 'critical'] as const;
  const latestScan = {
    scanId: 'geas-scan-fixture',
    startedAt: '2026-12-05T23:59:00Z',
    completedAt,
    sources: [{
      sourceId: 'source-fixture', ok: true, status: 200, contentHash: null,
      observedAt: completedAt, evidenceExcerpt: null, evidenceStatus: 'source-available',
    }],
    drift: statuses.map((status, i) => ({
      ...finding, id: 'finding-' + i, status, severity: severities[i],
      intended: 'Expected', observed: 'Fixture', evidenceRefs: [], createdAt: completedAt,
    })),
  };
  const decoded = decodeGeasDashboard(true, { ...baseline, latestScan });
  assert.equal(decoded?.scan?.completedAt, completedAt);
  assert.deepEqual(decoded?.scan?.sourceResponses, { responding: 1, total: 1 });
  assert.deepEqual(decoded?.scan?.findings?.map(row => row.status), statuses);
  assert.deepEqual(decoded?.scan?.findings?.map(row => row.severity), severities);
});
