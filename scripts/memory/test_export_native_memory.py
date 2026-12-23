"""Offline regression tests against the native C SQLite schema."""
from contextlib import closing
import hashlib
import errno
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from export_native_memory import SnapshotDurabilityUnknown, export_scope, mapped_lines, open_snapshot, publish_snapshot
from memory_contract import validate_jsonl
from verify_native_snapshot import plan_snapshot_import, verify_snapshot

ROOT = Path(__file__).resolve().parents[2]
STAMP = "2026-12-16T14:00:00.000Z"
CLI = ROOT / "scripts/memory/export_native_memory.py"


class ExportNativeMemoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / "memory?#.sqlite"
        # Use the actual checked-in CREATE TABLE, not a parallel hand-written schema.
        source = (ROOT / "native/memory/memory.c").read_text()
        schema = re.search(r'"CREATE TABLE IF NOT EXISTS memory_v1 \(".*?"PRIMARY KEY\(scope,memory_key\)\) WITHOUT ROWID"', source, re.S)
        sql = "".join(re.findall(r'"([^"]*)"', schema[0]))
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.execute(sql)
            connection.execute("PRAGMA user_version=1")
            connection.executemany("INSERT INTO memory_v1 VALUES (?,?,?,?,?,?)", [
                ("scope-a", "z", 'ສະບາຍດີ\n"😀"', "source-z", STAMP, STAMP),
                ("scope-a", "a", "first", "source-a", STAMP, STAMP),
                ("scope-b", "a", "other", "source-b", STAMP, STAMP),
            ])

    def test_restart_backup_scope_and_lossless_utf8(self):
        before = hashlib.sha256(self.db.read_bytes()).digest()
        options = ["--scope", "scope-a", "--tenant", "tenant", "--subject", "subject", "--category", "fact"]
        command = [sys.executable, str(CLI)]
        first = subprocess.check_output(command + [str(self.db)] + options)
        self.assertEqual(first, subprocess.check_output(command + [str(self.db)] + options))
        self.assertEqual(before, hashlib.sha256(self.db.read_bytes()).digest())
        backup = self.db.with_name("backup.sqlite")
        with closing(sqlite3.connect(self.db)) as source, closing(sqlite3.connect(backup)) as dest:
            source.backup(dest)
        self.assertEqual(first, subprocess.check_output(command + [str(backup)] + options))
        output = self.db.with_name("private.jsonl")
        output.write_bytes(first)
        self.assertEqual(2, validate_jsonl(output))
        a, z = map(json.loads, first.splitlines())
        self.assertEqual("a", a["memoryKey"])
        self.assertEqual('ສະບາຍດີ\n"😀"', z["content"])
        self.assertEqual(("tenant", "subject", "NOT VERIFIED", 1, "source-z", STAMP),
                         tuple(z[k] for k in ("tenantId", "subjectId", "status", "version", "sourceRef", "updatedAt")))

    def test_refuses_noncanonical_row_without_partial_output(self):
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.execute("UPDATE memory_v1 SET value=? WHERE scope='scope-a' AND memory_key='z'",
                               ("\t" * 8190 + "x",))
        result = subprocess.run([sys.executable, str(CLI), str(self.db), "--scope", "scope-a",
                                 "--tenant", "tenant", "--subject", "sub", "--category", "fact"],
                                capture_output=True, check=False)
        self.assertNotEqual(0, result.returncode)
        self.assertEqual(b"", result.stdout)

    def test_refuses_unknown_schema_and_absent_database(self):
        absent = self.db.with_name("absent.sqlite")
        with self.assertRaises(sqlite3.Error):
            export_scope(absent, "scope-a", "tenant", "sub", "fact")
        self.assertFalse(absent.exists())
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.execute("PRAGMA user_version=2")
        with self.assertRaisesRegex(ValueError, "unsupported"):
            export_scope(self.db, "scope-a", "tenant", "sub", "fact")

    def test_refuses_oversized_scope(self):
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.executemany("INSERT INTO memory_v1 VALUES (?,?,?,?,?,?)",
                                   (("scope-a", f"k{i}", "x", "src", STAMP, STAMP) for i in range(999)))
        with self.assertRaisesRegex(ValueError, "1000"):
            export_scope(self.db, "scope-a", "tenant", "sub", "fact")


    def test_rejects_schema_version_one_with_wrong_columns(self):
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.execute("ALTER TABLE memory_v1 ADD COLUMN extra TEXT")
        with self.assertRaisesRegex(ValueError, "six-column"):
            export_scope(self.db, "scope-a", "tenant", "sub", "fact")

    def test_atomic_snapshot_paginates_and_hashes_exact_bytes(self):
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.executemany("INSERT INTO memory_v1 VALUES (?,?,?,?,?,?)",
                                   (("scope-a", f"k{i:04d}", "x", "src", STAMP, STAMP) for i in range(1001)))
        output = self.db.with_name("snapshot.zip")
        args = (self.db, "scope-a", "tenant", "sub", "fact", output)
        manifest = publish_snapshot(*args, page_size=97, source_id="test-sqlite")
        with ZipFile(output) as bundle:
            data = bundle.read("records.jsonl")
            self.assertEqual(manifest, json.loads(bundle.read("manifest.json")))
        keys = [json.loads(line)["memoryKey"] for line in data.splitlines()]
        self.assertEqual(1003, len(keys))
        self.assertEqual(sorted(set(keys)), keys)
        self.assertEqual(len(data), manifest["jsonl_bytes"])
        self.assertEqual(hashlib.sha256(data).hexdigest(), manifest["jsonl_sha256"])
        self.assertEqual("snapshot_baseline_only_no_native_revision_history", manifest["version_semantics"])
        before = output.read_bytes()
        with self.assertRaises(FileExistsError):
            publish_snapshot(*args, source_id="test-sqlite")
        self.assertEqual(before, output.read_bytes())
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.execute("UPDATE memory_v1 SET value=? WHERE scope='scope-a' AND memory_key='z'",
                               ("\t" * 8190 + "x",))
        rejected = output.with_name("rejected.zip")
        with self.assertRaises(ValueError):
            publish_snapshot(*args[:-1], rejected, page_size=97, source_id="test-sqlite")
        self.assertFalse(rejected.exists())
        self.assertEqual([], list(output.parent.glob(".memory-*.tmp")))

    def test_binary_scope_and_pagination_ignore_declared_nocase(self):
        with closing(sqlite3.connect(self.db)) as connection, connection:
            connection.execute("DROP TABLE memory_v1")
            connection.execute("""CREATE TABLE memory_v1(
                scope TEXT COLLATE NOCASE NOT NULL, memory_key TEXT COLLATE NOCASE NOT NULL,
                value TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                PRIMARY KEY(scope COLLATE BINARY, memory_key COLLATE BINARY)) WITHOUT ROWID""")
            connection.executemany("INSERT INTO memory_v1 VALUES(?,?,?,?,?,?)", [
                (scope, key, value, "source", STAMP, STAMP)
                for scope, key, value in [
                    ("scope-a", "A", "first"), ("scope-a", "a", "second"), ("scope-a", "Z", "middle"),
                    ("Scope-a", "A", "private-other"),
                ]
            ])
        with open_snapshot(self.db) as connection:
            records = list(map(json.loads, mapped_lines(
                connection, "scope-a", "tenant", "subject", "fact", page_size=1)))
        self.assertEqual(["A", "Z", "a"], [r["memoryKey"] for r in records])
        self.assertNotIn("private-other", [r["content"] for r in records])

    def test_storage_types_utf8_and_native_byte_limits_fail_closed(self):
        with self.assertRaises(ValueError):
            export_scope(self.db, "界" * 43, "tenant", "sub", "fact")
        for sql in ["UPDATE memory_v1 SET value=X'6162'", "UPDATE memory_v1 SET value=CAST(X'FF' AS TEXT)",
                    "UPDATE memory_v1 SET source=CAST(X'FE' AS TEXT)"]:
            with self.subTest(sql=sql), closing(sqlite3.connect(self.db)) as connection:
                original = self.db.read_bytes()
                with connection:
                    connection.execute(sql)
                changed = self.db.read_bytes()
                self.assertNotEqual(original, changed)
                with self.assertRaises((ValueError, sqlite3.Error)):
                    export_scope(self.db, "scope-a", "tenant", "sub", "fact")
                self.assertEqual(changed, self.db.read_bytes())
        alternate = self.db.with_name("utf16.sqlite")
        with closing(sqlite3.connect(alternate)) as connection, connection:
            connection.execute("PRAGMA encoding='UTF-16le'")
            connection.execute("CREATE TABLE sentinel (k TEXT)")
            connection.execute("PRAGMA user_version=1")
        with self.assertRaisesRegex(ValueError, "encoding"):
            export_scope(alternate, "scope-a", "tenant", "sub", "fact")

    def test_pages_share_a_read_snapshot_during_a_wal_write(self):
        with closing(sqlite3.connect(self.db)) as writer, writer:
            writer.execute("PRAGMA journal_mode=WAL")
            with open_snapshot(self.db) as reader:
                lines = mapped_lines(reader, "scope-a", "tenant", "sub", "fact", page_size=1)
                self.assertEqual("a", json.loads(next(lines))["memoryKey"])
                writer.execute("INSERT INTO memory_v1 VALUES (?,?,?,?,?,?)",
                               ("scope-a", "b", "after snapshot", "source", STAMP, STAMP))
                writer.execute("UPDATE memory_v1 SET value='changed' WHERE scope='scope-a' AND memory_key='z'")
                writer.commit()
                remainder = list(map(json.loads, lines))
            self.assertEqual(["z"], [x["memoryKey"] for x in remainder])
            self.assertEqual('ສະບາຍດີ\n"😀"', remainder[0]["content"])

    def test_verifier_and_write_failure_paths(self):
        target = self.db.with_name("new.zip")
        def publish():
            return publish_snapshot(self.db, "scope-a", "tenant", "sub", "fact", target, source_id="native-a")
        for failure in [OSError(errno.ENOSPC, "injected disk full"), KeyboardInterrupt()]:
            with patch("export_native_memory.os.fsync", side_effect=failure):
                with self.assertRaises(type(failure)):
                    publish()
            self.assertFalse(target.exists())
        with patch("export_native_memory.os.fsync", side_effect=[None, OSError(errno.EIO, "directory preflight")]):
            with self.assertRaises(OSError):
                publish()
        self.assertFalse(target.exists())
        with patch("export_native_memory.os.fsync", side_effect=[None, None, OSError(errno.EIO, "directory sync")]):
            with self.assertRaises(SnapshotDurabilityUnknown):
                publish()
        self.assertTrue(target.exists())
        self.assertEqual(2, verify_snapshot(target, "native-a")["records"])
        self.assertFalse(target.stat().st_mode & 0o077)
        with self.assertRaisesRegex(ValueError, "source"):
            verify_snapshot(target, "wrong-source")
        with ZipFile(target) as source:
            records, manifest = source.read("records.jsonl"), source.read("manifest.json")
        tampered = target.with_name("tampered.zip")
        for name, changed in [("records.jsonl", records.replace(b"first", b"other")),
                              ("../records.jsonl", records)]:
            with ZipFile(tampered, "w") as bundle:
                bundle.writestr(name, changed)
                bundle.writestr("manifest.json", manifest)
            with self.assertRaises(ValueError):
                verify_snapshot(tampered)

    def test_bounded_archive_directory_and_trusted_config(self):
        import struct
        archive = self.db.with_name("signed-input.zip")
        publish_snapshot(self.db, "scope-a", "tenant", "sub", "fact", archive, source_id="native-a")
        config = {"source_id": "native-a", "source_scope": "scope-a", "tenant_id": "tenant",
                  "subject_id": "sub", "category": "fact"}
        self.assertEqual(2, verify_snapshot(archive, expected=config)["records"])
        for field in config:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "context"):
                verify_snapshot(archive, expected={**config, field: "other"})
        original = archive.read_bytes()
        for offset, encoded in [(-12, struct.pack("<I", 0xFFFFFFFF)), (-14, struct.pack("<H", 65535)),
                                (-2, struct.pack("<H", 1))]:
            forged = bytearray(original)
            forged[len(forged) + offset:len(forged) + offset + len(encoded)] = encoded
            archive.write_bytes(forged)
            with self.assertRaises(ValueError):
                verify_snapshot(archive)
        archive.write_bytes(original)
        with ZipFile(archive) as source:
            records, manifest = source.read("records.jsonl"), source.read("manifest.json")
        with ZipFile(archive, "w") as modified:
            modified.writestr("records.jsonl", records)
            modified.writestr("manifest.json", manifest.replace(b'{"category"', b'{"category":"fact","category"'))
        with self.assertRaisesRegex(ValueError, "duplicate"):
            verify_snapshot(archive)

    def test_interrupt_after_link_and_cleanup_failure_are_not_success(self):
        import os
        real_link = os.link
        target = self.db.with_name("interrupted.zip")
        def link_then_interrupt(old, new):
            real_link(old, new)
            raise KeyboardInterrupt
        args = (self.db, "scope-a", "tenant", "sub", "fact")
        with patch("export_native_memory.os.link", side_effect=link_then_interrupt):
            with self.assertRaises(SnapshotDurabilityUnknown):
                publish_snapshot(*args, target, source_id="native-a")
        self.assertEqual(2, verify_snapshot(target)["records"])

        class CleanupFailure:
            def __enter__(self):
                import tempfile
                self.inner = tempfile.NamedTemporaryFile(dir=target.parent)
                return self.inner
            def __exit__(self, *exc):
                self.inner.close()
                raise OSError(errno.EIO, "injected cleanup failure")

        import tempfile
        real_temp = tempfile.NamedTemporaryFile
        recovery = target.with_name("cleanup-failure.zip")
        class InjectedCleanup(CleanupFailure):
            def __enter__(self):
                self.inner = real_temp(dir=target.parent)
                return self.inner
        with patch("export_native_memory.tempfile.NamedTemporaryFile", return_value=InjectedCleanup()):
            with self.assertRaises(SnapshotDurabilityUnknown):
                publish_snapshot(*args, recovery, source_id="native-a")
        self.assertEqual(2, verify_snapshot(recovery)["records"])

    def test_detached_ssh_signature_requires_context_and_integrity(self):
        import subprocess
        target = self.db.with_name("private.zip")
        publish_snapshot(self.db, "scope-a", "tenant", "sub", "fact", target, source_id="native-a")
        with ZipFile(target) as bundle:
            records, manifest = bundle.read("records.jsonl"), bundle.read("manifest.json")
        root = self.db.parent
        key = root / "ephemeral-test-signing"
        signer = "memory-reviewer"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)],
                       check=True, capture_output=True, timeout=10)
        try:
            allowed = root / "allowed_signers"
            allowed.write_text(
                f'{signer} namespaces="glorifier-memory-snapshot-v1" '
                + key.with_suffix(".pub").read_text(), encoding="utf-8"
            )
            def sign(basename, namespace):
                data = root / basename
                data.write_bytes(manifest)
                subprocess.run(["ssh-keygen", "-Y", "sign", "-n", namespace, "-f", str(key), str(data)],
                               check=True, capture_output=True, timeout=10)
                return data.with_suffix(".sig")
            good_sig = sign("manifest-original", "glorifier-memory-snapshot-v1")
            other_sig = sign("manifest-other", "unrelated-namespace")
        finally:
            key.unlink()
        expected = {"source_id": "native-a", "source_scope": "scope-a", "tenant_id": "tenant",
                    "subject_id": "sub", "category": "fact"}
        options = (good_sig, allowed, signer)
        self.assertEqual(2, verify_snapshot(target, expected=expected, signing=options)["records"])
        self.assertEqual(
            {"baseline_candidates": 2, "unchanged": 0, "conflicts": 0},
            plan_snapshot_import(target, expected=expected, signing=options, destination_rows=[]),
        )
        with self.assertRaisesRegex(ValueError, "signature"):
            verify_snapshot(target, expected=expected, signing=(good_sig, allowed, "another-signer"))
        with self.assertRaisesRegex(ValueError, "signature"):
            verify_snapshot(target, expected=expected, signing=(other_sig, allowed, signer))
        with self.assertRaisesRegex(ValueError, "requires independently trusted"):
            verify_snapshot(target, signing=options)
        with self.assertRaisesRegex(ValueError, "invalid trusted"):
            verify_snapshot(target, expected={"source_id": "native-a"}, signing=options)
        with self.assertRaisesRegex(ValueError, "context mismatch"):
            verify_snapshot(target, expected={**expected, "source_scope": "wrong"}, signing=options)

        # A valid signed manifest does not authenticate changed record bytes.
        with ZipFile(target, "w") as changed:
            changed.writestr("records.jsonl", records.replace(b'"first"', b'"other"', 1))
            changed.writestr("manifest.json", manifest)
        with self.assertRaisesRegex(ValueError, "snapshot integrity"):
            plan_snapshot_import(target, expected=expected, signing=options, destination_rows=[])

        # Keep the exact same JSON object and records; changing even whitespace
        # in the manifest must invalidate its detached signature.
        with ZipFile(target, "w") as changed:
            changed.writestr("records.jsonl", records)
            changed.writestr("manifest.json", b" " + manifest)
        self.assertEqual(2, verify_snapshot(target, expected=expected)["records"])
        with self.assertRaisesRegex(ValueError, "signature"):
            verify_snapshot(target, expected=expected, signing=options)
