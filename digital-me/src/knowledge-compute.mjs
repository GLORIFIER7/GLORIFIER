import { createHash } from 'node:crypto';
import { types } from 'node:util';

export const KNOWLEDGE_COMPUTE_VERSION = '1.0.0';
export const LIMITS = Object.freeze({
  maxSourceBytes: 256 * 1024,
  maxNoteBytes: 2048,
  maxSourceUrlBytes: 1024,
  maxQubits: 10,
  maxGates: 128,
});

const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = reason => { throw new Error(reason); };
const typedArrayBuffer = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer').get;

// Knowledge provenance and batch accounting require stable, privately owned
// source bytes for the synchronous intake. Shared backing stores can change
// between validation, hashing and repeated candidate construction in another
// thread. Inspect the intrinsic backing store without calling caller getters.
export function checkedKnowledgeSourceByteLength(bytes) {
  if (types.isProxy(bytes) || !Buffer.isBuffer(bytes) || Object.getPrototypeOf(bytes) !== Buffer.prototype ||
      Object.hasOwn(bytes, 'byteLength') || types.isSharedArrayBuffer(typedArrayBuffer.call(bytes)) ||
      bytes.byteLength < 1 || bytes.byteLength > LIMITS.maxSourceBytes) fail('invalid source bytes');
  return bytes.byteLength;
}

// Public APIs accept deserialized JSON records (plus source bytes for intake).
// Reject extras and accessor properties instead of spreading untrusted fields.
function exactRecord(input, keys) {
  if (!input || typeof input !== 'object' || types.isProxy(input) || Object.getPrototypeOf(input) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  return Reflect.ownKeys(descriptors).length === keys.length &&
    keys.every(key => Object.hasOwn(descriptors, key) && Object.hasOwn(descriptors[key], 'value'));
}

function checkedSourceUrl(raw) {
  if (typeof raw !== 'string' || raw.length > LIMITS.maxSourceUrlBytes || Buffer.byteLength(raw) > LIMITS.maxSourceUrlBytes ||
      /[\u0000-\u0020\u007f]/u.test(raw)) fail('invalid source URL');
  let url;
  try { url = new URL(raw); } catch { fail('invalid source URL'); }
  const host = url.hostname;
  // Metadata only: this parser is NOT an SSRF-safe fetcher or proof of public access.
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.search || url.hash || raw.includes('?') || raw.includes('#') || raw !== url.href ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/u.test(host) ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid|onion)$/u.test(host)) fail('invalid source URL');
  return url.href;
}

/**
 * Produce a memory *candidate* from already acquired, permitted source bytes
 * and an operator-supplied original research note. No fetch, database access,
 * permission evaluation, semantic verification, license assertion or execution.
 * A trusted caller is responsible for safe acquisition and classification.
 */
export function prepareInternetKnowledgeCandidate(input) {
  if (!exactRecord(input, ['sourceId', 'sourceUrl', 'observedAt', 'sourceBytes', 'note'])) fail('invalid observation');
  const { sourceId, sourceUrl, observedAt, sourceBytes, note } = input;
  if (typeof sourceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(sourceId)) fail('invalid source ID');
  const url = checkedSourceUrl(sourceUrl);
  if (typeof observedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(observedAt) ||
      !Number.isFinite(Date.parse(observedAt)) || new Date(observedAt).toISOString() !== observedAt) fail('invalid observation time');
  const sourceByteLength = checkedKnowledgeSourceByteLength(sourceBytes);
  if (typeof note !== 'string' || note.length > LIMITS.maxNoteBytes || !note.trim() || Buffer.byteLength(note) > LIMITS.maxNoteBytes ||
      /[\u0000-\u0008\u000b-\u001f\u007f]|[\ud800-\udfff]/u.test(note)) fail('invalid research note');

  const sourceSha256 = sha256(sourceBytes);
  const noteSha256 = sha256(note);
  // Deduplicate identical source/note pairs without treating a timestamp change
  // as new information. Different note/source content yields a different key.
  const memoryKey = 'web:' + sha256(JSON.stringify([KNOWLEDGE_COMPUTE_VERSION, sourceId, url, sourceSha256, noteSha256]));
  const content = JSON.stringify({
    version: KNOWLEDGE_COMPUTE_VERSION, sourceId, sourceUrl: url, observedAt,
    sourceSha256, sourceByteLength, noteSha256, note,
    noteTrust: 'untrusted-data', evidence: 'NOT VERIFIED',
  });
  if (Buffer.byteLength(content) > 8192) fail('candidate exceeds memory contract');
  return {
    memoryCandidate: { memoryKey, category: 'fact', content, sourceRef: url },
    observedAt, evidence: 'NOT VERIFIED',
    sourceAuthenticityVerified: false, licenseVerified: false,
    persistenceAuthorized: false, publicationAuthorized: false, executionAuthorized: false,
  };
}

