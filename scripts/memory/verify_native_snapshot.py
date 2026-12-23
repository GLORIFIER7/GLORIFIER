"""Verify a private native-memory bundle without opening a database or extracting files."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import stat
import struct
import subprocess
import tempfile
from zipfile import BadZipFile, ZIP_STORED, ZipFile

from memory_contract import CATEGORIES, IDENTIFIER, MAX_JSONL_LINE_BYTES, parse_memory_record

MAX_BYTES = 64 * 1024 * 1024
MAX_MANIFEST = 4096
FIXED = {
    "format": "glorifier-native-memory-snapshot-v1",
    "record_contract": "glorifier-memory-v1",
    "mapping": "native-sqlite-v1-to-memory-v1/binary-utf8/v1",
    "source_id_authority": "operator_asserted",
    "source_schema_version": 1,
    "version_semantics": "snapshot_baseline_only_no_native_revision_history",
}
TRUST_FIELDS = {"source_id", "source_scope", "tenant_id", "subject_id", "category"}
MAX_DIRECTORY = 1024
VARIABLE = {"source_id", "source_scope", "tenant_id", "subject_id", "category",
            "records", "jsonl_bytes", "jsonl_sha256"}


def unique_json(data: bytes):
    def pairs(values):
        result = {}
        for key, value in values:
            if key in result:
                raise ValueError("duplicate JSON field")
            result[key] = value
        return result
    return json.loads(data.decode("utf-8"), object_pairs_hook=pairs)


def preflight_zip(stream) -> None:
    """Bound central directory allocations before Python's ZIP parser runs."""
    size = stream.seek(0, 2)
    if not 22 <= size <= MAX_BYTES + MAX_MANIFEST + 1024:
        raise ValueError("archive outside size limits")
    stream.seek(-22, 2)
    magic, disk, start_disk, on_disk, total, length, offset, comment = struct.unpack(
        "<4s4H2IH", stream.read(22)
    )
    if (magic != b"PK\x05\x06" or disk or start_disk or on_disk != 2 or total != 2
            or comment or not 92 <= length <= MAX_DIRECTORY or offset + length + 22 != size):
        raise ValueError("unsupported ZIP directory shape")
    stream.seek(offset)
    central = stream.read(length)
    at = 0
    for member in (b"records.jsonl", b"manifest.json"):
        if central[at:at+4] != b"PK\x01\x02" or at + 46 > len(central):
            raise ValueError("invalid central entry")
        n, extra, note, member_disk = struct.unpack_from("<4H", central, at + 28)
        local_offset = struct.unpack_from("<I", central, at + 42)[0]
        end = at + 46 + n
        if (extra or note or member_disk or local_offset >= offset
                or central[at+46:end] != member):
            raise ValueError("unexpected ZIP entry metadata")
        at = end
    if at != len(central):
        raise ValueError("unexpected ZIP directory data")


def read_small(path: Path, limit: int) -> bytes:
    with path.open("rb") as handle:
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise ValueError("verification input too large")
    return data


def verify_detached(manifest_bytes: bytes, signature: Path, signers: Path, principal: str) -> None:
    """Use only a verifier-supplied trust file and a domain-separated SSH signature."""
    if not IDENTIFIER.fullmatch(principal):
        raise ValueError("invalid trusted signer principal")
    signature_bytes = read_small(signature, 8192)
    signers_bytes = read_small(signers, 65_536)
    with tempfile.TemporaryDirectory() as tmp:
        scratch = Path(tmp)
        sig, trust = scratch / "signature", scratch / "allowed_signers"
        sig.write_bytes(signature_bytes)
        trust.write_bytes(signers_bytes)
        checked = subprocess.run(
            ["ssh-keygen", "-Y", "verify", "-f", str(trust), "-I", principal,
             "-n", "glorifier-memory-snapshot-v1", "-s", str(sig)],
            input=manifest_bytes, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=10, check=False,
        )
        if checked.returncode != 0:
            raise ValueError("manifest signature verification failed")


