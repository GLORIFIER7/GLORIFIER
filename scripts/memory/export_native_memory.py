"""Map one explicitly selected native SQLite scope to private memory-v1 JSONL."""
from __future__ import annotations

import argparse
from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
from zipfile import ZIP_STORED, ZipFile

from memory_contract import CATEGORIES, IDENTIFIER, MAX_JSONL_LINE_BYTES, parse_memory_record

MAX_RECORDS = 1000


NATIVE_COLUMNS = ("scope", "memory_key", "value", "source", "created_at", "updated_at")
MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024
MAPPING = "native-sqlite-v1-to-memory-v1/binary-utf8/v1"


class SnapshotDurabilityUnknown(OSError):
    """The complete artifact may be visible but directory sync failed."""


def validate_schema(connection: sqlite3.Connection) -> None:
    if connection.execute("PRAGMA main.encoding").fetchone() != ("UTF-8",):
        raise ValueError("unsupported native database encoding")
    if connection.execute("PRAGMA main.user_version").fetchone() != (1,):
        raise ValueError("unsupported native memory schema version")
    tables = connection.execute("PRAGMA main.table_list('memory_v1')").fetchall()
    if tables != [("main", "memory_v1", "table", 6, 1, 0)]:
        raise ValueError("expected a six-column native WITHOUT ROWID table")
    columns = connection.execute("PRAGMA main.table_xinfo('memory_v1')").fetchall()
    expected = [(i, name, "TEXT", 1, None, i + 1 if i < 2 else 0, 0)
                for i, name in enumerate(NATIVE_COLUMNS)]
    if columns != expected:
        raise ValueError("invalid native columns or primary key")
    keys = connection.execute("PRAGMA main.index_list('memory_v1')").fetchall()
    if len(keys) != 1 or keys[0][2:] != (1, "pk", 0):
        raise ValueError("invalid native key index")
    index = keys[0][1]
    key_columns = connection.execute(
        "SELECT name, desc, coll FROM pragma_index_xinfo(?, 'main') WHERE key=1 ORDER BY seqno",
        (index,),
    ).fetchall()
    if key_columns != [("scope", 0, "BINARY"), ("memory_key", 0, "BINARY")]:
        raise ValueError("invalid native key ordering")


@contextmanager
def open_snapshot(database: Path):
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as connection:
        connection.execute("PRAGMA trusted_schema=OFF")
        connection.execute("PRAGMA query_only=ON")
        connection.execute("BEGIN")
        validate_schema(connection)
        yield connection


