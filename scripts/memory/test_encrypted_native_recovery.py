"""Disposable encrypted native recovery test; never reads institutional memory.

Run explicitly with GLORIFIER_FIXTURE_BINARY pointing at a compiled C CLI.
Requires OpenSSL 3 CMS and Python's SQLite. No production key or data is used.
"""

import hashlib
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

from compare_native_restore import compare_native_restore
from native_interchange import encode_row
from native_revision_transaction import fingerprint, initialize, replace

BINARY = os.environ.get("GLORIFIER_FIXTURE_BINARY")
MARKER = "isolated-fixture-only-" + "木" * 3000


def command(*args, input_bytes=None, check=True):
    return subprocess.run(args, input=input_bytes, capture_output=True, check=check, timeout=30)


def recipient(root, name):
    key, cert = (root / (name + suffix) for suffix in (".key", ".crt"))
    command("openssl", "req", "-x509", "-newkey", "rsa:3072", "-nodes",
            "-days", "1", "-subj", "/CN=Disposable " + name,
            "-keyout", key, "-out", cert)
    key.chmod(0o600)
    return key, cert


def encrypt(plaintext, cert):
    return command("openssl", "cms", "-encrypt", "-binary", "-aes-256-gcm",
                   "-outform", "DER", "-recip", cert, "-keyopt", "rsa_padding_mode:oaep",
                   "-keyopt", "rsa_oaep_md:sha256", input_bytes=plaintext).stdout


def decrypt(ciphertext, key, cert):
    result = command("openssl", "cms", "-decrypt", "-binary", "-inform", "DER",
                     "-recip", cert, "-inkey", key, input_bytes=ciphertext, check=False)
    # OpenSSL may emit unauthenticated plaintext before discovering a bad tag.
    # Do not release or persist any output unless the exit status is successful.
    if result.returncode:
        raise ValueError("encrypted fixture authentication failed")
    return result.stdout


@unittest.skipUnless(BINARY, "requires explicit disposable C fixture binary")
class EncryptedRecoveryTests(unittest.TestCase):
    def test_c_write_backup_encrypt_restore_and_reject_bad_envelopes(self):
        with tempfile.TemporaryDirectory(prefix="glorifier-recovery-fixture-") as tmp:
            root = Path(tmp)
            original, backup, restored = (root / n for n in ("original.db", "backup.db", "restored.db"))
            command(BINARY, original, "put", "Scope", "K", MARKER, "fixture")
            command(BINARY, original, "put", "scope", "k", "case distinct", "fixture")
            with sqlite3.connect(original) as db:
                prior = db.execute("SELECT * FROM memory_v1 WHERE scope COLLATE BINARY='Scope'").fetchone()
            initialize(original)
            active_digest = replace(original, "Scope", "K", 0, fingerprint(prior),
                                    "current after revision", "fixture", "2026-12-17T00:00:00.000Z")
            command(BINARY, original, "backup", backup)
            source = backup.read_bytes()
            self.assertLess(len(source), 1024 * 1024)
            key, cert = recipient(root, "recovery")
            wrong_key, wrong_cert = recipient(root, "unrelated")
            blob = encrypt(source, cert)
            self.assertNotIn(MARKER.encode(), blob)
            self.assertNotIn(b"SQLite format 3", blob)
            for altered, candidate_key, candidate_cert in (
                (blob[:-1] + bytes([blob[-1] ^ 1]), key, cert),
                (blob[:-8], key, cert),
                (blob, wrong_key, wrong_cert),
            ):
                with self.assertRaises(ValueError):
                    decrypt(altered, candidate_key, candidate_cert)
                self.assertFalse(restored.exists())
            recovered = decrypt(blob, key, cert)
            self.assertEqual(hashlib.sha256(source).digest(), hashlib.sha256(recovered).digest())
            fd = os.open(restored, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as stream:
                stream.write(recovered)
            with sqlite3.connect(restored.as_uri() + "?mode=ro", uri=True) as db:
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
                saved = db.execute("SELECT scope, memory_key, revision, prior_record, successor_sha256 "
                                   "FROM native_memory_revisions").fetchall()
                self.assertEqual(len(saved), 1)
                self.assertEqual(saved[0][:3], ("Scope", "K", 1))
                self.assertEqual(saved[0][3], encode_row(prior))
                self.assertEqual(saved[0][4], active_digest)
            self.assertEqual(compare_native_restore(original, restored), 2)
