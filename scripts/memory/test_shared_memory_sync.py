"""Cross-agent synchronization tests; synthetic data in temporary directories only."""

from __future__ import annotations

import json
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import shared_memory_sync as sync
from memory_contract import validate_jsonl

SCRIPT = Path(sync.__file__).resolve()
T1, T2, T3 = (f"2026-12-22T0{n}:00:00.000Z" for n in (1, 2, 3))
SCOPE = {"tenant": "glorifier", "subject": "shared"}


class SharedMemorySyncTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.dir = Path(temporary.name)
        self.journal = self.dir / "journal.jsonl"
        self.count = 0

    def file(self, *proposals):
        self.count += 1
        path = self.dir / f"outbox-{self.count}.jsonl"
        path.write_bytes(b"".join(sync.canonical(p) + b"\n" for p in proposals))
        return path

    def make(self, key, content, agent="claude", now=T1, category="fact", journal=None):
        if journal is None:
            journal = sync.Journal.load(self.journal) if self.journal.exists() else sync.Journal()
        return sync.propose(journal, agent=agent, key=key, category=category, content=content,
                            source="synthetic", now=now, **SCOPE)

    def merge(self, *proposals, **options):
        return sync.merge(self.journal, [self.file(*proposals)], create=not self.journal.exists(), **options)

    def cli(self, *args, text=""):
        return subprocess.run([sys.executable, str(SCRIPT), *map(str, args)], input=text,
                              capture_output=True, text=True, timeout=60, check=False)

    def test_agents_share_updates_with_history(self):
        self.merge(self.make("a", "one", "chatgpt"))
        result = self.merge(self.make("a", "two ສະບາຍດີ 😀", "codex", T2))
        self.assertEqual(result["applied"], 1)
        journal = sync.Journal.load(self.journal)
        self.assertEqual([(e["agent"], e["record"]["content"]) for e in journal.entries],
                         [("chatgpt", "one"), ("codex", "two ສະບາຍດີ 😀")])
        self.assertEqual(journal.records("glorifier", "shared")[0]["version"], 2)
        self.assertEqual(journal.records("glorifier", "other"), [])

    def test_replay_and_duplicate_content_are_no_ops(self):
        first = self.make("a", "one")
        self.merge(first)
        self.merge(self.make("a", "two", now=T2))
        before = self.journal.read_bytes()
        self.assertEqual(self.merge(first)["already_known"], 1)
        self.assertEqual(self.merge(self.make("b", "two"))["duplicate_content"], 1)
        self.assertEqual(self.journal.read_bytes(), before)

    def test_concurrent_edits_conflict_and_roll_back_whole_batch(self):
        self.merge(self.make("a", "one"))
        left = self.make("a", "left", "claude", T2)
        right = self.make("a", "right", "chatgpt", T2)
        self.merge(left)
        before = self.journal.read_bytes()
        with self.assertRaises(sync.ConflictError) as caught:
            self.merge(self.make("unrelated", "valid"), right)
        self.assertEqual(caught.exception.conflicts[0]["currentAgent"], "claude")
        self.assertEqual(self.journal.read_bytes(), before)

    def test_diverged_replica_cannot_overwrite_with_plausible_version(self):
        # right advances privately to v3 while the shared journal is at v2.
        self.merge(self.make("a", "one"))
        fork = sync.Journal.load(self.journal)
        self.merge(self.make("a", "left", now=T2))
        fork.append(self.make("a", "right", "codex", T2, journal=fork))
        third = self.make("a", "right again", "codex", T3, journal=fork)
        self.assertEqual(third["record"]["version"], 3)
        with self.assertRaises(sync.ConflictError):
            self.merge(third)

    def test_same_key_created_by_two_agents(self):
        self.merge(self.make("a", "one"))
        empty = sync.Journal()
        self.assertEqual(self.merge(self.make("a", "one", "codex", T2, journal=empty))["already_known"], 1)
        with self.assertRaises(sync.ConflictError):
            self.merge(self.make("a", "other", "codex", T2, journal=empty))

    def test_tampering_and_truncation_are_detected(self):
        self.merge(self.make("a", "one"), self.make("b", "two"))
        head = sync.Journal.load(self.journal).head
        original = self.journal.read_bytes()
        lines = original.splitlines(keepends=True)
        for damaged in (original.replace(b'"one"', b'"0ne"'), lines[1], original[:-5],
                        b"".join(reversed(lines)), original + lines[1]):
            self.journal.write_bytes(damaged)
            with self.assertRaises(sync.SyncError):
                sync.Journal.load(self.journal)
        self.journal.write_bytes(lines[0])  # a valid prefix needs a recorded head
        sync.Journal.load(self.journal)
        with self.assertRaisesRegex(sync.SyncError, "truncated"):
            sync.Journal.load(self.journal, head)
        self.journal.write_bytes(original)
        self.merge(self.make("c", "three"))
        sync.Journal.load(self.journal, head)  # an older head stays valid as it grows

    def test_unsafe_proposals_are_rejected_without_echo(self):
        good = self.make("a", "one")
        # Assembled at run time so repository secret scanners see no literal.
        fakes = ["ghp_" + "a" * 36, "-----BEGIN " + "OPENSSH PRIVATE KEY-----",
                 "postgres://user:" + "hunter22@db.example/x", "api_key" + "=" + "z" * 20]
        for fake in fakes:
            with self.assertRaises(sync.SyncError) as caught:
                self.make("a", f"note {fake}")
            self.assertNotIn(fake, str(caught.exception))
        self.make("ok", "Never store a password or API key in memory.")
        record = good["record"]
        for bad in ({**good, "agent": "stranger"}, {**good, "execute": "yes"},
                    {**good, "baseSha256": "0" * 64},
                    {**good, "record": {**record, "status": "VERIFIED"}},
                    {**good, "record": {**record, "version": 2}}):
            with self.assertRaises(sync.SyncError):
                self.merge(bad)
        path = self.dir / "duplicate.jsonl"
        path.write_bytes(sync.canonical(good)[:-1] + b',"agent":"founder"}\n')
        with self.assertRaisesRegex(sync.SyncError, "invalid JSON|duplicate"):
            sync.merge(self.journal, [path], create=True)
        self.assertFalse(self.journal.exists())

    def test_missing_journal_is_not_empty_memory(self):
        source = self.file(self.make("a", "one"))
        with self.assertRaisesRegex(sync.SyncError, "not found"):
            sync.merge(self.journal, [source])
        self.assertEqual(self.cli("brief", self.journal, "--tenant", "x", "--subject", "y").returncode, 2)

    def test_dry_run_writes_nothing(self):
        result = self.merge(self.make("a", "one"), dry_run=True)
        self.assertEqual((result["applied"], result["dryRun"]), (1, True))
        self.assertEqual([p.name for p in self.dir.iterdir()], ["outbox-1.jsonl"])

    def test_failed_write_keeps_previous_journal(self):
        self.merge(self.make("a", "one"))
        before = self.journal.read_bytes()
        with mock.patch.object(sync.os, "replace", side_effect=OSError("disk")):
            with self.assertRaises(OSError):
                self.merge(self.make("b", "two"))
        self.assertEqual(self.journal.read_bytes(), before)
        self.assertFalse(list(self.dir.glob(".journal*")))

    def test_killed_writer_leaves_usable_journal_and_lock(self):
        self.merge(self.make("a", "one"))
        before = self.journal.read_bytes()
        code = ("import os,signal,sys;from pathlib import Path;import shared_memory_sync as s;"
                "s.os.replace=lambda *a:os.kill(os.getpid(),signal.SIGKILL);"
                "s.merge(Path(sys.argv[1]),[Path(sys.argv[2])])")
        source = self.file(self.make("b", "two"))
        killed = subprocess.run([sys.executable, "-c", code, str(self.journal), str(source)],
                                cwd=SCRIPT.parent, timeout=60, check=False)
        self.assertEqual(killed.returncode, -signal.SIGKILL)
        self.assertEqual(self.journal.read_bytes(), before)
        self.assertEqual(sync.merge(self.journal, [source])["applied"], 1)

    def test_parallel_processes_lose_no_updates(self):
        self.merge(self.make("seed", "seed"))
        sources = [self.file(self.make(f"k{n}", f"value {n}")) for n in range(12)]
        running = [subprocess.Popen([sys.executable, str(SCRIPT), "merge", str(self.journal), str(s)],
                                    stdout=subprocess.DEVNULL) for s in sources]
        self.assertEqual([p.wait(timeout=60) for p in running], [0] * 12)
        self.assertEqual(len(sync.Journal.load(self.journal).current), 13)

    def test_equal_text_with_distinct_sources_preserves_both_records(self):
        first = self.make("a", "same")
        second = self.make("b", "same")
        second["record"]["sourceRef"] = "independent-source"
        result = self.merge(first, second)
        self.assertEqual(result["applied"], 2)
        self.assertEqual(len(sync.Journal.load(self.journal).current), 2)

    def test_batch_cap_is_enforced_while_reading(self):
        first = self.file(self.make("a", "one"), self.make("b", "two"), self.make("c", "three"))
        # Files individually meet the cap, but their combined entries do not.
        second = self.file(self.make("d", "four"), self.make("e", "five"))
        with mock.patch.object(sync, "MAX_BATCH", 3):
            with self.assertRaisesRegex(sync.SyncError, "more than 3 proposals"):
                sync.merge(self.journal, [first, second, self.dir / "missing"], create=True)
        self.assertFalse(self.journal.exists())

    def test_directory_sync_failure_is_explicitly_uncertain(self):
        self.merge(self.make("a", "one"))
        real_fsync = sync.os.fsync
        calls = 0
        def fail_directory(fd):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError("directory sync failed")
            return real_fsync(fd)
        with mock.patch.object(sync.os, "fsync", side_effect=fail_directory):
            with self.assertRaisesRegex(sync.SyncError, "outcome uncertain"):
                self.merge(self.make("b", "two"))
        # Rename may already have committed; it cannot be reported as rejected.
        self.assertEqual(len(sync.Journal.load(self.journal).current), 2)

    def test_journal_byte_budget_rejects_append_atomically(self):
        self.merge(self.make("a", "one"))
        before = self.journal.read_bytes()
        with mock.patch.object(sync, "MAX_JOURNAL_BYTES", len(before)):
            with self.assertRaisesRegex(sync.SyncError, "journal byte limit"):
                self.merge(self.make("b", "two"))
        self.assertEqual(self.journal.read_bytes(), before)

    def test_journal_byte_budget_counts_actual_input_bytes(self):
        self.merge(self.make("a", "one"))
        before = self.journal.read_bytes()
        # The canonical payload would fit; padding on disk must still be counted.
        self.journal.write_bytes(b" " + before)
        with mock.patch.object(sync, "MAX_JOURNAL_BYTES", len(before)):
            with self.assertRaisesRegex(sync.SyncError, "journal byte limit"):
                sync.Journal.load(self.journal)

    def test_propose_rejects_overlong_stdin_even_when_whitespace(self):
        self.merge(self.make("seed", "seed"))
        result = self.cli("propose", self.journal, "--tenant", "glorifier",
                          "--subject", "shared", "--agent", "codex", "--key", "new",
                          "--category", "fact", "--source", "synthetic",
                          text=" " * 8193 + "small")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, "")
        self.assertIn("stdin exceeds", result.stderr)

    def test_recall_and_brief_obey_bounded_scope(self):
        self.merge(self.make("a", "one"), self.make("b", "two"))
        with mock.patch.object(sync, "MAX_BATCH", 1):
            with self.assertRaisesRegex(sync.SyncError, "scope exceeds"):
                sync.render_brief(sync.Journal.load(self.journal), "glorifier", "shared")
        scope = ("--tenant", "glorifier", "--subject", "shared")
        result = self.cli("recall", self.journal, *scope, "")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, "")

    def test_credential_like_memory_key_is_rejected_without_echo(self):
        key = "sk-" + "x" * 32
        path = self.file(self.make("safe", "benign"))
        outbox = json.loads(path.read_text())
        outbox["record"]["memoryKey"] = key
        path.write_bytes(sync.canonical(outbox) + b"\n")
        result = self.cli("merge", self.journal, path, "--create")
        self.assertEqual(result.returncode, 2)
        self.assertIn("possible credential in memoryKey", result.stderr)
        self.assertNotIn(key, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertFalse(self.journal.exists())

    def test_credential_errors_report_only_field_name(self):
        for field in ("content", "sourceRef"):
            proposal = self.make("private-label", "benign")
            marker = "sk-" + "y" * 32
            proposal["record"][field] = marker
            with self.assertRaises(sync.SyncError) as caught:
                sync.check_proposal(proposal)
            self.assertEqual(str(caught.exception), f"possible credential in {field}")
            self.assertNotIn(marker, str(caught.exception))

    def test_duplicate_update_preserves_index_and_original_history(self):
        self.merge(self.make("a", "one"), self.make("b", "two"))
        before = self.journal.read_bytes()
        duplicate = self.make("b", "one", now=T2)
        result = self.merge(duplicate)
        self.assertEqual((result["applied"], result["duplicate_content"]), (0, 1))
        self.assertEqual(self.journal.read_bytes(), before)
        # Subsequent updates of the original key release the correct text index;
        # the rejected duplicate has not become a hidden current record.
        self.assertEqual(self.merge(self.make("a", "three", now=T2))["applied"], 1)
        self.assertEqual(self.merge(duplicate)["applied"], 1)
        self.assertEqual(self.merge(self.make("c", "one", now=T3))["duplicate_content"], 1)
        current = sync.Journal.load(self.journal)
        self.assertEqual(current.current[("glorifier", "shared", "b")]["record"]["version"], 2)
        self.assertEqual(len(current.entries), 4)

    def test_duplicate_update_does_not_hide_stale_revision(self):
        self.merge(self.make("a", "one"), self.make("b", "two"))
        stale = self.make("b", "one", now=T2)
        self.merge(self.make("b", "replacement", now=T2))
        with self.assertRaises(sync.ConflictError):
            self.merge(stale)

    def test_legacy_duplicate_revisions_survive_reload_and_keep_all_index_keys(self):
        # The original journal format allowed updates to converge on another
        # key's text. Preserve these already-committed entries byte-for-byte.
        legacy = sync.Journal()
        legacy.append(self.make("a", "one", journal=legacy))
        legacy.append(self.make("b", "two", journal=legacy))
        legacy.append(self.make("b", "one", now=T2, journal=legacy))
        original, head = legacy.dump(), legacy.head
        self.journal.write_bytes(original)
        loaded = sync.Journal.load(self.journal, expect_head=head)
        self.assertEqual(loaded.dump(), original)
        self.assertEqual(loaded.head, head)
        self.assertEqual([r["content"] for r in loaded.records("glorifier", "shared")], ["one", "one"])
        scope = ("--tenant", "glorifier", "--subject", "shared")
        for command in ("verify", "recall", "export"):
            extra = (*scope, "one") if command == "recall" else scope if command == "export" else ()
            result = self.cli(command, self.journal, "--expect-head", head, *extra)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.merge(self.make("c", "one"))["duplicate_content"], 1)
        self.assertEqual(self.journal.read_bytes(), original)
        self.merge(self.make("a", "three", now=T3))
        # Changing the first representative must leave the other indexed.
        self.assertEqual(self.merge(self.make("c", "one"))["duplicate_content"], 1)
        self.merge(self.make("b", "four", now=T3))
        self.assertEqual(self.merge(self.make("c", "one"))["applied"], 1)
        self.assertEqual(self.journal.read_bytes()[:len(original)], original)

    def test_legacy_duplicate_creation_due_to_old_index_drift_is_preserved(self):
        # Old single-representative index could lose "one" after a moved away,
        # allowing a second creation matching b. Loading must not rewrite it.
        legacy = sync.Journal()
        for key, content, now in (("a", "one", T1), ("b", "two", T1),
                                  ("b", "one", T2), ("a", "three", T3),
                                  ("c", "one", T3)):
            legacy.append(self.make(key, content, now=now, journal=legacy))
        original = legacy.dump()
        self.journal.write_bytes(original)
        loaded = sync.Journal.load(self.journal, expect_head=legacy.head)
        self.assertEqual(loaded.dump(), original)
        self.assertEqual(self.merge(self.make("d", "one"))["duplicate_content"], 1)
        self.assertEqual(self.journal.read_bytes(), original)

    def test_historical_replay_still_rejects_invalid_revision(self):
        legacy = sync.Journal()
        legacy.append(self.make("a", "one", journal=legacy))
        invalid = self.make("a", "two", now=T2, journal=legacy)
        invalid["baseSha256"] = "f" * 64
        legacy.append(invalid)
        self.journal.write_bytes(legacy.dump())
        with self.assertRaisesRegex(sync.SyncError, "superseded or unknown revision"):
            sync.Journal.load(self.journal, expect_head=legacy.head)

    def test_command_line_round_trip(self):
        self.merge(self.make("seed", "seed"))
        scope = ("--tenant", "glorifier", "--subject", "shared")
        made = self.cli("propose", self.journal, *scope, "--agent", "codex", "--key", "budget",
                        "--category", "decision", "--source", "synthetic", text="Budget stays at\n# zero\n")
        self.assertEqual(made.returncode, 0, made.stderr)
        outbox = self.dir / "codex.jsonl"
        outbox.write_text(made.stdout, encoding="utf-8")
        self.assertEqual(self.cli("merge", self.journal, outbox).returncode, 0)
        found = self.cli("recall", self.journal, *scope, "ZERO").stdout.splitlines()
        self.assertEqual([json.loads(line)["memoryKey"] for line in found], ["budget"])
        exported = self.dir / "records.jsonl"
        exported.write_text(self.cli("export", self.journal, *scope).stdout, encoding="utf-8")
        self.assertEqual(validate_jsonl(exported), 2)
        # Stored text stays quoted and cannot forge a heading in the brief.
        self.assertIn("> # zero", self.cli("brief", self.journal, *scope).stdout)
        clash = json.loads(made.stdout)
        clash["record"]["content"] = "Spend freely"
        outbox.write_text(json.dumps(clash) + "\n", encoding="utf-8")
        rejected = self.cli("merge", self.journal, outbox)
        self.assertEqual((rejected.returncode, json.loads(rejected.stderr)["conflicts"][0]["memoryKey"]),
                         (3, "budget"))


if __name__ == "__main__":
    unittest.main()
