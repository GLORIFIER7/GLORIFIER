"""Contract tests for the canonical memory v2 line, bundle and v1 upgrade."""

import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import memory_record_v2 as v2

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = json.loads((ROOT / "docs/architecture/glorifier-memory-v2-fixtures.json").read_text(encoding="utf-8"))
SCOPE = (FIXTURES["scope"]["tenantId"], FIXTURES["scope"]["subjectId"])


def raw(entry):
    return bytes.fromhex(entry["hex"]) if "hex" in entry else entry["line"].encode("utf-8")


def bundle(lines):
    return "".join(line + "\n" for line in lines).encode("utf-8")


class MemoryRecordV2Tests(unittest.TestCase):
    def test_the_published_schema_names_the_same_fields_and_classifications(self):
        schema = json.loads((ROOT / "docs/architecture/glorifier-memory-v2.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(set(schema["properties"]), v2.FIELDS)
        self.assertEqual(set(schema["required"]), v2.FIELDS)
        self.assertIs(schema["additionalProperties"], False)
        self.assertEqual(set(schema["properties"]["classification"]["enum"]), v2.CLASSIFICATIONS)

    def test_shared_lines(self):
        for entry in FIXTURES["lines"]:
            with self.subTest(name=entry["name"]):
                if entry["valid"]:
                    record = v2.parse_line(raw(entry) + b"\n")
                    self.assertEqual(v2.canonical(record), raw(entry))
                    self.assertEqual(v2.revision_sha256(record), entry["sha256"])
                    self.assertEqual(hashlib.sha256(raw(entry)).hexdigest(), entry["sha256"])
                else:
                    with self.assertRaises(ValueError):
                        v2.parse_line(raw(entry))

    def test_shared_bundles(self):
        for entry in FIXTURES["bundles"]:
            with self.subTest(name=entry["name"]):
                stream = io.BytesIO(bundle(entry["lines"]))
                if entry["valid"]:
                    records = list(v2.read_bundle(stream, *SCOPE))
                    self.assertEqual(v2.dump_bundle(reversed(records)), bundle(entry["lines"]))
                else:
                    with self.assertRaises(ValueError):
                        list(v2.read_bundle(stream, *SCOPE))

    def test_shared_upgrades_are_repeatable_and_claim_nothing_new(self):
        for entry in FIXTURES["upgrades"]:
            record = v2.upgrade_v1(entry["v1"])
            self.assertEqual(v2.canonical(record).decode("utf-8"), entry["line"])
            self.assertEqual({field: record[field] for field in entry["v1"]}, entry["v1"])
            self.assertEqual(record["classification"], "unclassified")
            self.assertIsNone(record["supersedesSha256"])
        first, moved = FIXTURES["upgrades"][0]["v1"], {**FIXTURES["upgrades"][0]["v1"], "subjectId": "agent-2"}
        self.assertNotEqual(v2.upgraded_record_id(first), v2.upgraded_record_id(moved))

    def test_line_and_bundle_budgets(self):
        record = v2.upgrade_v1(FIXTURES["upgrades"][0]["v1"])
        # A control character takes six bytes on the wire, so legal text can still be too long a line.
        with self.assertRaisesRegex(ValueError, "16 KiB"):
            v2.check_record({**record, "content": "\u0001" * 8000})
        with self.assertRaises(ValueError):
            list(v2.read_bundle(io.BytesIO(v2.canonical(record)), *SCOPE))
        many = [{**record, "memoryKey": f"k{i:05}", "recordId": f"mem_{i:032x}"} for i in range(v2.MAX_BUNDLE_LINES + 1)]
        self.assertEqual(len(list(v2.read_bundle(io.BytesIO(v2.dump_bundle(many[1:])), *SCOPE))), v2.MAX_BUNDLE_LINES)
        with self.assertRaisesRegex(ValueError, "budget"):
            list(v2.read_bundle(io.BytesIO(v2.dump_bundle(many)), *SCOPE))

    def test_command_line_upgrades_verifies_and_detects_a_replaced_bundle(self):
        tool = [sys.executable, str(ROOT / "scripts/memory/memory_record_v2.py")]
        scope = ["--tenant", SCOPE[0], "--subject", SCOPE[1]]
        with tempfile.TemporaryDirectory() as folder:
            export, upgraded = Path(folder) / "v1.jsonl", Path(folder) / "v2.jsonl"
            export.write_text("".join(json.dumps(entry["v1"]) + "\n" for entry in reversed(FIXTURES["upgrades"])))
            upgraded.write_bytes(subprocess.check_output([*tool, "upgrade", str(export), *scope]))
            self.assertEqual(upgraded.read_bytes(), bundle(entry["line"] for entry in FIXTURES["upgrades"]))
            summary = json.loads(subprocess.check_output([*tool, "verify", str(upgraded), *scope]))
            self.assertEqual((summary["records"], summary["revisions"]), (2, 2))
            self.assertEqual(summary["sha256"], hashlib.sha256(upgraded.read_bytes()).hexdigest())
            upgraded.write_bytes(upgraded.read_bytes().split(b"\n", 1)[1])
            for arguments in (["verify", str(upgraded), *scope, "--expect-sha256", summary["sha256"]],
                              ["verify", str(upgraded), "--tenant", "other", "--subject", SCOPE[1]],
                              ["upgrade", str(export), "--tenant", "other", "--subject", SCOPE[1]],
                              ["verify", os.path.join(folder, "absent"), *scope]):
                refused = subprocess.run([*tool, *arguments], capture_output=True, text=True, check=False)
                self.assertEqual((refused.returncode, refused.stdout), (2, ""), arguments)


if __name__ == "__main__":
    unittest.main()
