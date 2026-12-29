import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { simulateQuantumCircuit } from './knowledge-compute.mjs';

export const QUANTUM_MEASUREMENT_VERSION = '1.0.0';
export const MAX_MEASUREMENT_SHOTS = 4096;

function exactRecord(value, keys) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === keys.length &&
    keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], 'value'));
}

// Domain-separated deterministic draws for reproducible classical experiments,
// not cryptographic randomness or evidence from a quantum device.
function draw(seed, index) {
  return createHash('sha256')
    .update(JSON.stringify(['glorifier:terminal-measurement:v1', seed, index]))
    .digest().readUIntBE(0, 6) / 2 ** 48;
}

/**
 * Sample independent terminal computational-basis measurements of the existing
 * bounded classical simulator. No mid-circuit measurement, collapse feedback,
 * noise model, provider access, credential use, or physical QPU execution.
 */
export function sampleQuantumCircuit(input) {
  if (!exactRecord(input, ['circuit', 'shots', 'seed'])) throw new Error('invalid measurement input');
  const { circuit, shots, seed } = input;
  if (!Number.isInteger(shots) || shots < 1 || shots > MAX_MEASUREMENT_SHOTS) throw new Error('shot limit');
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('invalid seed');

  const simulation = simulateQuantumCircuit(circuit);
  let total = 0;
  const cumulative = simulation.probabilities.map(probability => (total += probability));
  const counts = new Array(cumulative.length).fill(0);
  for (let index = 0; index < shots; index++) {
    const threshold = draw(seed, index) * total;
    let low = 0, high = cumulative.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (threshold < cumulative[middle]) high = middle;
      else low = middle + 1;
    }
    counts[low]++;
  }

  return {
    version: QUANTUM_MEASUREMENT_VERSION,
    algorithm: 'sha256-counter-u48-cdf-v1',
    backend: simulation.backend,
    circuitSha256: simulation.inputSha256,
    qubits: simulation.qubits,
    shots,
    seed,
    // Index i is the integer value of the measured basis state; bit 0 is qubit 0.
    counts,
    probabilities: simulation.probabilities,
    probabilityTotal: simulation.probabilityTotal,
    hardwareExecuted: false,
    quantumAdvantageClaimed: false,
    providerCalls: 0,
    externalSpendUsd: 0,
    evidence: 'NOT VERIFIED',
  };
}
