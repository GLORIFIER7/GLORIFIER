"""Read-only logical parity check for a native SQLite recovery copy.

Use stable operator-selected files; this does not authorize or perform a restore,
certify provenance, test runtime health, or replace SQLite integrity checks.
"""
from __future__ import annotations

import argparse
from itertools import zip_longest
from pathlib import Path
import sqlite3

from export_native_memory import MAX_SNAPSHOT_BYTES, NATIVE_COLUMNS, open_snapshot

# SQL checks lengths before materializing values in Python. These are verifier
# budgets, not constraints on which records a native backup may preserve.
MAX_FIELD_BYTES = 1024 * 1024
MAX_ROWS = 100_000


def _native_rows(connection: sqlite3.Connection, byte_budget: int):
    columns = ", ".join(
        f"CASE WHEN typeof({name}) = 'text' AND length(CAST({name} AS BLOB)) <= ? "
        f"THEN CAST({name} AS BLOB) END"
        for name in NATIVE_COLUMNS
    )
    rows = connection.execute(
        f"SELECT {columns} FROM main.memory_v1 "
        "ORDER BY scope COLLATE BINARY, memory_key COLLATE BINARY LIMIT ?",
        (*([MAX_FIELD_BYTES] * len(NATIVE_COLUMNS)), MAX_ROWS + 1),
    )
    total = 0
    for count, row in enumerate(rows, 1):
        if count > MAX_ROWS:
            raise ValueError("native comparison exceeds its row budget")
        if not all(isinstance(field, bytes) for field in row):
            raise ValueError("native comparison contains a non-TEXT or over-budget field")
        total += sum(len(field) for field in row)
        if total > byte_budget:
            raise ValueError("native comparison exceeds its byte budget")
        yield row


def compare_native_restore(source: Path, restored: Path, *,
                           byte_budget: int = MAX_SNAPSHOT_BYTES) -> int:
    """Compare all six native fields as stored UTF-8 bytes, without returning data."""
    if type(byte_budget) is not int or not 1 <= byte_budget <= MAX_SNAPSHOT_BYTES:
        raise ValueError("invalid byte budget")
    if source.samefile(restored):
        raise ValueError("source and restored database must be distinct files")
    count = 0
    with open_snapshot(source) as original, open_snapshot(restored) as replica:
        for left, right in zip_longest(_native_rows(original, byte_budget),
                                      _native_rows(replica, byte_budget)):
            if left != right:
                raise ValueError("native row mismatch")
            count += 1
    return count


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("restored", type=Path)
    args = parser.parse_args()
    try:
        count = compare_native_restore(args.source, args.restored)
    except (OSError, ValueError, sqlite3.Error):
        # File paths, row bytes and low-entropy identity digests are not output.
        raise SystemExit("NATIVE_RESTORE_NOT_VERIFIED")
    print(f"NATIVE_ROWS_MATCH count={count} scope=logical-readback-only")


if __name__ == "__main__":
    main()
