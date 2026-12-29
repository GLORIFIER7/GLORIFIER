"""The Python checkpoint reader follows the same shared cases as TypeScript."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import memory_record_v2 as v2
import portable_checkpoint as pc

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = json.loads((ROOT / "docs/architecture/glorifier-checkpoint-v1-fixtures.json").read_text(encoding="utf-8"))


def step(name):
    return next(item for item in FIXTURES["steps"] if item["name"] == name)


class PortableCheckpointTests(unittest.TestCase):
    def test_shared_checkpoints(self):
        for item in FIXTURES["checkpoints"]:
            with self.subTest(item["name"]):
                if item["valid"]:
                    self.assertEqual(pc.resume(pc.parse_checkpoint(item["content"])),
                                     {key: item[key] for key in ("run", "reconcile", "settled")})
                else:
                    self.assertRaises(ValueError, pc.parse_checkpoint, item["content"])

    def test_checkpoint_text_refuses_unpaired_surrogates(self):
        planned = json.loads(step("start")["from"])
        for char in ("\ud800", "\udfff"):
            for changed in ({**planned, "goal": char}, {**planned, "next": [char]},
                            {**planned, "effects": [{**planned["effects"][0], "action": char}]}):
                with self.assertRaisesRegex(ValueError, "^invalid checkpoint$"):
                    pc.parse_checkpoint(json.dumps(changed, sort_keys=True, separators=(",", ":")))
        valid = {**planned, "goal": "\U0001f9ea"}
        self.assertEqual(pc.parse_checkpoint(json.dumps(valid, ensure_ascii=False, sort_keys=True,
                                                       separators=(",", ":"))), valid)

    def test_shared_steps(self):
        for item in FIXTURES["steps"]:
            with self.subTest(item["name"]):
                previous = None if item["from"] is None else pc.parse_checkpoint(item["from"])
                following = pc.parse_checkpoint(item["to"])
                if item["valid"]:
                    pc.check_step(previous, following)
                else:
                    self.assertRaises(ValueError, pc.check_step, previous, following)

    def show(self, contents, task="task-7", skip=0):
        record = v2.upgrade_v1({
            "tenantId": "glorifier", "subjectId": "agent-1", "memoryKey": "checkpoint.task-7", "category": "episode",
            "content": contents[0], "sourceRef": "checkpoint task-7", "status": "NOT VERIFIED", "version": 1,
            "createdAt": "2026-12-28T00:00:00.000Z", "updatedAt": "2026-12-28T00:00:00.000Z"})
        records = [record]
        for content in contents[1:]:
            records.append({**records[-1], "version": records[-1]["version"] + 1, "content": content,
                            "supersedesSha256": v2.revision_sha256(records[-1])})
        with tempfile.TemporaryDirectory() as folder:
            bundle = Path(folder) / "bundle.jsonl"
            bundle.write_bytes(v2.dump_bundle(records[skip:]))
            return subprocess.run([sys.executable, str(ROOT / "scripts/memory/portable_checkpoint.py"), str(bundle),
                                   "--tenant", "glorifier", "--subject", "agent-1", "--task", task],
                                  capture_output=True, text=True, check=False)

    def test_a_task_is_picked_up_from_a_bundle_only_if_its_whole_history_is_sound(self):
        planned, started = step("start")["from"], step("start")["to"]
        found = self.show([planned, started])
        self.assertEqual(found.returncode, 0, found.stderr)
        self.assertEqual({key: json.loads(found.stdout)[key] for key in ("run", "reconcile", "settled")},
                         {"run": [], "reconcile": ["push"], "settled": []})
        for contents, options in (([started], {}), ([planned, started, planned], {}), ([planned], {"task": "task-8"}),
                                  ([planned, started], {"skip": 1})):
            refused = self.show(contents, **options)
            self.assertEqual((refused.returncode, refused.stdout), (2, ""), refused.stderr)


if __name__ == "__main__":
    unittest.main()
