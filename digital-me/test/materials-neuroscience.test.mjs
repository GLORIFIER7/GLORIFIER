import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MATERIALS_NEUROSCIENCE_LIMITS,
  evaluateSiliconCrystalDensity,
  compareSyntheticNeuronModels,
} from '../src/materials-neuroscience.mjs';

const BASE = { timeConstantSteps: 2, threshold: 0.6, drives: [1, 1, 1, 0, 1, 1] };
const close = (actual, expected, absTolerance = 1e-12) => {
  assert.ok(Math.abs(actual - expected) <= absTolerance, `${actual} differs from ${expected}`);
};

function noAuthority(result) {
  assert.equal(result.evidence, 'NOT VERIFIED');
  assert.equal(result.providerCalls, 0);
  assert.equal(result.externalSpendUsd, 0);
  for (const flag of ['executionAuthorized', 'persistenceAuthorized', 'publicationAuthorized', 'independentlyVerified',
    'liveVerified', 'medicalValidationClaimed', 'biologicalEquivalenceClaimed']) assert.equal(result[flag], false);
  assert.match(result.inputSha256, /^[a-f0-9]{64}$/u);
}

test('fixed benign bulk silicon density agrees with NIST rounded reference and molar-volume table', () => {
  const value = evaluateSiliconCrystalDensity();
  close(value.computed.densityGramPerCm3, 2.329, 0.0001);
  assert.ok(value.comparison.withinRoundedDensityTolerance);
  assert.ok(value.comparison.withinMolarVolumeTolerance);
  close(value.computed.molarVolumeM3PerMol, 1.205883199e-5, 1e-12);
  assert.notEqual(value.computed.densityGramPerCm3, value.reference.roundedDensityGramPerCm3);
  assert.equal(value.reference.material, 'silicon');
  assert.equal(value.reference.atomsPerCell, 8);
  assert.equal(value.reference.latticeTemperatureCelsius, 22.5);
  assert.equal(value.reference.sourceRefs.length, 4);
  assert.deepEqual(value, evaluateSiliconCrystalDensity({}));
  noAuthority(value);
});

test('SI and independent angstrom/cm arithmetic agree without a measured-result claim', () => {
  const value = evaluateSiliconCrystalDensity();
  // Separate unit conversion: centimetres per angstrom = 1e-8.
  const density = (8 * 28.0855) / (6.02214076e23 * (5.431020511e-8 ** 3));
  close(value.computed.densityGramPerCm3, density);
  const volume = 6.02214076e23 / 8 * (5.431020511e-10 ** 3);
  close(value.computed.molarVolumeM3PerMol, volume, 1e-19);
  assert.equal(value.experimentalMeasurementPerformed, false);
  assert.throws(() => evaluateSiliconCrystalDensity({ material: 'another material' }));
  assert.throws(() => evaluateSiliconCrystalDensity(null));
});

test('synthetic leaky state integrates history; stateless threshold has no history', () => {
  const result = compareSyntheticNeuronModels(BASE);
  assert.deepEqual(result.statelessActivationIndices, [0, 1, 2, 4, 5]);
  assert.deepEqual(result.spikeIndices, [1, 5]);
  const weight = 1 - Math.exp(-0.5);
  close(result.preResetStates[0], weight);
  close(result.preResetStates[1], 1 - Math.exp(-1));
  assert.equal(result.postResetStates[1], 0);
  close(result.preResetStates[2], weight);
  close(result.preResetStates[3], Math.exp(-0.5) * weight);
  noAuthority(result);
});

test('constant subthreshold input follows independent closed-form exponential without spikes', () => {
  const drives = Array(64).fill(0.3);
  const result = compareSyntheticNeuronModels({ timeConstantSteps: 8, threshold: 0.8, drives });
  assert.deepEqual(result.spikeIndices, []);
  assert.deepEqual(result.statelessActivationIndices, []);
  for (let index = 0; index < drives.length; index++) {
    const analytical = 0.3 * (1 - Math.exp(-(index + 1) / 8));
    close(result.preResetStates[index], analytical);
    close(result.postResetStates[index], analytical);
  }
});

