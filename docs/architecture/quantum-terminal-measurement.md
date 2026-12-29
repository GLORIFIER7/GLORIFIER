# Bounded offline terminal quantum measurements

This source candidate extends the existing Digital Me classical state-vector
simulator through a JavaScript orchestration adapter, not a second simulation
engine. The adapter calls `simulateQuantumCircuit` and retains its circuit
validation and ten-qubit/128-gate limits. New native simulation core work remains
Rust-first; no new core, dependency, provider integration, or live authority is
introduced by this compatibility adapter.

```js
import { sampleQuantumCircuit } from './digital-me/src/quantum-measurement.mjs';

const bell = sampleQuantumCircuit({
  circuit: { qubits: 2, gates: [{ op: 'H', target: 0 }, { op: 'CX', control: 0, target: 1 }] },
  shots: 1024,
  seed: 42,
});
```

The histogram index represents the integer value of the basis state, with
qubit zero as the least-significant bit. Each of at most 4,096 terminal shots
samples the same ideal final distribution independently, using a
domain-separated SHA-256 counter and a 48-bit uniform value. The explicit
32-bit unsigned seed, algorithm identifier and circuit digest support replay.
The sampler is a classical deterministic statistical experiment, not a
cryptographic RNG, mid-circuit collapse, physical measurement or noise model.
It allocates at most 1,024 histogram bins and 1,024 cumulative values; binary
search per shot is logarithmic in the number of basis states.

Focused tests exercise deterministic basis states, Bell/GHZ support, analytic
interference probabilities, reproducibility and malformed or excessive inputs.
External simulator agreement (Qiskit Aer/Cirq), real QPU access, physical
performance advantage, autonomous mission registration and production runtime
activation remain unverified and are not implied by these tests. No provider
calls are made.

## Optional independent local differential validation

Run `python3 scripts/quantum/differential_local.py` with locally installed
Cirq Core and Qiskit Aer from their official public Python distributions.
The tested Python 3.12 package versions are recorded in
`scripts/quantum/differential-tested-versions.txt` for reproducibility.
These are **optional test-only** dependencies, not production dependencies or
a full signed dependency/rights audit. Cirq Core and Qiskit/Aer publish Apache
2.0 licensing in their package metadata. No remote backend or credentials are
used. On a disposable environment, review the versions before installing
binary wheels from the approved package source:

```sh
python3 -m venv /tmp/glorifier-quantum-check
/tmp/glorifier-quantum-check/bin/python -m pip install --only-binary=:all: \
  -r scripts/quantum/differential-tested-versions.txt
OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 \
  /tmp/glorifier-quantum-check/bin/python scripts/quantum/differential_local.py
```

The script checks 44 deterministic ideal circuits, including Bell and GHZ
states, phase/interference, reversed qubit direction, and a 10-qubit/128-gate
fixture. It uses both independent local classical simulation engines and
requires every probability to agree within 1e-10. It also checks local
terminal sampling, 4,096 shots per fixture, against the ideal distribution
with an absolute error bound of 0.06. It fails if either engine is missing
or a comparison exceeds the threshold. Basis probabilities are compared,
not amplitudes or physical device receipts. The timing fields measure the
same circuit sets but include different implementation overhead; they are
not proof of computational advantage. See the [Cirq simulation guide](https://quantumai.google/cirq/simulate/simulation)
and [AerSimulator documentation](https://qiskit.github.io/qiskit-aer/stubs/qiskit_aer.AerSimulator).