def _scan_snapshot(path: Path, expected_source: str | None = None, *,
                   expected: dict | None = None,
                   signing: tuple[Path, Path, str] | None = None,
                   on_record=None) -> dict:
    if signing is not None and expected is None:
        raise ValueError("signature verification requires independently trusted snapshot context")
    if expected is not None and (not isinstance(expected, dict) or set(expected) != TRUST_FIELDS
            or any(not isinstance(v, str) for v in expected.values())):
        raise ValueError("invalid trusted snapshot context")
    with path.open("rb") as stream:
        preflight_zip(stream)
        with ZipFile(stream) as archive:
            entries = archive.infolist()
            if [entry.filename for entry in entries] != ["records.jsonl", "manifest.json"]:
                raise ValueError("unexpected archive members")
            for entry, limit in zip(entries, (MAX_BYTES, MAX_MANIFEST)):
                member_type = stat.S_IFMT(entry.external_attr >> 16)
                if (entry.compress_type != ZIP_STORED or entry.flag_bits & 1
                        or member_type not in (0, stat.S_IFREG)
                        or not 0 <= entry.file_size <= limit or entry.compress_size != entry.file_size):
                    raise ValueError("unsupported archive member")
            manifest_bytes = archive.read(entries[1])
            manifest = unique_json(manifest_bytes)
            if (not isinstance(manifest, dict) or set(manifest) != FIXED.keys() | VARIABLE
                    or any(type(manifest[k]) is not type(v) or manifest[k] != v for k, v in FIXED.items())):
                raise ValueError("invalid manifest")
            for field in ("source_id", "tenant_id", "subject_id"):
                if not isinstance(manifest[field], str) or not IDENTIFIER.fullmatch(manifest[field]):
                    raise ValueError("invalid manifest identity")
            scope = manifest["source_scope"]
            category = manifest["category"]
            if (not isinstance(scope, str) or not 1 <= len(scope.encode("utf-8")) <= 128 or "\0" in scope
                    or not isinstance(category, str) or category not in CATEGORIES):
                raise ValueError("invalid scope or category")
            if expected_source is not None and manifest["source_id"] != expected_source:
                raise ValueError("source label mismatch")
            if expected is not None and any(manifest[k] != v for k, v in expected.items()):
                raise ValueError("trusted snapshot context mismatch")
            if signing is not None:
                verify_detached(manifest_bytes, *signing)
            size, count, previous = 0, 0, ""
            digest = hashlib.sha256()
            with archive.open(entries[0]) as records:
                while line := records.readline(MAX_JSONL_LINE_BYTES + 1):
                    size += len(line)
                    if size > MAX_BYTES or len(line) > MAX_JSONL_LINE_BYTES or not line.endswith(b"\n"):
                        raise ValueError("invalid record framing")
                    record = parse_memory_record(unique_json(line))
                    key = record["memoryKey"]
                    if (key <= previous or record["tenantId"] != manifest["tenant_id"]
                            or record["subjectId"] != manifest["subject_id"] or record["category"] != category
                            or record["version"] != 1):
                        raise ValueError("invalid record order or manifest binding")
                    previous = key
                    if on_record is not None:
                        on_record(record)
                    digest.update(line)
                    count += 1
            expected = manifest["jsonl_sha256"]
            if (type(manifest["records"]) is not int or manifest["records"] != count
                    or type(manifest["jsonl_bytes"]) is not int or manifest["jsonl_bytes"] != size
                    or not isinstance(expected, str) or not re.fullmatch(r"[a-f0-9]{64}", expected)
                    or expected != digest.hexdigest()):
                raise ValueError("snapshot integrity mismatch")
            return manifest


def verify_snapshot(path: Path, expected_source: str | None = None, *,
                    expected: dict | None = None,
                    signing: tuple[Path, Path, str] | None = None) -> dict:
    return _scan_snapshot(path, expected_source, expected=expected, signing=signing)


def plan_snapshot_import(path: Path, *, expected: dict,
                         signing: tuple[Path, Path, str], destination_rows) -> dict[str, int]:
    """Classify frozen v1 destination rows offline. Never authorize or apply writes."""
    if (not isinstance(signing, tuple) or len(signing) != 3
            or not all(isinstance(item, Path) for item in signing[:2])
            or not isinstance(signing[2], str) or not signing[2]):
        raise ValueError("planning requires detached signing inputs")
    if (not isinstance(expected, dict) or set(expected) != TRUST_FIELDS
            or any(not isinstance(value, str) for value in expected.values())):
        raise ValueError("invalid trusted snapshot context")
    context = dict(expected)
    destination = {}
    total_bytes = 0
    for count, value in enumerate(destination_rows, 1):
        if count > 10_000:
            raise ValueError("destination exceeds the row budget")
        row = parse_memory_record(value)
        key = row["memoryKey"]
        if (row["tenantId"] != context["tenant_id"] or row["subjectId"] != context["subject_id"]
                or key in destination):
            raise ValueError("destination rows are outside context or have duplicate keys")
        total_bytes += sum(len(field.encode("utf-8")) for field in row.values() if isinstance(field, str))
        if total_bytes > 8 * 1024 * 1024:
            raise ValueError("destination exceeds the byte budget")
        destination[key] = row

    summary = {"baseline_candidates": 0, "unchanged": 0, "conflicts": 0}

    def classify(record):
        current = destination.get(record["memoryKey"])
        if current is None:
            summary["baseline_candidates"] += 1
        elif current == record:
            summary["unchanged"] += 1
        else:
            # The native v1 snapshot is a baseline, not a newer revision.
            summary["conflicts"] += 1

    # The same open archive is scanned once. No plan is returned until its
    # signature, scoped records, counts and digest have all been accepted.
    _scan_snapshot(path, expected=context, signing=signing, on_record=classify)
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--expect-source")
    parser.add_argument("--expect-config", type=Path)
    parser.add_argument("--signature", type=Path)
    parser.add_argument("--allowed-signers", type=Path)
    parser.add_argument("--signer")
    args = parser.parse_args()
    options = (args.signature, args.allowed_signers, args.signer)
    if any(options) and (not all(options) or args.expect_config is None):
        parser.error("signature verification requires all signing options and trusted context")
    try:
        context = unique_json(read_small(args.expect_config, 4096)) if args.expect_config else None
        if args.expect_config and not isinstance(context, dict):
            raise ValueError("invalid trusted context")
        result = verify_snapshot(args.archive, args.expect_source, expected=context,
                                 signing=options if all(options) else None)
    except (BadZipFile, OSError, ValueError, RuntimeError, RecursionError, subprocess.TimeoutExpired) as exc:
        raise SystemExit(f"Snapshot verification failed ({type(exc).__name__}).") from None
    label = "VERIFIED SIGNATURE AND INTEGRITY" if all(options) else "VERIFIED INTEGRITY ONLY"
    print(f"{label}: {result['records']} records; SHA-256 {result['jsonl_sha256']}")
