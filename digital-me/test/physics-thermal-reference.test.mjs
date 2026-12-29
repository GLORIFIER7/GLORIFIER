import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { evaluateThermalRelaxation, THERMAL_REFERENCE_LIMITS } from '../src/physics-thermal-reference.mjs';

const scenario = (overrides = {}) => ({
  initialKelvin: 320, ambientKelvin: 300, relaxationPerSecond: 0.1,
  durationSeconds: 10, steps: 100, absoluteToleranceKelvin: 0.11,
  ...overrides,
});

test('one time constant has analytical loss factor e^-1 and bounded Euler error', () => {
  const result = evaluateThermalRelaxation(scenario());
  assert.equal(result.units.temperature, 'K');
  assert.equal(result.units.relaxationRate, 's^-1');
  assert.ok(Math.abs(result.analyticalKelvin - (300 + 20 * Math.exp(-1))) < 1e-12);
  assert.ok(Math.abs(result.numericalKelvin - (300 + 20 * 0.99 ** 100)) < 1e-12);
  assert.ok(result.absoluteErrorKelvin > 0);
  assert.equal(result.comparisonBoundSatisfied, true);
  assert.equal(result.comparisonBoundWithinTolerance, true);
  assert.equal(result.analyticalAgreementWithinTolerance, true);
  assert.equal(result.stepsExecuted, 100);
});

test('step refinement reduces global Euler error at the expected first-order rate', () => {
  const coarse = evaluateThermalRelaxation(scenario({ steps: 50 }));
  const fine = evaluateThermalRelaxation(scenario({ steps: 100 }));
  const ratio = coarse.absoluteErrorKelvin / fine.absoluteErrorKelvin;
  assert.ok(ratio > 1.9 && ratio < 2.1, String(ratio));
  assert.ok(fine.truncationBoundKelvin < coarse.truncationBoundKelvin);
});

test('passive cooling and warming never move away from an ideal ambient reservoir', () => {
  for (const initialKelvin of [200, 250, 300, 350, 400]) {
    for (const ambientKelvin of [200, 300, 400]) {
      for (const steps of [2, 3, 10, 50, 100, 8192]) {
        const result = evaluateThermalRelaxation(scenario({ initialKelvin, ambientKelvin, steps }));
        const low = Math.min(initialKelvin, ambientKelvin);
        const high = Math.max(initialKelvin, ambientKelvin);
        assert.ok(result.numericalKelvin >= low && result.numericalKelvin <= high);
        assert.equal(result.monotonicExcess, true);
        assert.equal(result.comparisonBoundSatisfied, true);
      }
    }
  }
});

test('zero time, zero relaxation, and equal temperatures are stationary', () => {
  for (const change of [{ durationSeconds: 0 }, { relaxationPerSecond: 0 }, { ambientKelvin: 320 }]) {
    const result = evaluateThermalRelaxation(scenario(change));
    assert.equal(result.analyticalKelvin, 320);
    assert.equal(result.numericalKelvin, 320);
    assert.equal(result.absoluteErrorKelvin, 0);
  }
});

test('negative numeric outcomes are preserved without claiming verification', () => {
  const result = evaluateThermalRelaxation(scenario({ steps: 2, absoluteToleranceKelvin: 1e-9 }));
  assert.equal(result.analyticalAgreementWithinTolerance, false);
  assert.equal(result.comparisonBoundWithinTolerance, false);
  assert.equal(result.comparisonBoundSatisfied, true);
  for (const field of ['sourceAuthenticityVerified', 'independentReviewVerified', 'executionAuthorized',
    'persistenceAuthorized', 'publicationAuthorized']) assert.equal(result[field], false);
  assert.equal(result.evidence, 'NOT VERIFIED');
  assert.equal(result.providerCalls, 0);
  assert.equal(result.externalSpendUsd, 0);
});

test('input digest is deterministic across property ordering and binds each field', () => {
  const first = scenario();
  const result = evaluateThermalRelaxation(first);
  assert.equal(result.inputSha256, createHash('sha256').update(JSON.stringify(first)).digest('hex'));
  assert.deepEqual(evaluateThermalRelaxation(Object.fromEntries(Object.entries(first).reverse())), result);
  assert.notEqual(evaluateThermalRelaxation(scenario({ steps: 101 })).inputSha256, result.inputSha256);
});

test('invalid type, scope, units, numeric range and unstable discretization are refused', () => {
  for (const change of [
    { initialKelvin: 199 }, { initialKelvin: NaN }, { ambientKelvin: 401 }, { ambientKelvin: '300' },
    { relaxationPerSecond: -1 }, { relaxationPerSecond: Infinity },
    { relaxationPerSecond: 1.1 }, { durationSeconds: -1 }, { durationSeconds: Infinity },
    { durationSeconds: THERMAL_REFERENCE_LIMITS.maxDurationSeconds + 1 },
    { durationSeconds: 600 }, { steps: 0 }, { steps: 0.5 }, { steps: 8193 }, { steps: 1 },
    { absoluteToleranceKelvin: 0 }, { absoluteToleranceKelvin: NaN }, { absoluteToleranceKelvin: 2 },
    { executionAuthorized: true }, { units: 'Celsius' },
  ]) assert.throws(() => evaluateThermalRelaxation(scenario(change)));
  assert.throws(() => evaluateThermalRelaxation(null));
  assert.throws(() => evaluateThermalRelaxation(Object.create(scenario())));
  const missing = scenario(); delete missing.durationSeconds;
  assert.throws(() => evaluateThermalRelaxation(missing));
  const injected = scenario(); injected[Symbol('unexpected')] = true;
  assert.throws(() => evaluateThermalRelaxation(injected));
  const accessor = scenario(); let accessed = false;
  Object.defineProperty(accessor, 'durationSeconds', { get() { accessed = true; return 0; } });
  assert.throws(() => evaluateThermalRelaxation(accessor));
  assert.equal(accessed, false);
});