const ONE_QUBIT_GATES = new Set(['H', 'X', 'Y', 'Z', 'S', 'T']);
const INV_SQRT2 = Math.SQRT1_2;

function validateCircuit(input) {
  if (!exactRecord(input, ['qubits', 'gates'])) fail('invalid circuit');
  const { qubits, gates } = input;
  if (!Number.isInteger(qubits) || qubits < 1 || qubits > LIMITS.maxQubits) fail('qubit limit');
  if (types.isProxy(gates) || !Array.isArray(gates) || Object.getPrototypeOf(gates) !== Array.prototype || gates.length > LIMITS.maxGates || Reflect.ownKeys(gates).length !== gates.length + 1) fail('gate limit');
  const isQubit = index => Number.isInteger(index) && index >= 0 && index < qubits;
  const validated = [];
  for (let index = 0; index < gates.length; index++) {
    const item = Object.getOwnPropertyDescriptor(gates, index);
    if (!item || !Object.hasOwn(item, 'value')) fail('invalid gate');
    const gate = item.value;
    if (exactRecord(gate, ['op', 'target']) && ONE_QUBIT_GATES.has(gate.op) && isQubit(gate.target)) {
      validated.push({ op: gate.op, target: gate.target });
    } else if (exactRecord(gate, ['op', 'control', 'target']) && gate.op === 'CX' &&
        isQubit(gate.control) && isQubit(gate.target) && gate.control !== gate.target) {
      validated.push({ op: 'CX', control: gate.control, target: gate.target });
    } else fail('invalid gate');
  }
  return { qubits, gates: validated };
}

/**
 * Offline ideal state-vector simulation, starting at |0...0>.
 * Qubit zero is the least-significant bit. No measurement sampling, noise,
 * remote backends, arbitrary code, or hardware/quantum-advantage claims.
 */
export function simulateQuantumCircuit(input) {
  const circuit = validateCircuit(input);
  const size = 2 ** circuit.qubits;
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  real[0] = 1;
  for (const gate of circuit.gates) {
    const bit = 2 ** gate.target;
    if (gate.op === 'CX') {
      const control = 2 ** gate.control;
      for (let a = 0; a < size; a++) {
        if ((a & control) === 0 || (a & bit) !== 0) continue;
        const b = a | bit;
        [real[a], real[b]] = [real[b], real[a]];
        [imag[a], imag[b]] = [imag[b], imag[a]];
      }
      continue;
    }
    for (let a = 0; a < size; a++) {
      if ((a & bit) !== 0) continue;
      const b = a | bit;
      const ar = real[a], ai = imag[a], br = real[b], bi = imag[b];
      switch (gate.op) {
        case 'H':
          real[a] = (ar + br) * INV_SQRT2; imag[a] = (ai + bi) * INV_SQRT2;
          real[b] = (ar - br) * INV_SQRT2; imag[b] = (ai - bi) * INV_SQRT2;
          break;
        case 'X': real[a] = br; imag[a] = bi; real[b] = ar; imag[b] = ai; break;
        case 'Y': real[a] = bi; imag[a] = -br; real[b] = -ai; imag[b] = ar; break;
        case 'Z': real[b] = -br; imag[b] = -bi; break;
        case 'S': real[b] = -bi; imag[b] = br; break;
        case 'T': real[b] = (br - bi) * INV_SQRT2; imag[b] = (br + bi) * INV_SQRT2; break;
      }
    }
  }
  const probabilities = Array.from(real, (value, i) => value * value + imag[i] * imag[i]);
  const probabilityTotal = probabilities.reduce((sum, p) => sum + p, 0);
  if (!Number.isFinite(probabilityTotal) || Math.abs(probabilityTotal - 1) > 1e-10) fail('normalization failure');
  return {
    version: KNOWLEDGE_COMPUTE_VERSION,
    backend: 'local-classical-statevector', qubits: circuit.qubits, gateCount: circuit.gates.length,
    inputSha256: sha256(JSON.stringify(circuit)),
    probabilities, probabilityTotal,
    stateVectorBytes: real.byteLength + imag.byteLength,
    hardwareExecuted: false, quantumAdvantageClaimed: false,
    providerCalls: 0, externalSpendUsd: 0, evidence: 'NOT VERIFIED',
  };
}
