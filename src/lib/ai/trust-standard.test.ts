import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { evaluateGlorifierAiTrustConformance, getGlorifierAiTrustControls } from './trust-standard';
import { evaluateGatsGovernancePolicy } from '../gats-policy';
import { evaluateCompliancePolicy } from '../compliance-policy';

test('declared GATS controls cannot automatically certify conformance', () => {
  const report = evaluateGlorifierAiTrustConformance();
  assert.equal(report.controlCount, 10);
  assert.equal(report.status, 'assessment-incomplete');
  assert.equal(report.implementedCount, 0, 'no complete control has been demonstrated');
  assert.equal(report.executionAuthorized, false);
  assert.equal(report.independentVerifiedCount, 0);
  assert.equal(report.liveVerifiedCount, 0);
  assert.equal(report.controls.every(control => control.independentVerifier === null), true);
  assert.ok(report.controls.every(control => control.verificationTimestamp && control.remainingBlockers.length > 0));
});

test('GATS performs bounded evidence checks without promoting scoped checks to verification', () => {
  const report = evaluateGlorifierAiTrustConformance();
  assert.deepEqual(report.controls.map(control => control.id), getGlorifierAiTrustControls().map(control => control.id));
  assert.equal(report.localProbePassCount, 10);
  assert.ok(report.controls.every(control => control.checks.length > 0 && control.checks.every(check => check.result === 'passed')));
  assert.ok(report.controls.every(control => !['VERIFIED_OFFLINE', 'VERIFIED_LIVE', 'INDEPENDENTLY_VERIFIED'].includes(control.status)));
  assert.equal(report.controls.flatMap(control => control.checks).every(check => check.scope === 'synthetic-local-invariant'), true);
  assert.equal(report.controls.every(control => control.gitCommitSha === null && control.runtimeResults === null), true);
});

test('policy declaration checks do not claim operational compliance', () => {
  for (const report of [evaluateGatsGovernancePolicy(), evaluateCompliancePolicy()]) {
    assert.equal(report.status, 'declarations-consistent');
    assert.equal(report.runtimeConformanceVerified, false);
    assert.ok(report.controls.every(control => control.status === 'declared-consistent'));
  }
});

test('GATS routes require owner or scoped internal-service access and are read-only', () => {
  const source = readFileSync(new URL('../../../server.ts', import.meta.url), 'utf8');
  for (const path of ['/api/ai/trust/standard', '/api/ai/trust/standard/controls', '/api/ai/trust/standard/conformance']) {
    assert.ok(source.includes("app.get('" + path + "', geasRateLimit, requireOwnerOrInternalService,"), path);
  }
  assert.match(readFileSync(new URL('../governance-loop.ts', import.meta.url), 'utf8'), /trust\.executionAuthorized === true/);
});


test('declaration objects are frozen and cannot rewrite the control inventory', () => {
  const controls = getGlorifierAiTrustControls();
  assert.equal(Object.isFrozen(controls), true);
  assert.ok(controls.every(control => Object.isFrozen(control)));
});
