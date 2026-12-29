import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sampleQuantumCircuit, MAX_MEASUREMENT_SHOTS } from '../src/quantum-measurement.mjs';

const h = target => ({ op: 'H', target });
const cx = (control, target) => ({ op: 'CX', control, target });
const sample = (qubits, gates, shots = 1024, seed = 42) => sampleQuantumCircuit({ circuit: { qubits, gates }, shots, seed });

test('terminal measurements respect deterministic basis states and qubit endianness', () => {
  assert.deepEqual(sample(3, [], 8).counts, [8,0,0,0,0,0,0,0]);
  assert.deepEqual(sample(3, [{ op: 'X', target: 2 }], 8).counts, [0,0,0,0,8,0,0,0]);
  assert.deepEqual(sample(1, [h(0), h(0)], 8).counts, [8,0]);
});

test('Bell and GHZ terminal measurements restrict support to correlated outcomes', () => {
  const bell = sample(2, [h(0), cx(0,1)], MAX_MEASUREMENT_SHOTS);
  const ghz = sample(3, [h(0), cx(0,1), cx(1,2)], MAX_MEASUREMENT_SHOTS);
  for (const result of [bell, ghz]) {
    assert.equal(result.counts.reduce((sum,n) => sum+n, 0), MAX_MEASUREMENT_SHOTS);
    assert.ok(result.counts.slice(1, result.counts.length - 1).every(n => n === 0));
    assert.ok(Math.abs(result.counts[0]/result.shots-0.5) < 0.04);
  }
});

test('seed and shot count produce reproducible bounded results', () => {
  const result = sample(1,[h(0)],1024,123);
  assert.deepEqual(sample(1,[h(0)],1024,123), result);
  assert.notDeepEqual(sample(1,[h(0)],1024,124).counts,result.counts);
  assert.equal(result.hardwareExecuted,false);
  assert.equal(result.quantumAdvantageClaimed,false);
  assert.equal(result.providerCalls,0);
  assert.equal(result.externalSpendUsd,0);
  assert.equal(result.evidence,'NOT VERIFIED');
  assert.equal(result.algorithm,'sha256-counter-u48-cdf-v1');
});

test('interference probabilities agree with analytic result for H-T-H', () => {
  const result = sample(1,[h(0),{op:'T',target:0},h(0)],MAX_MEASUREMENT_SHOTS,7);
  const expected = (1+Math.SQRT1_2)/2;
  assert.ok(Math.abs(result.probabilities[0]-expected) < 1e-12);
  assert.ok(Math.abs(result.counts[0]/result.shots-expected) < 0.04);
});

test('invalid inputs, accessor values, unauthorized backends and resource overflow are refused', () => {
  const circuit = {qubits:1,gates:[]};
  const valid = {circuit,shots:1,seed:0};
  for (const invalid of [
    null, {...valid,shots:0}, {...valid,shots:MAX_MEASUREMENT_SHOTS+1}, {...valid,shots:1.2},
    {...valid,seed:-1}, {...valid,seed:0x100000000}, {...valid,seed:'1'}, {...valid,seed:NaN},
    {...valid,hardwareExecuted:true}, {...valid,backend:'qpu'},
    {...valid,circuit:{qubits:11,gates:[]}},
    {...valid,circuit:{qubits:1,gates:[{op:'measure',target:0}]}},
    {circuit,shots:1,get seed(){throw new Error('getter called');}},
  ]) assert.throws(() => sampleQuantumCircuit(invalid), /invalid|limit/);
});

test('maximum circuit and shots retain bounded histogram size and count', () => {
  const result = sample(10, [],MAX_MEASUREMENT_SHOTS,0xffffffff);
  assert.equal(result.counts.length,1024);
  assert.equal(result.counts[0],MAX_MEASUREMENT_SHOTS);
  assert.ok(result.counts.slice(1).every(n=>n===0));
});
