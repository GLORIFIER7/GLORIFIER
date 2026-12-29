// Small scientific computations in Digital Me's established offline Node
// boundary; not a second runtime, a laboratory, or a medical system.
// Inputs are deserialized JSON data. No provider, credential, storage,
// external execution, arbitrary code, materials design or health data.
import { createHash } from 'node:crypto';
import { types } from 'node:util';

export const MATERIALS_NEUROSCIENCE_VERSION = '1.0.0';
export const MATERIALS_NEUROSCIENCE_LIMITS = Object.freeze({
  maxSteps: 256,
  minTimeConstantSteps: 0.25,
  maxTimeConstantSteps: 128,
  minThreshold: 0.000001,
  maxThreshold: 1,
});

function exactRecord(value, keys) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === keys.length &&
    keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], 'value'));
}

function fingerprint(kind, input) {
  return createHash('sha256').update(JSON.stringify([MATERIALS_NEUROSCIENCE_VERSION, kind, input])).digest('hex');
}

function evidenceBoundary() {
  return {
    evidence: 'NOT VERIFIED',
    independentlyVerified: false, liveVerified: false,
    medicalValidationClaimed: false, biologicalEquivalenceClaimed: false,
    executionAuthorized: false, persistenceAuthorized: false, publicationAuthorized: false,
    providerCalls: 0, externalSpendUsd: 0,
  };
}

// Fixed benign bulk material reference. The CODATA lattice value and molar
// volume concern ideal natural Si at 22.5 C in vacuum. NIST STAR tabulates a
// rounded bulk density, not the exact measurement of the same specimen.
// The handbook atomic weight is used as an approximate molar mass in g/mol;
// this comparison is educational, not precision metrology.
const SILICON_REFERENCE = {
  material: 'silicon',
  atomsPerCell: 8,
  atomicWeight: 28.0855,
  approximateMolarMassGramPerMol: 28.0855,
  avogadroPerMol: 6.02214076e23,
  latticeEdgeMetres: 5.431020511e-10,
  latticeTemperatureCelsius: 22.5,
  molarVolumeM3PerMol: 1.205883199e-5,
  roundedDensityGramPerCm3: 2.33,
  sourceRefs: [
    'https://tsapps.nist.gov/publication/get_pdf.cfm?pub_id=958143#page=50',
    'https://physics.nist.gov/PhysRefData/Handbook/Tables/silicontable1.htm',
    'https://physics.nist.gov/cgi-bin/Star/compos.pl?matno=014&mode=text',
    'https://www.nist.gov/pml/owm/si-units-amount-substance',
  ],
};
const MOLAR_VOLUME_TOLERANCE = 1e-12; // m^3/mol; intentionally looser than metrological uncertainty
const ROUNDED_DENSITY_TOLERANCE = 0.005; // g/cm^3, half of the displayed two-decimal educational reference

/** Compare an ideal cubic silicon cell calculation with published numeric reference values.
 * No general chemistry solver, synthesis, molecular optimization or external database.
 * Tolerances are fixed before calculation and are not experimental uncertainty claims.
 */
export function evaluateSiliconCrystalDensity(input = {}) {
  if (!exactRecord(input, [])) throw new Error('fixed silicon reference takes no parameters');
  const reference = { ...SILICON_REFERENCE, sourceRefs: [...SILICON_REFERENCE.sourceRefs] };
  const cellVolumeM3 = reference.latticeEdgeMetres ** 3;
  const cellMassKg = (reference.atomsPerCell * reference.approximateMolarMassGramPerMol / 1000) / reference.avogadroPerMol;
  const densityKgPerM3 = cellMassKg / cellVolumeM3;
  const densityGramPerCm3 = densityKgPerM3 / 1000;
  const molarVolumeM3PerMol = cellVolumeM3 * reference.avogadroPerMol / reference.atomsPerCell;
  const densityAbsoluteError = Math.abs(densityGramPerCm3 - reference.roundedDensityGramPerCm3);
  const molarVolumeAbsoluteError = Math.abs(molarVolumeM3PerMol - reference.molarVolumeM3PerMol);
  return {
    schema: 'glorifier.science.silicon-density.v1',
    inputSha256: fingerprint('silicon-density', reference),
    backend: 'local-cubic-cell-geometry',
    reference,
    computed: { cellVolumeM3, cellMassKg, densityKgPerM3, densityGramPerCm3, molarVolumeM3PerMol },
    comparison: {
      densityAbsoluteErrorGramPerCm3: densityAbsoluteError,
      roundedDensityToleranceGramPerCm3: ROUNDED_DENSITY_TOLERANCE,
      withinRoundedDensityTolerance: densityAbsoluteError <= ROUNDED_DENSITY_TOLERANCE,
      molarVolumeAbsoluteErrorM3PerMol: molarVolumeAbsoluteError,
      molarVolumeToleranceM3PerMol: MOLAR_VOLUME_TOLERANCE,
      withinMolarVolumeTolerance: molarVolumeAbsoluteError <= MOLAR_VOLUME_TOLERANCE,
    },
    sourceClassification: 'PUBLISHED_REFERENCE_COMPARISON',
    uncertaintyNote: 'Different reference conditions and rounded values; not a precision-density or laboratory measurement.',
    experimentalMeasurementPerformed: false,
    ...evidenceBoundary(),
  };
}

