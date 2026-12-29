#!/usr/bin/env python3
"""Independent numerical checks for the fixed reference, using installed CPU libraries.

No downloads, inference, external data, QPU, writes, or entitlement claims. Missing
optional libraries produce an explicit BLOCKED result and non-zero exit code.
"""
import importlib.util
import json
from pathlib import Path
import subprocess
import shutil
import sys

REQUIRED = ("numpy", "scipy", "sympy")
missing = [name for name in REQUIRED if importlib.util.find_spec(name) is None]
if missing:
    print(json.dumps({"status": "BLOCKED", "missingOptionalLibraries": missing,
                      "hardwareExecuted": False, "providerCalls": 0}))
    sys.exit(2)
import numpy as np
import scipy
from scipy.integrate import solve_ivp
import sympy as sp

root = Path(__file__).resolve().parents[1]
recipe = root / "digital-me/src/universal-intelligence.mjs"
node = shutil.which("node")
if node is None:
    print(json.dumps({"status": "BLOCKED", "missingExecutable": "node"}))
    sys.exit(2)
run = subprocess.run([node, "--experimental-transform-types", str(recipe)], check=True,
                     capture_output=True, text=True, timeout=15, env={})
report = json.loads(run.stdout)
rows = {item["id"]: item["result"] for item in report["domains"]}
assert report["totalReferenceChecks"] == 9
assert report["referenceChecksPassed"] == 9
assert report["providerCalls"] == 0 and not report["liveVerified"]

# Independently derive readout via a tensor-product stochastic matrix; SymPy
# exact rationals provide a second arithmetic check on the fixed Bell result.
prob = np.array(rows["quantum"]["probabilities"])
bit_flip = np.array([[0.9, 0.1], [0.1, 0.9]])
expected = np.kron(bit_flip, bit_flip) @ np.array([0.5, 0, 0, 0.5])
quantum_error = float(np.max(np.abs(prob - expected)))
exact = sp.kronecker_product(sp.Matrix([[sp.Rational(9,10),sp.Rational(1,10)],
                                      [sp.Rational(1,10),sp.Rational(9,10)]]),
                             sp.Matrix([[sp.Rational(9,10),sp.Rational(1,10)],
                                      [sp.Rational(1,10),sp.Rational(9,10)]])) @ sp.Matrix([sp.Rational(1,2),0,0,sp.Rational(1,2)])
assert list(exact) == [sp.Rational(41,100),sp.Rational(9,100),sp.Rational(9,100),sp.Rational(41,100)]
assert quantum_error <= 1e-12

# Adaptive Runge-Kutta on the same scalar educational thermal reference.
sol = solve_ivp(lambda _t, y: -0.1 * (y - 300), (0, 10), [320.0], rtol=1e-10, atol=1e-10)
assert sol.success
thermal_error = abs(float(sol.y[0,-1]) - rows["physics"]["analyticalKelvin"])
assert thermal_error <= 1e-7
assert abs(float(sol.y[0,-1]) - rows["physics"]["numericalKelvin"]) <= 0.11

# Independent scalar recurrence for the normalized synthetic neuron.
state = 0.0
spikes = []
for index, drive in enumerate([1,1,1,0,1,1]):
    state = float(np.exp(-0.5) * state + (1 - np.exp(-0.5)) * drive)
    if state >= 0.6:
        spikes.append(index)
        state = 0.0
assert spikes == rows["neuroscience"]["spikeIndices"]
print(json.dumps({"status": "OFFLINE_TEST_PASSED", "referenceReportSha256": report["reportSha256"],
                  "libraries": {"numpy": np.__version__, "scipy": scipy.__version__, "sympy": sp.__version__},
                  "checksPassed": 3, "quantumReadoutMaxAbsoluteError": quantum_error,
                  "thermalAnalyticalErrorKelvin": thermal_error, "syntheticSpikeIndices": spikes,
                  "hardwareExecuted": False, "liveVerified": False, "independentlyReviewed": False,
                  "providerCalls": 0, "externalSpendUsd": 0}, indent=2))
