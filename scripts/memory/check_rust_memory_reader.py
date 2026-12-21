"""Offline integration check: actual Python native-memory exporter -> Rust reader.

Run explicitly after building the Rust binary. Uses only disposable synthetic
data and the checked-in C schema; it does not touch a configured database.
"""
from contextlib import closing
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile

from export_native_memory import export_scope
from memory_contract import validate_jsonl

ROOT = Path(__file__).resolve().parents[2]
STAMP = "2026-12-16T14:00:00.000Z"


def check(reader: Path) -> None:
    source = (ROOT / "native/memory/memory.c").read_text(encoding="utf-8")
    schema = re.search(
        r'"CREATE TABLE IF NOT EXISTS memory_v1 \(".*?"PRIMARY KEY\(scope,memory_key\)\) WITHOUT ROWID"',
        source,
        re.S,
    )
    if schema is None:
        raise RuntimeError("native C schema not found")
    sql = "".join(re.findall(r'"([^"]*)"', schema[0]))

    with tempfile.TemporaryDirectory() as directory:
        db = Path(directory) / "synthetic.sqlite"
        records = Path(directory) / "records.jsonl"
        with closing(sqlite3.connect(db)) as connection, connection:
            connection.execute(sql)
            connection.execute("PRAGMA user_version=1")
            connection.executemany(
                "INSERT INTO memory_v1 VALUES (?,?,?,?,?,?)",
                [
                    ("scope-a", "Key", 'ສະບາຍດີ\n"😀"', "source-a", STAMP, STAMP),
                    ("scope-a", "key", "synthetic text", "source-b", STAMP, STAMP),
                    ("scope-b", "Key", "out-of-scope", "source-c", STAMP, STAMP),
                ],
            )
        before = db.read_bytes()
        raw = export_scope(db, "scope-a", "tenant", "subject", "fact")
        records.write_bytes(raw)
        if validate_jsonl(records) != 2:
            raise AssertionError("Python export did not contain two scoped records")

        def invoke(tenant: str) -> subprocess.CompletedProcess:
            return subprocess.run(
                [str(reader), str(records), tenant, "subject"],
                check=False, capture_output=True, timeout=10,
            )

        success = invoke("tenant")
        if (success.returncode != 0 or success.stderr
                or success.stdout != b"VALIDATED 2 scoped memory records (no import performed)\n"):
            raise AssertionError("Rust reader failed native-export parity")
        if records.read_bytes() != raw or db.read_bytes() != before:
            raise AssertionError("reader or exporter mutated source data")
        bad_scope = invoke("foreign")
        if bad_scope.returncode == 0 or bad_scope.stdout or b"outside" not in bad_scope.stderr:
            raise AssertionError("Rust reader failed scope isolation")
        records.write_bytes(raw + b"not-json\n")
        corrupt = invoke("tenant")
        if corrupt.returncode == 0 or corrupt.stdout:
            raise AssertionError("Rust reader accepted corrupt input or emitted partial success")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: check_rust_memory_reader.py <built Rust reader>")
    check(Path(sys.argv[1]).resolve(strict=True))
    print("PASS: Python native export -> Rust reader; scope, corruption and no-write checks")
