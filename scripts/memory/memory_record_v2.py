"""GLORIFIER memory v2: one canonical line per record revision (stdlib only).

A v2 line is the v1 record plus a stable record ID, the source's revision and
digest, a classification, an expiry and the digest of the revision it replaces.
Only the canonical spelling is valid: sorted fields, no spaces, minimal escapes.
The same record is therefore the same bytes, and has the same SHA-256, in every
language. A digest shows that bytes are unchanged. It does not show that the text is
true, who wrote it, or that a reader may see it.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any, BinaryIO, Iterable, Iterator

from memory_contract import FIELDS as V1_FIELDS
from memory_contract import IDENTIFIER, MAX_JSONL_LINE_BYTES, _unique_object, parse_memory_record

FORMAT = "glorifier-memory-v2"
V2_ONLY = frozenset({"classification", "expiresAt", "format", "recordId", "sourceRevision",
                     "sourceSha256", "supersedesSha256"})
FIELDS = V1_FIELDS | V2_ONLY
# "unclassified" is what an upgraded v1 record gets. Only "public" may ever be proposed for release.
CLASSIFICATIONS = frozenset({"unclassified", "public", "internal", "confidential", "restricted"})
RECORD_ID = re.compile(r"mem_[0-9a-f]{32}\Z")
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
MAX_BUNDLE_LINES = 10_000
MAX_BUNDLE_BYTES = 64 * 1024 * 1024


def canonical(record: dict[str, Any]) -> bytes:
    return json.dumps(record, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def revision_sha256(record: dict[str, Any]) -> str:
    """Digest of the canonical line without its line feed."""
    return hashlib.sha256(canonical(record)).hexdigest()


def check_record(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != FIELDS or value["format"] != FORMAT:
        raise ValueError("invalid memory v2 fields")
    if type(value["version"]) is not int:
        raise ValueError("invalid version")
    parse_memory_record({field: value[field] for field in V1_FIELDS})
    if not isinstance(value["recordId"], str) or not RECORD_ID.fullmatch(value["recordId"]):
        raise ValueError("invalid recordId")
    if not isinstance(value["classification"], str) or value["classification"] not in CLASSIFICATIONS:
        raise ValueError("invalid classification")
    for field, pattern in (("sourceRevision", IDENTIFIER), ("sourceSha256", SHA256), ("supersedesSha256", SHA256)):
        if value[field] is not None and not (isinstance(value[field], str) and pattern.fullmatch(value[field])):
            raise ValueError(f"invalid {field}")
    if value["version"] == 1 and value["supersedesSha256"] is not None:
        raise ValueError("version 1 replaces nothing")
    if value["updatedAt"] < value["createdAt"]:
        raise ValueError("updatedAt precedes createdAt")
    if value["expiresAt"] is not None:
        # Same calendar rules as the other two; the fixed format makes text order time order.
        parse_memory_record({**{field: value[field] for field in V1_FIELDS}, "updatedAt": value["expiresAt"]})
        if value["expiresAt"] < value["createdAt"]:
            raise ValueError("expiresAt precedes createdAt")
    if len(canonical(value)) + 1 > MAX_JSONL_LINE_BYTES:
        raise ValueError("memory record line exceeds 16 KiB")
    return value


def parse_line(line: bytes) -> dict[str, Any]:
    """Accept exactly the canonical bytes, with or without the line feed."""
    body = line.removesuffix(b"\n")
    if len(body) + 1 > MAX_JSONL_LINE_BYTES:
        raise ValueError("memory record line exceeds 16 KiB")
    try:
        value = json.loads(body.decode("utf-8"))
    except (ValueError, RecursionError):
        raise ValueError("invalid memory v2 JSON") from None
    record = check_record(value)
    if canonical(record) != body:  # also refuses repeated fields, spaces and other escapes
        raise ValueError("memory v2 line is not canonical")
    return record


def upgraded_record_id(record: dict[str, Any]) -> str:
    """The ID a v1 record gets, equal for everyone who upgrades the same record."""
    name = "\0".join(("glorifier-memory-v1", record["tenantId"], record["subjectId"],
                      record["memoryKey"], record["createdAt"]))
    return "mem_" + hashlib.sha256(name.encode("utf-8")).hexdigest()[:32]


def upgrade_v1(value: Any) -> dict[str, Any]:
    """Carry a v1 record over without inventing what it never said."""
    record = parse_memory_record(value)
    return check_record({**record, "format": FORMAT, "recordId": upgraded_record_id(record),
                         "classification": "unclassified", "sourceRevision": None, "sourceSha256": None,
                         "supersedesSha256": None, "expiresAt": None})


def follows(previous: dict[str, Any], record: dict[str, Any]) -> bool:
    """True if record is the next revision of exactly this previous one."""
    return (record["recordId"] == previous["recordId"] and record["memoryKey"] == previous["memoryKey"]
            and record["version"] == previous["version"] + 1
            and record["createdAt"] == previous["createdAt"] and record["updatedAt"] >= previous["updatedAt"]
            and record["supersedesSha256"] == revision_sha256(previous))


def read_bundle(stream: BinaryIO, tenant: str, subject: str) -> Iterator[dict[str, Any]]:
    """Every revision of one scope, ordered by key then version. Valid only once exhausted."""
    for value in (tenant, subject):
        if not IDENTIFIER.fullmatch(value):
            raise ValueError("invalid bundle scope")
    previous: dict[str, Any] | None = None
    owners: set[str] = set()
    total = count = 0
    while line := stream.readline(MAX_JSONL_LINE_BYTES + 1):
        total, count = total + len(line), count + 1
        if count > MAX_BUNDLE_LINES or total > MAX_BUNDLE_BYTES:
            raise ValueError("memory bundle exceeds its budget")
        if not line.endswith(b"\n"):
            raise ValueError("oversized or truncated bundle line")
        record = parse_line(line)
        if (record["tenantId"], record["subjectId"]) != (tenant, subject):
            raise ValueError("bundle record outside the expected scope")
        if previous is not None and record["memoryKey"] == previous["memoryKey"]:
            if not follows(previous, record):
                raise ValueError("bundle revision does not follow the one before it")
        else:
            if previous is not None and record["memoryKey"] < previous["memoryKey"]:
                raise ValueError("bundle keys are not ordered")
            if record["recordId"] in owners:
                raise ValueError("one recordId is used for two keys")
            owners.add(record["recordId"])
        previous = record
        yield record


def dump_bundle(records: Iterable[dict[str, Any]]) -> bytes:
    ordered = sorted(records, key=lambda record: (record["memoryKey"], record["version"]))
    return b"".join(canonical(check_record(record)) + b"\n" for record in ordered)


def summarize(path: Path, tenant: str, subject: str) -> dict[str, Any]:
    digest = hashlib.sha256()
    revisions, keys = 0, set()
    with path.open("rb") as stream:
        for record in read_bundle(stream, tenant, subject):
            digest.update(canonical(record) + b"\n")
            revisions += 1
            keys.add(record["memoryKey"])
    return {"revisions": revisions, "records": len(keys), "sha256": digest.hexdigest()}


def main() -> int:
    parser = argparse.ArgumentParser(description="Check a memory v2 bundle, or upgrade a v1 export to one")
    parser.add_argument("command", choices=("verify", "upgrade"))
    parser.add_argument("file", type=Path)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--subject", required=True)
    parser.add_argument("--expect-sha256", help="a digest recorded elsewhere; detects a replaced bundle")
    args = parser.parse_args()
    try:
        if args.command == "verify":
            result = summarize(args.file, args.tenant, args.subject)
            if args.expect_sha256 is not None and args.expect_sha256 != result["sha256"]:
                raise ValueError("bundle differs from the expected digest")
            print(json.dumps(result))
            return 0
        records = []
        with args.file.open("rb") as stream:
            while line := stream.readline(MAX_JSONL_LINE_BYTES + 1):
                if len(line) > MAX_JSONL_LINE_BYTES or len(records) >= MAX_BUNDLE_LINES:
                    raise ValueError("memory v1 export exceeds its budget")
                if line.strip(b" \t\r\n"):
                    records.append(upgrade_v1(json.loads(line.decode("utf-8"), object_pairs_hook=_unique_object)))
        if any((r["tenantId"], r["subjectId"]) != (args.tenant, args.subject) for r in records):
            raise ValueError("record outside the expected scope")
        if len({r["memoryKey"] for r in records}) != len(records):
            raise ValueError("repeated memoryKey")
        sys.stdout.buffer.write(dump_bundle(records))
        return 0
    except (OSError, ValueError, RecursionError) as exc:
        print(f"REJECTED: {exc if isinstance(exc, ValueError) else type(exc).__name__}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
