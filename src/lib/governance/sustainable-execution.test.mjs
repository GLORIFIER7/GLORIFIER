import test from 'node:test';
import assert from 'node:assert/strict';
import { assessExecution, summarizeEfficiency } from './sustainable-execution.mjs';

const base = { authorized: true, leaseAcquired: true, trigger: 'work',
  requiredSafetyCheck: false, currentEvidenceReusable: false, activeDuplicate: false,
  deterministicCapable: false, attempts: 0, maxAttempts: 2, retryable: false,
  eligibleModels: [{ id: 'large', rank: 2, freeConfirmed: true }, { id: 'small', rank: 1, freeConfirmed: true }] };
test('denies missing authority even with reusable evidence', () => {
  assert.equal(assessExecution({ ...base, authorized: false, currentEvidenceReusable: true }).action, 'defer');
});
test('ordinary idle wakes avoid inference', () => {
  assert.equal(assessExecution({ ...base, trigger: 'idle' }).action, 'skip');
});
test('mandatory safety checks cannot be skipped using idle or cached evidence', () => {
  assert.equal(assessExecution({ ...base, trigger: 'idle', requiredSafetyCheck: true, currentEvidenceReusable: true, deterministicCapable: true }).action, 'deterministic');
});
test('duplicate execution waits for the existing owner', () => {
  assert.equal(assessExecution({ ...base, activeDuplicate: true }).action, 'defer');
});
test('current reusable evidence avoids recomputation', () => {
  assert.equal(assessExecution({ ...base, currentEvidenceReusable: true }).action, 'reuse');
});
test('missing execution lease prevents new work', () => {
  assert.equal(assessExecution({ ...base, leaseAcquired: false }).action, 'defer');
});
test('deterministic implementation takes precedence over inference', () => {
  assert.equal(assessExecution({ ...base, deterministicCapable: true }).action, 'deterministic');
});
test('selects lowest ranked eligible confirmed-free model', () => {
  assert.deepEqual(assessExecution(base), { action: 'model', modelId: 'small', reason: 'smallest-eligible-free-model' });
});
test('unknown or paid models are not eligible', () => {
  assert.equal(assessExecution({ ...base, eligibleModels: [{ id: 'x', rank: 1, freeConfirmed: false }] }).action, 'defer');
});
test('exhausted retry budget and nonretryable failures stop work', () => {
  assert.equal(assessExecution({ ...base, attempts: 2, retryable: true }).action, 'defer');
  assert.equal(assessExecution({ ...base, attempts: 1 }).action, 'defer');
});
test('malformed or missing budget fails closed', () => {
  assert.equal(assessExecution({ ...base, maxAttempts: NaN }).action, 'defer');
  assert.equal(assessExecution({ ...base, attempts: -1 }).action, 'defer');
  assert.equal(assessExecution({ ...base, requiredSafetyCheck: undefined }).action, 'defer');
});
test('retryable failures within budget can proceed', () => {
  assert.equal(assessExecution({ ...base, attempts: 1, retryable: true }).action, 'model');
});
const successful = { taskId: 'a', independentlyVerified: true, attempts: 1, energyWh: 2, costUsd: 0, computeSeconds: 10 };
const failed = { taskId: 'b', independentlyVerified: false, attempts: 2, energyWh: 4, costUsd: 0, computeSeconds: 20 };
test('unit efficiency includes resource cost of failed attempts', () => {
  const x = summarizeEfficiency([successful, failed]);
  assert.equal(x.verifiedTasks, 1);
  assert.equal(x.energyWhPerVerifiedTask, 6);
  assert.equal(x.costUsdPerVerifiedTask, 0);
  assert.equal(x.verifiedTasksPerComputeHour, 120);
  assert.equal(x.firstAttemptSuccessRate, 0.5);
});
test('missing measurements stay unknown rather than zero', () => {
  const x = summarizeEfficiency([successful, { ...failed, energyWh: null, costUsd: null }]);
  assert.equal(x.energyWhPerVerifiedTask, null);
  assert.equal(x.costUsdPerVerifiedTask, null);
});
test('no verified outcomes produces no per-success ratios', () => {
  assert.equal(summarizeEfficiency([failed]).energyWhPerVerifiedTask, null);
  assert.equal(summarizeEfficiency([]).firstAttemptSuccessRate, null);
});
test('duplicate task aggregates and invalid resource values are rejected', () => {
  assert.throws(() => summarizeEfficiency([successful, successful]), /duplicate/);
  assert.throws(() => summarizeEfficiency([{ ...successful, energyWh: -1 }]), /invalid/);
});
