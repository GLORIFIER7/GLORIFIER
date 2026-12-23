"""Read-only comparison of disposable native SQLite recovery copies."""
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

EXE = Path(__file__).resolve().parents[1] / "glorifier-memory"
sys.path.insert(0, str(EXE.parents[2] / "scripts/memory"))
from compare_native_restore import compare_native_restore
from export_native_memory import NATIVE_COLUMNS


class RestoreTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name) / "source.db"
        self.replica = Path(temp.name) / "restore.db"
        for scope, key, value in [
            ("Scope", "Key", "界" * 3000), ("scope", "Key", "two"), ("scope", "key", "three"),
        ]:
            self.run_cli("put", scope, key, value, "fixture")
        self.run_cli("backup", str(self.replica))

    def run_cli(self, *args):
        subprocess.run([str(EXE), str(self.source), *args], check=True, capture_output=True)

    def test_native_backup_verifies_all_rows_without_truncation(self):
        originals = [file.read_bytes() for file in (self.source, self.replica)]
        self.assertEqual(compare_native_restore(self.source, self.replica), 3)
        self.assertEqual(originals, [file.read_bytes() for file in (self.source, self.replica)])

    def test_a_change_to_any_single_native_field_fails(self):
        for field in NATIVE_COLUMNS:
            with self.subTest(field=field):
                # A new copy each time, so no write-ahead log carries over.
                replica = self.replica.with_name(f"changed-{field}.db")
                replica.write_bytes(self.replica.read_bytes())
                self.assertEqual(compare_native_restore(self.source, replica), 3)
                with sqlite3.connect(replica) as connection:
                    changed = connection.execute(
                        f"UPDATE memory_v1 SET {field}={field} || '!' "
                        "WHERE scope COLLATE BINARY='Scope'")
                self.assertEqual(changed.rowcount, 1)
                with self.assertRaisesRegex(ValueError, "native row mismatch"):
                    compare_native_restore(self.source, replica)

    def test_omitted_case_distinct_row_fails(self):
        with sqlite3.connect(self.replica) as connection:
            connection.execute("DELETE FROM memory_v1 WHERE scope='scope' AND memory_key='key'")
        with self.assertRaisesRegex(ValueError, "native row mismatch"):
            compare_native_restore(self.source, self.replica)

    def test_storage_class_is_not_coerced(self):
        with sqlite3.connect(self.replica) as connection:
            connection.execute("UPDATE memory_v1 SET value=CAST(value AS BLOB) WHERE scope='Scope'")
        with self.assertRaisesRegex(ValueError, "non-TEXT"):
            compare_native_restore(self.source, self.replica)

    def test_cannot_compare_the_same_file_as_a_restore(self):
        alias = self.replica.with_name("alias")
        alias.hardlink_to(self.source)
        with self.assertRaisesRegex(ValueError, "distinct"):
            compare_native_restore(self.source, alias)

    def test_bounded_comparison_fails_closed(self):
        with self.assertRaisesRegex(ValueError, "byte budget"):
            compare_native_restore(self.source, self.replica, byte_budget=100)

    def test_cli_reports_no_paths_or_contents_on_failure(self):
        missing = self.replica.with_name("private-filename.db")
        result = subprocess.run(
            [sys.executable, str(EXE.parents[2] / "scripts/memory/compare_native_restore.py"),
             str(self.source), str(missing)], text=True, capture_output=True, check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr.strip(), "NATIVE_RESTORE_NOT_VERIFIED")
