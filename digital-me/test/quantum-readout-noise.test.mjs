import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelQuantumReadoutNoise } from '../src/quantum-readout-noise.mjs';
import { simulateQuantumCircuit } from '../src/knowledge-compute.mjs';

const h = target => ({ op:'H', target });
const cx = (control,target) => ({ op:'CX', control,target });
const x = target => ({ op:'X', target });
const bell = { qubits:2, gates:[h(0),cx(0,1)] };
const ghz = { qubits:3, gates:[h(0),cx(0,1),cx(1,2)] };
const model = (circuit,p) => modelQuantumReadoutNoise({circuit,flipProbability:p});
const near = (actual, expected) => {
  assert.equal(actual.length,expected.length);
  actual.forEach((value,i) => assert.ok(Math.abs(value-expected[i]) < 1e-10,`index ${i}: ${value} != ${expected[i]}`));
};

// Independent closed-form probability over all original and measured states,
// deliberately not a second implementation of the pairwise channel.
function directDistribution(ideal, qubits, p) {
  return ideal.map((_, measured) => ideal.reduce((sum, probability, original) => {
    let distance = 0;
    for (let bit = 0; bit < qubits; bit++) {
      if (Math.floor(original/2**bit)%2 !== Math.floor(measured/2**bit)%2) distance++;
    }
    return sum + probability * (p**distance) * ((1-p)**(qubits-distance));
  },0));
}

test('basis state has analytic Bernoulli readout distribution and little-endian indexing', () => {
  near(model({qubits:2,gates:[]},0.25).probabilities,[0.5625,0.1875,0.1875,0.0625]);
  near(model({qubits:3,gates:[x(2)]},1).probabilities,[0,0,0,1,0,0,0,0]);
});

test('Bell correlated distribution under independent measurement error matches analytic solution', () => {
  const p = 0.1, same = ((1-p)**2+p**2)/2, different = p*(1-p);
  const result = model(bell,p);
  near(result.probabilities,[same,different,different,same]);
  assert.ok(Math.abs(result.totalVariationDistance - 2*different)<1e-10);
  assert.ok(Math.abs(result.probabilityTotal-1)<1e-10);
});

test('zero probability preserves ideal and half probability makes terminal readout uniform', () => {
  near(model(ghz,0).probabilities,simulateQuantumCircuit(ghz).probabilities);
  near(model(ghz,0.5).probabilities,new Array(8).fill(1/8));
});

test('independently computed Hamming-distance formula agrees on phase, reversed control and entangled circuits', () => {
  const fixtures = [
    {qubits:1,gates:[h(0),{op:'T',target:0},h(0)]},
    {qubits:2,gates:[h(1),cx(1,0),{op:'Y',target:0}]},
    bell,ghz,
    {qubits:5,gates:[x(4),h(2),cx(2,0),h(1),cx(4,3),{op:'S',target:1}]},
  ];
  for (const circuit of fixtures) {
    const ideal = simulateQuantumCircuit(circuit).probabilities;
    for (const p of [0,0.001,0.17,0.5,0.83,1]) {
      const result = model(circuit,p);
      near(result.probabilities,directDistribution(ideal,circuit.qubits,p));
      assert.ok(result.totalVariationDistance >= 0 && result.totalVariationDistance <= 1+1e-10);
    }
  }
});

test('noisy readout is deterministic and digest binds circuit and assumed measurement probability', () => {
  const first = model(bell,0.1);
  assert.deepEqual(model(bell,0.1),first);
  assert.notEqual(model(bell,0.2).experimentSha256,first.experimentSha256);
  assert.notEqual(model(ghz,0.1).experimentSha256,first.experimentSha256);
  assert.equal(first.hardwareExecuted,false);
  assert.equal(first.quantumAdvantageClaimed,false);
  assert.equal(first.providerCalls,0);
  assert.equal(first.externalSpendUsd,0);
  assert.equal(first.evidence,'NOT VERIFIED');
  assert.equal(first.executionAuthorized,false);
  assert.equal(first.persistenceAuthorized,false);
});

test('fails closed on malformed inputs, excessive circuits and unsupported noise effects', () => {
  const valid = {circuit:bell,flipProbability:0.2};
  for (const value of [null, {...valid,flipProbability:NaN}, {...valid,flipProbability:Infinity},
    {...valid,flipProbability:'0.2'}, {...valid,flipProbability:-0.01}, {...valid,flipProbability:1.01},
    {...valid,backend:'hardware'}, {...valid,gateNoise:true},
    {...valid,circuit:{qubits:11,gates:[]}}, {...valid,circuit:{qubits:1,gates:Array(129).fill(h(0))}},
    {...valid,circuit:{qubits:1,gates:[{op:'noise',target:0}]}},
    {circuit:bell,get flipProbability(){throw Error('getter was called');}},
  ]) assert.throws(()=>modelQuantumReadoutNoise(value),/invalid|limit/);
});

test('maximum circuit resource bounds do not require an exponentially squared matrix', () => {
  const result = model({qubits:10,gates:Array(128).fill(h(0))},0.5);
  near(result.probabilities,new Array(1024).fill(1/1024));
  assert.deepEqual(result.resourceEstimate,{
    basisStates:1024,stateVectorBytes:16384,readoutTypedArrayBytes:8192,readoutPairUpdates:5120,
  });
  assert.equal(result.gateCount,128);
});