test('zero input remains zero and post-pulse decay follows a known analytical trajectory', () => {
  const zero = compareSyntheticNeuronModels({ timeConstantSteps: 5, threshold: 0.9, drives: [0, 0, 0] });
  assert.deepEqual(zero.postResetStates, [0, 0, 0]);
  const impulse = compareSyntheticNeuronModels({ timeConstantSteps: 2, threshold: 0.99, drives: [1, 0, 0, 0] });
  const amplitude = 1 - Math.exp(-0.5);
  impulse.postResetStates.forEach((state, index) => close(state, amplitude * Math.exp(-index / 2)));
});

test('bounded deterministic grid preserves state and reset invariants across all fixtures', () => {
  for (const timeConstantSteps of [0.25, 1, 2, 8, 128]) {
    for (const threshold of [0.05, 0.5, 0.99]) {
      const drives = Array.from({length: MATERIALS_NEUROSCIENCE_LIMITS.maxSteps}, (_, i) => (i * 17 % 101) / 100);
      const input = { timeConstantSteps, threshold, drives };
      const first = compareSyntheticNeuronModels(input);
      assert.deepEqual(first, compareSyntheticNeuronModels(input));
      assert.equal(first.steps, drives.length);
      assert.ok(first.spikeIndices.every(i => first.preResetStates[i] >= threshold && first.postResetStates[i] === 0));
      assert.ok(first.postResetStates.every(v => Number.isFinite(v) && v >= 0 && v < threshold));
      assert.ok(first.preResetStates.every(v => Number.isFinite(v) && v >= 0 && v <= 1));
      assert.equal(first.statelessActivationIndices.length, drives.filter(v => v >= threshold).length);
      assert.equal(first.stateTraceValues, 2 * drives.length);
      assert.ok(first.spikeIndices.length <= drives.length);
    }
  }
});

test('fingerprint is order independent and changes on parameters, drives and algorithm input', () => {
  const result = compareSyntheticNeuronModels(BASE);
  assert.equal(result.inputSha256, compareSyntheticNeuronModels({ drives: BASE.drives, threshold: 0.6, timeConstantSteps: 2 }).inputSha256);
  assert.notEqual(result.inputSha256, compareSyntheticNeuronModels({ ...BASE, threshold: 0.61 }).inputSha256);
  assert.notEqual(result.inputSha256, compareSyntheticNeuronModels({ ...BASE, drives: [0, 1] }).inputSha256);
});

test('malformed, oversized and authority-bearing JSON records fail closed', () => {
  const invalid = [
    null, [], { ...BASE, grant: 'owner' }, { ...BASE, patientData: 'not allowed' },
    { ...BASE, drives: [] }, { ...BASE, drives: [1, NaN] }, { ...BASE, drives: [-0.1] },
    { ...BASE, drives: [1.1] }, { ...BASE, drives: ['1'] }, { ...BASE, drives: [Infinity] },
    { ...BASE, drives: Array(MATERIALS_NEUROSCIENCE_LIMITS.maxSteps + 1).fill(0) },
    { ...BASE, drives: Array(2) }, { ...BASE, drives: new Float64Array([0]) },
    { ...BASE, threshold: 0 }, { ...BASE, threshold: 1.1 }, { ...BASE, threshold: NaN },
    { ...BASE, timeConstantSteps: 0.24 }, { ...BASE, timeConstantSteps: 129 },
    { ...BASE, timeConstantSteps: Infinity }, { ...BASE, timeConstantSteps: '2' },
    Object.create(BASE), { ...BASE, [Symbol('authority')]: true },
  ];
  for (const input of invalid) assert.throws(() => compareSyntheticNeuronModels(input));
});

test('untrusted accessor records and array elements are refused without execution', () => {
  let invoked = 0;
  const drives = [0, 1];
  Object.defineProperty(drives, '0', { get() { invoked++; return 0; } });
  assert.throws(() => compareSyntheticNeuronModels({ ...BASE, drives }));
  const input = { ...BASE };
  Object.defineProperty(input, 'threshold', { get() { invoked++; return 0.6; } });
  assert.throws(() => compareSyntheticNeuronModels(input));
  const extra = [0];
  extra.action = 'execute';
  assert.throws(() => compareSyntheticNeuronModels({ ...BASE, drives: extra }));
  assert.equal(invoked, 0);
});
