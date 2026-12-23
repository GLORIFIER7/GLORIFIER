from pathlib import Path
from unittest.mock import patch
import unittest
import test_export_native_memory as fixture
from export_native_memory import publish_snapshot
from verify_native_snapshot import plan_snapshot_import

EXPECTED = dict(source_id="native-a", source_scope="scope-a", tenant_id="tenant",
                subject_id="sub", category="fact")
SIGNING = (Path("offline-fixture.sig"), Path("offline-fixture.signers"), "fixture-signer")
STAMP = "2026-12-16T14:00:00.000Z"


class SnapshotImportPlanTests(unittest.TestCase):
    setUp = fixture.ExportNativeMemoryTests.setUp
    def _archive(self):
        archive = self.db.with_name("snapshot.zip")
        publish_snapshot(self.db, "scope-a", "tenant", "sub", "fact", archive, source_id="native-a")
        return archive

    def _destination(self, **change):
        return dict(tenantId="tenant", subjectId="sub", memoryKey="a", category="fact",
                    content="first", sourceRef="source-a", status="NOT VERIFIED", version=1,
                    createdAt=STAMP, updatedAt=STAMP) | change

    def test_import_plan_distinguishes_seed_exact_retry_and_conflict(self):
        archive = self._archive()
        with patch("verify_native_snapshot.verify_detached") as verifier:
            for rows, expected in [
                ([], {"baseline_candidates": 2, "unchanged": 0, "conflicts": 0}),
                ([self._destination()], {"baseline_candidates": 1, "unchanged": 1, "conflicts": 0}),
                ([self._destination(version=2)], {"baseline_candidates": 1, "unchanged": 0, "conflicts": 1}),
                ([self._destination(category="episode")], {"baseline_candidates": 1, "unchanged": 0, "conflicts": 1}),
            ]:
                self.assertEqual(expected, plan_snapshot_import(
                    archive, expected=EXPECTED, signing=SIGNING, destination_rows=rows))
            self.assertEqual(4, verifier.call_count)

    def test_import_plan_fails_closed_on_cross_subject_or_duplicate_target(self):
        archive = self._archive()
        with patch("verify_native_snapshot.verify_detached"):
            for rows in ([self._destination(subjectId="other")],
                         [self._destination(), self._destination()]):
                with self.assertRaisesRegex(ValueError, "destination"):
                    plan_snapshot_import(archive, expected=EXPECTED, signing=SIGNING, destination_rows=rows)

    def test_import_plan_cannot_be_used_unsigned(self):
        archive = self._archive()
        with self.assertRaisesRegex(ValueError, "signing"):
            plan_snapshot_import(archive, expected=EXPECTED, signing=None, destination_rows=[])

    def test_import_plan_returns_nothing_when_signature_rejected(self):
        archive = self._archive()
        with patch("verify_native_snapshot.verify_detached", side_effect=ValueError("signature denied")):
            with self.assertRaisesRegex(ValueError, "signature"):
                plan_snapshot_import(archive, expected=EXPECTED, signing=SIGNING, destination_rows=[])
