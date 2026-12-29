"""Compare GLORIFIER's offline circuit probabilities with two local CPU engines.

Optional development-only check. Does not contact provider APIs, execute a QPU,
or establish quantum advantage. Install the documented local wheel dependencies
separately; a missing engine fails instead of reporting agreement.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import random
import subprocess
import sys
import tempfile
from time import perf_counter
from importlib.metadata import version

import cirq
import numpy as np
from qiskit import QuantumCircuit
from qiskit_aer import AerSimulator

ROOT = Path(__file__).resolve().parents[2]
TOLERANCE = 1e-10
SHOTS = 4096
SAMPLE_TOLERANCE = 0.06
SEED = 1229
SINGLE = ("H", "X", "Y", "Z", "S", "T")


def gate(op: str, target: int, control: int | None = None) -> dict:
    return {"op": op, "target": target} if control is None else {
        "op": op, "control": control, "target": target
    }


def circuits() -> list[dict]:
    fixtures = [
        {"qubits": 1, "gates": []},
        {"qubits": 3, "gates": [gate("X", 2)]},
        {"qubits": 2, "gates": [gate("H", 0), gate("CX", 1, 0)]},
        {"qubits": 3, "gates": [gate("H", 0), gate("CX", 1, 0), gate("CX", 2, 1)]},
        {"qubits": 1, "gates": [gate("H", 0), gate("T", 0), gate("H", 0)]},
        {"qubits": 1, "gates": [gate(op, 0) for op in ("H", "Y", "S", "Z", "H")]},
        {"qubits": 2, "gates": [gate("X", 1), gate("CX", 0, 1)]},
    ]
    rng = random.Random(SEED)

    def random_circuit(qubits: int, count: int) -> dict:
        gates = []
        for _ in range(count):
            op = rng.choice(SINGLE + (("CX",) if qubits > 1 else ()))
            if op == "CX":
                control, target = rng.sample(range(qubits), 2)
                gates.append(gate(op, target, control))
            else:
                gates.append(gate(op, rng.randrange(qubits)))
        return {"qubits": qubits, "gates": gates}

    fixtures.extend(random_circuit(1 + (index % 6), 1 + index * 3) for index in range(36))
    fixtures.append(random_circuit(10, 128))
    return fixtures


def glorifier_results(fixtures: list[dict]) -> tuple[list[dict], str]:
    # Fixed repository source and bounded synthetic input only, not arbitrary code.
    driver = """
