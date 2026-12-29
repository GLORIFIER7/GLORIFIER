# Bounded offline terminal readout-error model

Digital Me's JavaScript scientific orchestration surface extends the existing
classical state-vector simulator. No additional core simulator, dependency,
credential, provider or runtime authority is introduced. New native simulation
infrastructure remains Rust-first.

```js
import { modelQuantumReadoutNoise } from './digital-me/src/quantum-readout-noise.mjs';

const result = modelQuantumReadoutNoise({
  circuit: { qubits: 2, gates: [{ op: 'H', target: 0 }, { op: 'CX', control: 0, target: 1 }] },
  flipProbability: 0.1,
});
// approximately [0.41, 0.09, 0.09, 0.41]
```

This analytic model describes independent symmetric **terminal measurement
bit flips** with a supplied probability p in [0,1]. It is not a calibrated
hardware noise model, a simulation of gate errors or decoherence, or a
mid-circuit measurement. No sampled noisy shots or quantum hardware are
executed. The ideal circuit's validated qubit count and gate sequence remain
bounded by the existing ten-qubit and 128-gate limits.

The independent expected distribution of a measured basis index j is

```
P(j) = sum over original i [Pideal(i) p^d(i,j) (1-p)^(n-d(i,j))]
```

where d is Hamming distance and index bit zero is qubit zero. The
implementation uses pairwise stochastic updates for each bit, whereas the
test reference computes the direct Hamming-distance sum. Tests compare 30
circuit/error-probability combinations, a noiseless identity case, closed-form
Bell probabilities and the uniform distribution at p=0.5. All comparisons
require absolute error < 1e-10. These local synthetic/analytic checks do not
establish external simulator agreement for this new channel.

At 10 qubits the ideal simulator reports 16,384 state-vector typed-array bytes;
the readout model allocates 8,192 additional typed-array bytes and performs
5,120 pair updates (n * 2^(n-1)). The computational basis contains 1,024
states. These are bounded array sizes and operation counts, not total process
memory or measured speed. Results record version, model identifier, circuit
and experiment SHA-256 digests, ideal and predicted probability distributions,
normalization, and total variation distance. They report no hardware
execution, provider calls, spend or authority to execute/persist; evidence
remains `NOT VERIFIED`. Governed mission integration, independent review,
hardware calibration and any external live execution remain separate gates.

Run locally without additional dependencies:

```sh
node --test digital-me/test/quantum-readout-noise.test.mjs
```
