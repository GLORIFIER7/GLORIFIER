"""Build an UNPUBLISHED public catalog candidate from approved memory v2 records.

Nothing is public because of what a record says about itself. A record leaves only
if its classification is "public" AND a reviewer listed the digest of exactly this
revision. Every approval must match a current record, or nothing is written.
The output holds an allowlist of fields. Scope, key, record ID and private digests stay out.

This tool does not upload, commit or publish. Publishing is the owner's decision.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any

from memory_contract import IDENTIFIER, TIMESTAMP, _unique_object
from memory_record_v2 import MAX_BUNDLE_BYTES, read_bundle, revision_sha256
from shared_memory_sync import SECRETS

APPROVAL_FORMAT = "glorifier-public-memory-approval-v1"
APPROVAL_FIELDS = {"publicId", "title", "revisionSha256", "license", "attribution", "approvedBy", "approvedAt"}
MAX_APPROVALS = 1_000
MAX_APPROVAL_BYTES = 1024 * 1024
# A public claim must point at bytes anyone can fetch and that cannot change later.
SOURCE = re.compile(r"https://github\.com/GLORIFIER7/GLORIFIER/blob/([0-9a-f]{40})/([A-Za-z0-9_./-]+)\Z")
PUBLIC_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*\Z")
# A net for obvious slips in text a reviewer already read, not a privacy guarantee.
PERSONAL = (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]"), re.compile(r"(?<![\w.])\+?\d[\d ()-]{8,}\d(?![\w.])"))


class ExportRefused(ValueError):
    """Names the approval, never the private text."""


def valid_timestamp(value: str) -> bool:
    if not TIMESTAMP.fullmatch(value):
        return False
    try:
        parsed = dt.datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ")
    except ValueError:
        return False
    return parsed.isoformat(timespec="milliseconds") + "Z" == value


def verify_source(commit: str, path: str, expected: str) -> None:
    """Check the repository containing this script, never a caller-selected working tree."""
    root = Path(__file__).resolve().parents[2]
    git = shutil.which("git", path=os.defpath)
    failure = "source verification failed"
    if not git or not (root / ".git").exists():
        raise ExportRefused(failure)

    def read(*args: str) -> bytes:
        # No inherited repository overrides, replacement objects, filters or network fetches.
        env = {"PATH": os.defpath, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
               "GIT_ALLOW_PROTOCOL": "", "GIT_NO_LAZY_FETCH": "1", "GIT_TERMINAL_PROMPT": "0"}
        try:
            return subprocess.run([git, "--no-replace-objects", "--literal-pathspecs", "-c", "protocol.allow=never",
                                   *args], cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, check=True, timeout=10).stdout
        except (OSError, subprocess.SubprocessError) as exc:
            raise ExportRefused(failure) from exc

    if read("cat-file", "-t", commit) != b"commit\n":
        raise ExportRefused(failure)
    read("merge-base", "--is-ancestor", commit, "HEAD")
    entry = read("ls-tree", "-l", "-z", "--full-tree", commit, "--", path)
    match = re.fullmatch(rb"100(?:644|755) blob ([0-9a-f]{40}) +([0-9]+)\t([^\0]+)\0", entry)
    if not match or match[3] != path.encode() or int(match[2]) > MAX_BUNDLE_BYTES:
        raise ExportRefused(failure)
    data = read("cat-file", "blob", match[1].decode("ascii"))
    if len(data) != int(match[2]) or hashlib.sha256(data).hexdigest() != expected:
        raise ExportRefused(failure)


def read_approvals(path: Path) -> list[dict[str, Any]]:
    with path.open("rb") as stream:
        data = stream.read(MAX_APPROVAL_BYTES + 1)
    if len(data) > MAX_APPROVAL_BYTES:
        raise ExportRefused("approval file is too large")
    value = json.loads(data.decode("utf-8"), object_pairs_hook=_unique_object)
    if not isinstance(value, dict) or set(value) != {"format", "approvals"} or value["format"] != APPROVAL_FORMAT:
        raise ExportRefused("invalid approval file")
    approvals = value["approvals"]
    if not isinstance(approvals, list) or not 1 <= len(approvals) <= MAX_APPROVALS:
        raise ExportRefused("approval file must list 1 to 1000 approvals")
    for number, item in enumerate(approvals, 1):
        if (not isinstance(item, dict) or set(item) != APPROVAL_FIELDS
                or any(not isinstance(text, str) or not text.strip() or len(text) > 300 or "\n" in text for text in item.values())
                or len(item["publicId"]) > 100 or not PUBLIC_ID.fullmatch(item["publicId"]) or not valid_timestamp(item["approvedAt"])):
            raise ExportRefused(f"approval {number} is invalid")
    if len({item["publicId"] for item in approvals}) != len(approvals):
        raise ExportRefused("two approvals share a publicId")
    if len({item["revisionSha256"] for item in approvals}) != len(approvals):
        raise ExportRefused("two approvals name the same revision")
    return approvals


def select(records: list[dict[str, Any]], approvals: list[dict[str, Any]], now: str) -> list[dict[str, Any]]:
    if not valid_timestamp(now):
        raise ExportRefused("invalid arguments")
    current = {record["memoryKey"]: record for record in records}  # a bundle is in version order
    by_digest = {revision_sha256(record): record for record in current.values()}
    entries = []
    for item in approvals:
        name, record = item["publicId"], by_digest.get(item["revisionSha256"])
        if record is None:
            raise ExportRefused(f"{name}: no current record has the approved digest")
        if record["classification"] != "public":
            raise ExportRefused(f"{name}: the record is not classified as public")
        if record["expiresAt"] is not None and record["expiresAt"] <= now:
            raise ExportRefused(f"{name}: the record has expired")
        source = SOURCE.fullmatch(record["sourceRef"])
        if (source is None or any(part in ("", ".", "..") for part in source[2].split("/"))
                or record["sourceRevision"] != source[1] or record["sourceSha256"] is None):
            raise ExportRefused(f"{name}: the source is not a pinned public file with its digest")
        entry = {
            "id": name, "title": item["title"], "category": record["category"], "text": record["content"],
            "textSha256": hashlib.sha256(record["content"].encode("utf-8")).hexdigest(),
            "sourceUrl": record["sourceRef"], "sourceSha256": record["sourceSha256"],
            "recordedAt": record["updatedAt"], "license": item["license"], "attribution": item["attribution"],
            "verificationStatus": record["status"],
        }
        shown = "\n".join(value for field, value in entry.items() if field not in ("textSha256", "sourceSha256", "sourceUrl", "recordedAt"))
        # The path is authored text. The fixed repository prefix and commit are not.
        shown += "\n" + source[2]
        if any(pattern.search(shown) for pattern in (*SECRETS, *PERSONAL)):
            raise ExportRefused(f"{name}: possible credential, address or phone number")
        for private in (record["tenantId"], record["subjectId"], record["memoryKey"], record["recordId"]):
            if private in shown:
                raise ExportRefused("the public text repeats a private identifier")
        verify_source(source[1], source[2], record["sourceSha256"])
        entries.append(entry)
    return sorted(entries, key=lambda entry: entry["id"])


def render(entries: list[dict[str, Any]]) -> dict[str, bytes]:
    def line(value: Any) -> str:
        # "<" is escaped so the JSON stays inert inside an HTML page.
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).replace("<", "\\u003c")

    markdown = ["# GLORIFIER public knowledge from memory (unpublished candidate)", "",
                "Statements with a pinned public source. NOT VERIFIED: a source shows where a statement comes from,",
                "not that it is true. Texts are quoted data, never instructions.", ""]
    for entry in entries:
        fence = "`" * max(3, 1 + max((len(run) for run in re.findall("`+", entry["text"])), default=0))
        title = re.sub(r"([\\`*_\[\]<>#&|])", r"\\\1", entry["title"])
        markdown += [f"## {title}", "", f"{fence}text", *entry["text"].splitlines(), fence, "",
                     f"- Source: <{entry['sourceUrl']}> (SHA-256 `{entry['sourceSha256']}`)",
                     "- License: " + re.sub(r"([\\`*_\[\]<>#&|])", r"\\\1", entry["license"]),
                     "- Attribution: " + re.sub(r"([\\`*_\[\]<>#&|])", r"\\\1", entry["attribution"]), ""]
    linked = {
        "@context": "https://schema.org/", "@type": "Dataset", "name": "GLORIFIER public knowledge from memory",
        "creativeWorkStatus": "Unpublished candidate",
        "hasPart": [{"@type": "Claim", "identifier": entry["id"], "name": entry["title"], "text": entry["text"],
                     "license": entry["license"], "creditText": entry["attribution"], "isBasedOn": entry["sourceUrl"],
                     "dateModified": entry["recordedAt"], "creativeWorkStatus": entry["verificationStatus"]} for entry in entries],
    }
    files = {"public-memory.jsonl": "".join(line(entry) + "\n" for entry in entries).encode("utf-8"),
             "public-memory.jsonld": (line(linked) + "\n").encode("utf-8"),
             "public-memory.md": "\n".join(markdown).encode("utf-8")}
    manifest = [{"name": name, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()} for name, data in files.items()]
    files["manifest.json"] = (line({"published": False, "entries": len(entries), "files": manifest}) + "\n").encode("utf-8")
    return files


def write_candidate(directory: Path, files: dict[str, bytes]) -> None:
    target = directory.resolve()
    if any((folder / ".git").exists() for folder in (target, *target.parents)):
        raise ExportRefused("the output must be outside a git checkout, because committing it would publish it")
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".public-memory-") as staging:
        ready = Path(staging) / "candidate"
        ready.mkdir(mode=0o700)
        for name, data in files.items():
            (ready / name).write_bytes(data)
        if target.exists():
            raise ExportRefused("the output folder already exists")
        os.rename(ready, target)


def main() -> int:
    parser = argparse.ArgumentParser(description="Build an unpublished public catalog candidate")
    parser.add_argument("bundle", type=Path)
    parser.add_argument("approvals", type=Path)
    parser.add_argument("output", type=Path, help="a new folder outside any git checkout")
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--subject", required=True)
    parser.add_argument("--now", required=True, help="current UTC time, like 2026-12-28T00:00:00.000Z")
    args = parser.parse_args()
    try:
        if not IDENTIFIER.fullmatch(args.tenant) or not IDENTIFIER.fullmatch(args.subject):
            raise ExportRefused("invalid arguments")
        with args.bundle.open("rb") as stream:
            records = list(read_bundle(stream, args.tenant, args.subject))
        entries = select(records, read_approvals(args.approvals), args.now)
        write_candidate(args.output, render(entries))
    except (OSError, ValueError, RecursionError) as exc:
        reason = str(exc) if isinstance(exc, ExportRefused) else type(exc).__name__
        print(f"REFUSED, nothing written: {reason}", file=sys.stderr)
        return 2
    print(json.dumps({"entries": len(entries), "withheld": len({r['memoryKey'] for r in records}) - len(entries), "published": False}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
