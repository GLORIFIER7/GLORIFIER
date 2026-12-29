"""Regression for private temporary HOME in the offline differential harness."""
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import types
import unittest
from unittest.mock import patch

# The subprocess boundary needs no actual simulator; optional native engines
# are not installed/imported by this regression.
def load_harness():
    qiskit = types.ModuleType("qiskit")
    qiskit.QuantumCircuit = object
    aer = types.ModuleType("qiskit_aer")
    aer.AerSimulator = object
    stubs = {"cirq": types.ModuleType("cirq"), "numpy": types.ModuleType("numpy"),
             "qiskit": qiskit, "qiskit_aer": aer}
    with patch.dict(sys.modules, stubs):
        return runpy.run_path(str(Path(__file__).with_name("differential_local.py")))["glorifier_results"]


class PrivateHomeTest(unittest.TestCase):
    def exercise(self, fail_call=None, malformed=False):
        invoke = load_harness()
        homes = []
        invocations = []

        def fake_run(command, **kwargs):
            invocations.append(command)
            env = kwargs["env"]
            self.assertEqual(set(env), {"PATH", "HOME"})
            self.assertEqual(env["PATH"], os.environ.get("PATH", ""))
            home = Path(env["HOME"])
            homes.append(home)
            self.assertTrue(home.is_dir())
            self.assertNotEqual(home, Path("/tmp"))
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(home.stat().st_mode) & 0o077, 0)
            # On success the second call must use the same isolated HOME.
            if len(homes) == 1:
                (home / "fixture-config").write_text("private", encoding="utf-8")
            else:
                self.assertEqual(home, homes[0])
                self.assertTrue((home / "fixture-config").is_file())
            if len(homes) == fail_call:
                raise subprocess.CalledProcessError(1, command)
            stdout = ("not json" if malformed else "[]") if len(homes) == 1 else "v24.24.0\n"
            return subprocess.CompletedProcess(command, 0, stdout=stdout)

        with patch.object(subprocess, "run", side_effect=fake_run):
            if fail_call:
                with self.assertRaises(subprocess.CalledProcessError):
                    invoke([])
            elif malformed:
                with self.assertRaises(ValueError):
                    invoke([])
            else:
                self.assertEqual(invoke([]), ([], "v24.24.0"))
        self.assertEqual(len(homes), fail_call or (1 if malformed else 2))
        self.assertTrue(all(not home.exists() for home in homes))
        self.assertEqual(invocations[0][:3], ["node", "--input-type=module", "-e"])
        if len(invocations) == 2:
            self.assertEqual(invocations[1], ["node", "--version"])

    def test_private_home_and_cleanup_on_success(self):
        self.exercise()

    def test_cleanup_after_first_process_failure(self):
        self.exercise(fail_call=1)

    def test_cleanup_after_version_process_failure(self):
        self.exercise(fail_call=2)

    def test_cleanup_after_json_failure(self):
        self.exercise(malformed=True)


if __name__ == "__main__":
    unittest.main()