import {readFileSync} from 'node:fs';
import {simulateQuantumCircuit} from './digital-me/src/knowledge-compute.mjs';
import {sampleQuantumCircuit} from './digital-me/src/quantum-measurement.mjs';
const fixtures=JSON.parse(readFileSync(0,'utf8'));
const results=fixtures.map(circuit => {
  const start=performance.now(), simulation=simulateQuantumCircuit(circuit);
  const elapsedMs=performance.now()-start;
  const measurement=sampleQuantumCircuit({circuit,shots:4096,seed:1229});
  return {simulation,counts:measurement.counts,elapsedMs};
});
console.log(JSON.stringify(results));
"""
    # Both subprocesses use a fresh private HOME; never trust shared scratch
    # files as user configuration. The context cleans up on every exit path.
    with tempfile.TemporaryDirectory(prefix="glorifier-quantum-home-") as home:
        env = {"PATH": os.environ.get("PATH", ""), "HOME": home}
        output = subprocess.run(
            ["node", "--input-type=module", "-e", driver], cwd=ROOT,
            input=json.dumps(fixtures), text=True, capture_output=True,
            timeout=30, check=True, env=env,
        )
        return json.loads(output.stdout), subprocess.run(
            ["node", "--version"], check=True, capture_output=True,
            text=True, timeout=5, env=env,
        ).stdout.strip()


def cirq_probabilities(fixture: dict, simulator: cirq.Simulator) -> np.ndarray:
    qubits = cirq.LineQubit.range(fixture["qubits"])
    mapping = {"H": cirq.H, "X": cirq.X, "Y": cirq.Y,
               "Z": cirq.Z, "S": cirq.S, "T": cirq.T}
    ops = []
    for item in fixture["gates"]:
        target = qubits[item["target"]]
        ops.append(cirq.CNOT(qubits[item["control"]], target) if item["op"] == "CX"
                   else mapping[item["op"]](target))
    circuit = cirq.Circuit(ops, strategy=cirq.InsertStrategy.NEW)
    # GLORIFIER indexes qubit zero as the least significant bit.
    result = simulator.simulate(circuit, qubit_order=list(reversed(qubits)))
    return np.abs(result.final_state_vector) ** 2


def aer_probabilities(fixture: dict, simulator: AerSimulator) -> np.ndarray:
    circuit = QuantumCircuit(fixture["qubits"])
    mapping = {"H": circuit.h, "X": circuit.x, "Y": circuit.y,
               "Z": circuit.z, "S": circuit.s, "T": circuit.t}
    for item in fixture["gates"]:
        if item["op"] == "CX":
            circuit.cx(item["control"], item["target"])
        else:
            mapping[item["op"]](item["target"])
    circuit.save_statevector()
    result = simulator.run(circuit, shots=1, seed_simulator=SEED).result()
    if not result.success:
        raise RuntimeError("local Aer simulation failed")
    return np.abs(np.asarray(result.get_statevector(circuit))) ** 2


def main() -> None:
    fixtures = circuits()
    results, node_version = glorifier_results(fixtures)
    cirq_engine = cirq.Simulator(dtype=np.complex128, seed=SEED)
    aer_engine = AerSimulator(method="statevector", device="CPU",
                              max_parallel_threads=1, max_memory_mb=64)
    max_errors = {"cirq": 0.0, "aer": 0.0, "sampling": 0.0}
    milliseconds = {"glorifier_statevector": 0.0, "cirq": 0.0, "aer": 0.0}
    if len(results) != len(fixtures):
        raise RuntimeError("local fixture count mismatch")
    for fixture, result in zip(fixtures, results, strict=True):
        simulation = result["simulation"]
        probabilities = np.array(simulation["probabilities"])
        counts = np.array(result["counts"])
        if (len(probabilities) != 2 ** fixture["qubits"] or counts.shape != probabilities.shape
                or not np.all(np.isfinite(probabilities)) or np.any(probabilities < 0)
                or abs(float(probabilities.sum()) - 1.0) > TOLERANCE
                or np.any(counts < 0) or counts.sum() != SHOTS
                or simulation["hardwareExecuted"] or simulation["providerCalls"]):
            raise RuntimeError("invalid local simulation result")
        milliseconds["glorifier_statevector"] += result["elapsedMs"]
        for name, compute in (("cirq", lambda: cirq_probabilities(fixture, cirq_engine)),
                              ("aer", lambda: aer_probabilities(fixture, aer_engine))):
            start = perf_counter()
            independent = compute()
            milliseconds[name] += (perf_counter() - start) * 1000
            if independent.shape != probabilities.shape or not np.all(np.isfinite(independent)):
                raise RuntimeError(f"invalid {name} probability vector")
            error = float(np.max(np.abs(independent - probabilities)))
            max_errors[name] = max(max_errors[name], error)
            if error > TOLERANCE:
                raise RuntimeError(f"{name} probability disagreement: {error}")
        error = float(np.max(np.abs(counts / SHOTS - probabilities)))
        max_errors["sampling"] = max(max_errors["sampling"], error)
        if error > SAMPLE_TOLERANCE:
            raise RuntimeError(f"local sampling disagreement: {error}")
    print(json.dumps({
        "schema": "glorifier.quantum-local-differential.v1",
        "fixture_count": len(fixtures), "shots_per_fixture": SHOTS, "seed": SEED,
        "versions": {"python": sys.version.split()[0], "node": node_version,
                     "cirq-core": version("cirq-core"), "qiskit-aer": version("qiskit-aer"),
                     "qiskit": version("qiskit"), "numpy": version("numpy")},
        "probability_tolerance": TOLERANCE, "sample_tolerance": SAMPLE_TOLERANCE,
        "max_absolute_errors": max_errors, "elapsed_ms": milliseconds,
        "timing_scope": "Equivalent circuit sets; includes backend-specific local construction/transpiler overhead for Cirq/Aer, not comparable speedup evidence.",
        "independent_local_simulators_agree": True, "hardware_executed": False,
        "provider_calls": 0, "quantum_advantage_claimed": False,
    }, indent=2))


if __name__ == "__main__":
    main()
