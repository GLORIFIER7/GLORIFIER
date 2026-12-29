"""A Python-produced v2 history must yield byte-verifiable evidence in Node."""

import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

import memory_record_v2 as v2

SCRIPT = Path(__file__).resolve().with_name("recall.ts")
OWNER = {"tenantId": "demo", "subjectId": "review"}
STAMP = "2025-01-01T00:00:00.000Z"


def note(key, content, **changes):
    record = v2.upgrade_v1({
        **OWNER, "memoryKey": key, "category": "decision", "content": content,
        "sourceRef": "fixture/" + key, "status": "NOT VERIFIED", "version": 1,
        "createdAt": STAMP, "updatedAt": STAMP,
    })
    return {**record, "classification": "public", **changes}


class RecallTest(unittest.TestCase):
    def test_python_bundle_to_node_and_back(self):
        old = note("release", "An obsolete shortcut skips the checks.")
        current = {**old, "content": "Require independent review before any release.",
                   "version": 2, "supersedesSha256": v2.revision_sha256(old)}
        records = [
            old, current, note("library", "📚 " + "Context " * 200 + "ends. Café notes stay local."),
            note("cache", "Expire cached observations before scoring them."),
            note("unrelated", "A review recorded the weather."),
            note("hidden", "Review release and café notes.", classification="restricted"),
            note("stale", "Review release and café notes.", expiresAt=STAMP),
        ]
        data = v2.dump_bundle(records)
        expected = hashlib.sha256(data).hexdigest()
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "bundle.jsonl"
            path.write_bytes(data)
            command = ["node", "--experimental-transform-types", str(SCRIPT), "--bundle", str(path),
                       "--expect-sha256", expected, "--tenant", "demo", "--subject", "review",
                       "--max-bytes", "512", "--limit", "1"]
            for query, key in [("review release", "release"), ("scoring observations", "cache"),
                               ("Cafe\u0301", "library"), ("obsolete", None)]:
                with self.subTest(query=query):
                    out = subprocess.check_output(command, input=query.encode(), timeout=15)
                    self.assertLessEqual(len(out), 512)
                    result = json.loads(out)
                    self.assertEqual(result["status"], "NOT VERIFIED")
                    if key is None:
                        self.assertEqual(result["evidence"], [])
                        continue
                    hit, = result["evidence"]
                    self.assertEqual(hit["memoryKey"], key)
                    record = next(r for r in reversed(records) if r["memoryKey"] == key)
                    self.assertEqual(hit["recordId"], record["recordId"])
                    self.assertEqual(hit["revisionSha256"], v2.revision_sha256(record))
                    self.assertEqual(hit["sourceRef"], record["sourceRef"])
                    start = hit["startUtf16"] * 2
                    quote = hit["quote"].encode("utf-16-le")
                    self.assertEqual(record["content"].encode("utf-16-le")[start:start + len(quote)], quote)
                    if key == "library":
                        self.assertTrue(hit["excerpt"])
                        self.assertEqual(hit["quote"], "Café notes stay local.")
            self.assertEqual(path.read_bytes(), data)
