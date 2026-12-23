import sqlite3
import tempfile
import unittest
from pathlib import Path

from native_revision_transaction import initialize, replace, RevisionConflict, fingerprint

SCHEMA = """PRAGMA user_version=1;
CREATE TABLE memory_v1 (
 scope TEXT COLLATE NOCASE NOT NULL, memory_key TEXT COLLATE NOCASE NOT NULL,
 value TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY (scope COLLATE BINARY, memory_key COLLATE BINARY)) WITHOUT ROWID;"""
FIRST = ("A", "K", "木" * 3000, "legacy", "original-creation", "original-update")
STAMP = "2026-12-17T00:00:00.000Z"


class NativeRevisionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "memory.db"
        with sqlite3.connect(self.db) as conn:
            conn.executescript(SCHEMA)
            conn.executemany("INSERT INTO memory_v1 VALUES (?, ?, ?, ?, ?, ?)",
                             [FIRST, ("a", *FIRST[1:])])
        initialize(self.db)

    def _replace(self, version, digest, text="new"):
        return replace(self.db, "A", "K", version, digest, text, "fixture", STAMP)

    def _state(self):
        with sqlite3.connect(self.db) as conn:
            return (conn.execute("SELECT * FROM memory_v1 ORDER BY scope COLLATE BINARY").fetchall(),
                    conn.execute("SELECT revision, prior_record FROM native_memory_revisions "
                                 "ORDER BY revision").fetchall())

    def test_seeds_observed_baseline_and_preserves_following_revisions(self):
        one = self._replace(0, fingerprint(FIRST))
        two = self._replace(1, one, "later")
        self.assertNotEqual(one, two)
        active, history = self._state()
        self.assertEqual(active[0][2:4], ("later", "fixture"))
        self.assertEqual(active[1], ("a", *FIRST[1:]))
        self.assertEqual([r[0] for r in history], [1, 2])
        self.assertIn(FIRST[2].encode(), history[0][1])
        self.assertIn(b'"new"', history[1][1])

    def test_stale_and_out_of_band_changes_fail_closed(self):
        one = self._replace(0, fingerprint(FIRST))
        for version, digest in ((0, fingerprint(FIRST)), (1, "0" * 64)):
            before = self._state()
            with self.assertRaises(RevisionConflict):
                self._replace(version, digest)
            self.assertEqual(self._state(), before)
        with sqlite3.connect(self.db) as conn:
            conn.execute("UPDATE memory_v1 SET source='outside' WHERE scope COLLATE BINARY='A'")
        with self.assertRaises(RevisionConflict):
            self._replace(1, one)

    def test_denied_active_update_does_not_write_history(self):
        # A trigger is outside the supported governed schema. It cannot cause
        # a history entry to commit without the active row or vice versa.
        with sqlite3.connect(self.db) as conn:
            conn.execute("""CREATE TRIGGER reject_write BEFORE UPDATE ON memory_v1
                BEGIN SELECT RAISE(ABORT, 'fixture reject'); END""")
        before = self._state()
        with self.assertRaises(ValueError):
            self._replace(0, fingerprint(FIRST))
        self.assertEqual(self._state(), before)

    def test_concurrent_compare_and_swap_has_one_winner(self):
        from concurrent.futures import ThreadPoolExecutor
        def attempt(value):
            try:
                self._replace(0, fingerprint(FIRST), value)
                return True
            except RevisionConflict:
                return False
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sorted(pool.map(attempt, ["first", "second"])), [False, True])
        self.assertEqual(len(self._state()[1]), 1)

    def test_failed_readback_rolls_back_both_actual_writes(self):
        from unittest.mock import patch
        from native_revision_transaction import current_row
        before = self._state()
        def fail_after_write(connection, scope, key):
            observed = current_row(connection, scope, key)
            if observed[2] == "new":
                raise RevisionConflict("simulated failed readback after actual write")
            return observed
        with patch("native_revision_transaction.current_row", side_effect=fail_after_write):
            with self.assertRaisesRegex(RevisionConflict, "after actual write"):
                self._replace(0, fingerprint(FIRST))
        self.assertEqual(self._state(), before)

    def test_exact_noop_adds_no_history(self):
        before = self._state()
        result = replace(self.db, "A", "K", 0, fingerprint(FIRST),
                         FIRST[2], FIRST[3], FIRST[5])
        self.assertEqual(result, fingerprint(FIRST))
        self.assertEqual(before, self._state())
