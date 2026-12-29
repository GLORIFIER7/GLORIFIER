import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { simulateQuantumCircuit } from './knowledge-compute.mjs';

export const QUANTUM_READOUT_NOISE_VERSION = '1.0.0';

// JSON-only inputs: no accessors, extra execution options or unchecked provider data.
function exactRecord(value, keys) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === keys.length &&
    keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], 'value'));
}

/**
 * Analytic distribution of terminal independent symmetric measurement bit flips.
 * Reuses the existing ideal simulator and its circuit/resource validation. This is
 * NOT a model of gate errors, decoherence, correlated errors or physical hardware.
 * No network, credentials, arbitrary code, durable storage or mission authority.
 */
export function modelQuantumReadoutNoise(input) {
  if (!exactRecord(input, ['circuit', 'flipProbability'])) throw new Error('invalid readout noise input');
  const { circuit, flipProbability } = input;
  if (typeof flipProbability !== 'number' || !Number.isFinite(flipProbability) ||
      flipProbability < 0 || flipProbability > 1) throw new Error('invalid flip probability');
  const ideal = simulateQuantumCircuit(circuit);
  const probabilities = Float64Array.from(ideal.probabilities);
  let pairUpdates = 0;

  // Apply the stochastic channel to each qubit. Each pair is processed once
  // before advancing to the next qubit; no 2^n x 2^n matrix is allocated.
  for (let bit = 1; bit < probabilities.length; bit *= 2) {
    for (let block = 0; block < probabilities.length; block += 2 * bit) {
      for (let offset = 0; offset < bit; offset++) {
        const a = block + offset;
        const b = a + bit;
        const pa = probabilities[a], pb = probabilities[b];
        probabilities[a] = (1 - flipProbability) * pa + flipProbability * pb;
        probabilities[b] = flipProbability * pa + (1 - flipProbability) * pb;
        pairUpdates++;
      }
    }
  }
  const noisy = Array.from(probabilities);
  const probabilityTotal = noisy.reduce((sum, p) => sum + p, 0);
  if (noisy.some(p => !Number.isFinite(p) || p < 0) ||
      !Number.isFinite(probabilityTotal) || Math.abs(probabilityTotal - 1) > 1e-10) {
    throw new Error('readout normalization failure');
  }

  return {
    version: QUANTUM_READOUT_NOISE_VERSION,
    model: 'independent-symmetric-terminal-bit-flip-v1',
    backend: ideal.backend,
    circuitSha256: ideal.inputSha256,
    experimentSha256: createHash('sha256').update(JSON.stringify([
      QUANTUM_READOUT_NOISE_VERSION, 'independent-symmetric-terminal-bit-flip-v1',
      ideal.inputSha256, flipProbability,
    ])).digest('hex'),
    qubits: ideal.qubits,
    gateCount: ideal.gateCount,
    flipProbability,
    idealProbabilities: ideal.probabilities,
    probabilities: noisy,
    probabilityTotal,
    totalVariationDistance: 0.5 * noisy.reduce((sum, p, i) => sum + Math.abs(p - ideal.probabilities[i]), 0),
    // Concrete typed-array sizes, not total process memory or performance claims.
    resourceEstimate: {
      basisStates: noisy.length,
      stateVectorBytes: ideal.stateVectorBytes,
      readoutTypedArrayBytes: probabilities.byteLength,
      readoutPairUpdates: pairUpdates,
    },
    hardwareExecuted: false,
    quantumAdvantageClaimed: false,
    providerCalls: 0,
    externalSpendUsd: 0,
    evidence: 'NOT VERIFIED',
    executionAuthorized: false,
    persistenceAuthorized: false,
  };
}
