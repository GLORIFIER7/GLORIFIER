import io
import sqlite3
import tempfile
import unittest
from pathlib import Path

from native_interchange import encode_row, read_rows, source_rows

SCHEMA = """PRAGMA user_version=1;
CREATE TABLE memory_v1 (
 scope TEXT COLLATE NOCASE NOT NULL, memory_key TEXT COLLATE NOCASE NOT NULL,
 value TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY (scope COLLATE BINARY, memory_key COLLATE BINARY)) WITHOUT ROWID;"""
SAMPLE = ("A", "key é." * 30, "木" * 21845 + "x", "original source", "legacy-created", "legacy-updated")


class InterchangeTests(unittest.TestCase):
    def test_lossless_above_v1_keeps_original_bytes_and_order(self):
        rows = [("A", "K", "1", "s", "c", "u"), SAMPLE]
        self.assertEqual(list(read_rows(io.BytesIO(b"".join(map(encode_row, rows))), "A")), rows)

    def test_wire_rejects_noncanonical_and_cross_scope_and_duplicates(self):
        encoded = encode_row(SAMPLE)
        for malformed in (encoded + encoded, encoded.rstrip(b"\n"),
                          encoded.replace(b'"A"', b'"a"', 1),
                          encoded.replace(b'"A"', b'"\\u0041"', 1)):
            with self.subTest(size=len(malformed)), self.assertRaises(ValueError):
                list(read_rows(io.BytesIO(malformed), "A"))

    def test_rejects_invalid_utf8_nul_and_over_budget(self):
        for value in ("x" * 65537, "a\0b", chr(0xD800), ""):
            with self.assertRaises(ValueError):
                encode_row((*SAMPLE[:2], value, *SAMPLE[3:]))
        for data in (b"x" * (400 * 1024 + 2), b'["\xff"]\n'):
            with self.assertRaises(ValueError):
                list(read_rows(io.BytesIO(data), "A"))

    def test_deeply_nested_line_is_rejected_as_invalid_input(self):
        with self.assertRaisesRegex(ValueError, "invalid native interchange JSON"):
            list(read_rows(io.BytesIO(b"[" * 200_000 + b"\n"), "A"))

    def test_wrong_row_length_reports_the_length_guard(self):
        for row in (SAMPLE[:5], (*SAMPLE, "extra"), ()):
            with self.subTest(length=len(row)), self.assertRaisesRegex(ValueError, "invalid native row length"):
                encode_row(row)

    def test_actual_sqlite_scope_and_byte_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "memory.sqlite"
            with sqlite3.connect(db) as conn:
                conn.executescript(SCHEMA)
                conn.executemany("INSERT INTO memory_v1 VALUES (?, ?, ?, ?, ?, ?)", [
                    SAMPLE, ("a", *SAMPLE[1:]), ("A", "K", "different", "s", "c", "u"),
                ])
            expected = [("A", "K", "different", "s", "c", "u"), SAMPLE]
            self.assertEqual(list(read_rows(io.BytesIO(b"".join(source_rows(db, "A"))), "A")), expected)
            with sqlite3.connect(db) as conn:
                conn.execute("UPDATE memory_v1 SET value = X'ff' WHERE scope COLLATE BINARY = 'A'")
            with self.assertRaises(ValueError):
                list(source_rows(db, "A"))