def mapped_lines(connection: sqlite3.Connection, scope: str, tenant: str,
                 subject: str, category: str, page_size: int = MAX_RECORDS):
    if not scope or len(scope.encode("utf-8")) > 128 or "\0" in scope:
        raise ValueError("invalid native scope")
    # Validate operator mapping even when no rows match.
    parse_memory_record(dict(
        tenantId=tenant, subjectId=subject, memoryKey="validation", category=category,
        content="validation", sourceRef="validation", status="NOT VERIFIED",
        version=1, createdAt="2000-01-01T00:00:00.000Z", updatedAt="2000-01-01T00:00:00.000Z",
    ))
    if not 1 <= page_size <= MAX_RECORDS:
        raise ValueError("invalid page size")
    cursor = ""
    while True:
        sql = """SELECT
                CASE WHEN typeof(memory_key) = 'text' AND length(CAST(memory_key AS BLOB)) <= 128 THEN memory_key END,
                CASE WHEN typeof(value) = 'text' AND length(CAST(value AS BLOB)) <= 8192 THEN value END,
                CASE WHEN typeof(source) = 'text' AND length(CAST(source AS BLOB)) <= 1024 THEN source END,
                CASE WHEN typeof(created_at) = 'text' AND length(CAST(created_at AS BLOB)) = 24 THEN created_at END,
                CASE WHEN typeof(updated_at) = 'text' AND length(CAST(updated_at AS BLOB)) = 24 THEN updated_at END
            FROM main.memory_v1 WHERE scope COLLATE BINARY = ?"""
        params = (scope,)
        if cursor:
            sql += " AND memory_key COLLATE BINARY > ?"
            params += (cursor,)
        rows = connection.execute(sql + " ORDER BY memory_key COLLATE BINARY LIMIT ?", (*params, page_size))
        batch_size = 0
        for key, value, source, created, updated in rows:
            record = parse_memory_record(dict(
                tenantId=tenant, subjectId=subject, memoryKey=key, category=category,
                content=value, sourceRef=source, status="NOT VERIFIED",
                version=1, createdAt=created, updatedAt=updated,
            ))
            cursor = key
            line = (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
            if len(line) > MAX_JSONL_LINE_BYTES:
                raise ValueError("memory record line exceeds 16 KiB")
            yield line
            batch_size += 1
        if batch_size < page_size:
            return


def export_scope(database: Path, scope: str, tenant: str, subject: str, category: str) -> bytes:
    lines = bytearray()
    with open_snapshot(database) as connection:
        for count, line in enumerate(mapped_lines(connection, scope, tenant, subject, category), 1):
            if count > MAX_RECORDS:
                raise ValueError("stdout export exceeds 1000 records; use --snapshot")
            lines.extend(line)
    return bytes(lines)


def publish_snapshot(database: Path, scope: str, tenant: str, subject: str, category: str,
                     destination: Path, page_size: int = MAX_RECORDS, *, source_id: str) -> dict:
    """Publish one private archive without overwriting another file."""
    if not IDENTIFIER.fullmatch(source_id):
        raise ValueError("invalid operator-assigned source ID")
    parent = destination.parent
    linked = False
    staged_identity = None
    try:
        with tempfile.NamedTemporaryFile(dir=parent, prefix=".memory-", suffix=".tmp") as staged:
            digest = hashlib.sha256()
            count = size = 0
            with open_snapshot(database) as connection, ZipFile(staged, "w", compression=ZIP_STORED) as archive:
                with archive.open("records.jsonl", "w") as records:
                    for line in mapped_lines(connection, scope, tenant, subject, category, page_size):
                        size += len(line)
                        if size > MAX_SNAPSHOT_BYTES:
                            raise ValueError("snapshot exceeds 64 MiB")
                        records.write(line)
                        digest.update(line)
                        count += 1
                manifest = {
                    "format": "glorifier-native-memory-snapshot-v1",
                    "record_contract": "glorifier-memory-v1",
                    "mapping": MAPPING,
                    "source_id": source_id,
                    "source_id_authority": "operator_asserted",
                    "source_schema_version": 1,
                    "source_scope": scope,
                    "tenant_id": tenant,
                    "subject_id": subject,
                    "category": category,
                    "records": count,
                    "jsonl_bytes": size,
                    "jsonl_sha256": digest.hexdigest(),
                    "version_semantics": "snapshot_baseline_only_no_native_revision_history",
                }
                archive.writestr("manifest.json", json.dumps(manifest, sort_keys=True) + "\n")
            info = os.fstat(staged.fileno())
            staged_identity = (info.st_dev, info.st_ino)
            staged.flush()
            os.fsync(staged.fileno())
            fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
                os.link(staged.name, destination)
                linked = True
                try:
                    os.fsync(fd)
                except OSError as exc:
                    raise SnapshotDurabilityUnknown(
                        "snapshot is visible but directory durability is unconfirmed"
                    ) from exc
            finally:
                os.close(fd)
    except (OSError, KeyboardInterrupt) as exc:
        if not linked and staged_identity is not None:
            try:
                target = destination.lstat()
                linked = (target.st_dev, target.st_ino) == staged_identity
            except FileNotFoundError:
                pass
            except OSError:
                # If the target cannot be inspected, avoid claiming nothing was published.
                raise SnapshotDurabilityUnknown("cannot verify destination after failure") from exc
        if linked and not isinstance(exc, SnapshotDurabilityUnknown):
            raise SnapshotDurabilityUnknown("post-publication failure; preserve and verify the file") from exc
        raise
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--scope", required=True)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--subject", required=True)
    parser.add_argument("--category", choices=sorted(CATEGORIES), required=True)
    parser.add_argument("--snapshot", type=Path, help="write a private archive with its SHA-256 manifest")
    parser.add_argument("--source-id", help="stable operator-assigned database ID; mandatory with --snapshot")
    args = parser.parse_args()
    if (args.snapshot is None) != (args.source_id is None):
        parser.error("--snapshot and --source-id must be supplied together")
    try:
        if args.snapshot is not None:
            publish_snapshot(args.database, args.scope, args.tenant, args.subject, args.category, args.snapshot, source_id=args.source_id)
            return
        data = export_scope(args.database, args.scope, args.tenant, args.subject, args.category)
    except SnapshotDurabilityUnknown:
        raise SystemExit("Snapshot not confirmed durable: a complete file may exist; verify it and do not overwrite.") from None
    except (OSError, sqlite3.Error, ValueError) as exc:
        # Avoid putting record contents or DB paths into logs.
        raise SystemExit(f"Native memory export refused ({type(exc).__name__}).") from None
    sys.stdout.buffer.write(data)


if __name__ == "__main__":
    main()
