// Reference fixture for the Digital Me scientific evidence layer. This is a local,
// scalar numerical calculation, not a core execution service or a device controller.
// No external inputs beyond a bounded data record, external calls, or memory writes.
import { createHash } from 'node:crypto';
import { types } from 'node:util';

export const THERMAL_REFERENCE_LIMITS = Object.freeze({
  minTemperatureKelvin: 200,
  maxTemperatureKelvin: 400,
  maxRatePerSecond: 1,
  maxDurationSeconds: 86400,
  maxSteps: 8192,
  maxDimensionlessStep: 0.5,
  minAbsoluteToleranceKelvin: 1e-9,
  maxAbsoluteToleranceKelvin: 1,
});

const INPUT_KEYS = [
  'initialKelvin', 'ambientKelvin', 'relaxationPerSecond',
  'durationSeconds', 'steps', 'absoluteToleranceKelvin',
];

function normalizeInput(input) {
  if (!input || typeof input !== 'object' || types.isProxy(input) || Object.getPrototypeOf(input) !== Object.prototype) {
    throw new Error('invalid thermal input');
  }
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Reflect.ownKeys(descriptors).length !== INPUT_KEYS.length ||
      !INPUT_KEYS.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], 'value'))) {
    throw new Error('invalid thermal input');
  }
  const canonical = Object.fromEntries(INPUT_KEYS.map(key => [key, descriptors[key].value]));
  const limits = THERMAL_REFERENCE_LIMITS;
  for (const key of ['initialKelvin', 'ambientKelvin']) {
    if (!Number.isFinite(canonical[key]) || canonical[key] < limits.minTemperatureKelvin ||
        canonical[key] > limits.maxTemperatureKelvin) throw new Error('temperature out of educational range');
  }
  if (!Number.isFinite(canonical.relaxationPerSecond) || canonical.relaxationPerSecond < 0 ||
      canonical.relaxationPerSecond > limits.maxRatePerSecond) throw new Error('relaxation rate out of range');
  if (!Number.isFinite(canonical.durationSeconds) || canonical.durationSeconds < 0 ||
      canonical.durationSeconds > limits.maxDurationSeconds) throw new Error('duration out of range');
  if (!Number.isSafeInteger(canonical.steps) || canonical.steps < 1 || canonical.steps > limits.maxSteps) {
    throw new Error('step count out of range');
  }
  if (!Number.isFinite(canonical.absoluteToleranceKelvin) ||
      canonical.absoluteToleranceKelvin < limits.minAbsoluteToleranceKelvin ||
      canonical.absoluteToleranceKelvin > limits.maxAbsoluteToleranceKelvin) throw new Error('tolerance out of range');
  return canonical;
}

/**
 * Passive thermal relaxation in an ideal constant-temperature reservoir:
 * d(T - Ta)/dt = -k(T - Ta), T measured in kelvin, k in s^-1.
 * Explicit Euler evolves the signed temperature excess. Independently compare
 * against the closed form and a conservative first-order truncation bound.
 * This is an abstract educational model, not a material-specific forecast.
 */
export function evaluateThermalRelaxation(input) {
  const normalized = normalizeInput(input);
  const { initialKelvin, ambientKelvin, relaxationPerSecond, durationSeconds, steps, absoluteToleranceKelvin } = normalized;
  const dimensionlessStep = relaxationPerSecond * (durationSeconds / steps);
  if (dimensionlessStep > THERMAL_REFERENCE_LIMITS.maxDimensionlessStep) {
    throw new Error('unstable or overly coarse dimensionless step');
  }
  const initialExcessKelvin = initialKelvin - ambientKelvin;
  let numericalExcessKelvin = initialExcessKelvin;
  const multiplier = 1 - dimensionlessStep;
  let monotonicExcess = true;
  for (let step = 0; step < steps; step++) {
    const previous = numericalExcessKelvin;
    numericalExcessKelvin = previous * multiplier;
    if (Math.abs(numericalExcessKelvin) > Math.abs(previous) ||
        (numericalExcessKelvin !== 0 && Math.sign(numericalExcessKelvin) !== Math.sign(initialExcessKelvin))) {
      monotonicExcess = false;
    }
  }
  const numericalKelvin = ambientKelvin + numericalExcessKelvin;
  const analyticalKelvin = ambientKelvin + initialExcessKelvin * Math.exp(-relaxationPerSecond * durationSeconds);
  const absoluteErrorKelvin = Math.abs(numericalKelvin - analyticalKelvin);
  // On each step, 0 <= exp(-z) - (1-z) <= z^2/2, for z >= 0.
  // Both propagators are contractive for z <= 1/2. A telescoping sum bounds
  // the accumulated truncation error by n * |initial excess| * z^2 / 2.
  const truncationBoundKelvin = Math.abs(initialExcessKelvin) * steps * dimensionlessStep ** 2 / 2;
  // Explicit engineering allowance for floating-point arithmetic; not a
  // formally verified IEEE-754 bound or uncertainty in real-world matter.
  const roundoffAllowanceKelvin = 8 * Number.EPSILON * THERMAL_REFERENCE_LIMITS.maxTemperatureKelvin * (steps + 1);
  const comparisonBoundKelvin = truncationBoundKelvin + roundoffAllowanceKelvin;
  return {
    schema: 'glorifier.science.thermal-relaxation-reference.v1',
    method: 'passive-thermal-relaxation-explicit-euler-vs-closed-form',
    inputSha256: createHash('sha256').update(JSON.stringify(normalized)).digest('hex'),
    units: { temperature: 'K', relaxationRate: 's^-1', duration: 's', dimensionlessStep: '1' },
    input: normalized,
    dimensionlessStep,
    analyticalKelvin,
    numericalKelvin,
    absoluteErrorKelvin,
    truncationBoundKelvin,
    roundoffAllowanceKelvin,
    comparisonBoundKelvin,
    monotonicExcess,
    comparisonBoundSatisfied: absoluteErrorKelvin <= comparisonBoundKelvin,
    analyticalAgreementWithinTolerance: absoluteErrorKelvin <= absoluteToleranceKelvin,
    comparisonBoundWithinTolerance: comparisonBoundKelvin <= absoluteToleranceKelvin,
    stepsExecuted: steps,
    evidence: 'NOT VERIFIED',
    sourceAuthenticityVerified: false,
    independentReviewVerified: false,
    executionAuthorized: false,
    persistenceAuthorized: false,
    publicationAuthorized: false,
    providerCalls: 0,
    externalSpendUsd: 0,
  };
}