function finiteWithin(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

/** Compare a synthetic, dimensionless leaky integrate-and-fire threshold unit
 * with a stateless threshold unit. State starts at zero. Each step has unit
 * duration, constant drive in [0,1], and time constant in steps. The exact
 * update is v <- exp(-1/tau)*v + (1-exp(-1/tau))*drive. A threshold crossing
 * sampled at the end of a step emits one abstract spike, resets state to zero;
 * there is no within-step spike timing, refractory model, adaptation, medical
 * data, or assertion that this is a biological brain or trained AI model.
 */
export function compareSyntheticNeuronModels(input) {
  if (!exactRecord(input, ['timeConstantSteps', 'threshold', 'drives'])) throw new Error('invalid synthetic neuron input');
  const { timeConstantSteps, threshold, drives } = input;
  const limits = MATERIALS_NEUROSCIENCE_LIMITS;
  if (!finiteWithin(timeConstantSteps, limits.minTimeConstantSteps, limits.maxTimeConstantSteps) ||
      !finiteWithin(threshold, limits.minThreshold, limits.maxThreshold)) throw new Error('synthetic neuron parameter limit');
  if (types.isProxy(drives) || !Array.isArray(drives) || Object.getPrototypeOf(drives) !== Array.prototype ||
      drives.length < 1 || drives.length > limits.maxSteps ||
      Reflect.ownKeys(drives).length !== drives.length + 1) throw new Error('synthetic drive length or shape limit');

  const validated = [];
  for (let index = 0; index < drives.length; index++) {
    const item = Object.getOwnPropertyDescriptor(drives, index);
    if (!item || !Object.hasOwn(item, 'value') || !finiteWithin(item.value, 0, 1)) throw new Error('invalid normalized synthetic drive');
    validated.push(item.value);
  }

  const responseWeight = -Math.expm1(-1 / timeConstantSteps);
  const preResetStates = [], postResetStates = [], spikeIndices = [], statelessActivationIndices = [];
  let state = 0;
  for (let index = 0; index < validated.length; index++) {
    const drive = validated[index];
    // Equivalent to the closed-form solution over a constant-drive interval.
    state += responseWeight * (drive - state);
    if (!finiteWithin(state, 0, 1)) throw new Error('synthetic state invariant failure');
    preResetStates.push(state);
    if (state >= threshold) { spikeIndices.push(index); state = 0; }
    if (drive >= threshold) statelessActivationIndices.push(index);
    postResetStates.push(state);
  }
  return {
    schema: 'glorifier.science.synthetic-neuron-comparison.v1',
    inputSha256: fingerprint('synthetic-neuron-comparison', { timeConstantSteps, threshold, drives: validated }),
    backend: 'local-dimensionless-discrete-step-threshold',
    sourceClassification: 'SYNTHETIC_DIMENSIONLESS_ONLY',
    steps: validated.length, maxSteps: limits.maxSteps,
    stateTraceValues: 2 * validated.length,
    // The count bounds numeric trace values, not actual heap/CPU or device energy measurements.
    preResetStates, postResetStates, spikeIndices, statelessActivationIndices,
    experimentalMeasurementPerformed: false,
    ...evidenceBoundary(),
  };
}
