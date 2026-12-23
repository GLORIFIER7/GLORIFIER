"""Private native SQLite preservation lane, not memory-v1 or write authorization.

UTF-8 JSON Lines, each line an array beginning with "native-sqlite-row-v1",
then the six original TEXT columns in NATIVE_COLUMNS order. Lines are sorted
by binary key and must belong to one explicitly supplied scope. Original
timestamps are opaque. Consumers must not apply partial streams or treat
successful decoding as proof of integrity or provenance.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import BinaryIO, Iterator

from export_native_memory import MAX_SNAPSHOT_BYTES, NATIVE_COLUMNS, open_snapshot

TAG = "native-sqlite-row-v1"
# Bounds match the existing C writer for the first four fields. Timestamps
# are preserved verbatim within a separate limit, not normalized.
FIELD_LIMITS = (128, 255, 65536, 1024, 128, 128)
MAX_LINE_BYTES = 400 * 1024
MAX_ROWS = 100_000


def field_bytes(field: str, limit: int) -> bytes:
    if not isinstance(field, str) or not field or "\0" in field or len(field) > limit:
        raise ValueError("invalid native TEXT field")
    value = field.encode("utf-8", errors="strict")
    if len(value) > limit:
        raise ValueError("native TEXT field exceeds its byte limit")
    return value


def encode_row(row: tuple[str, ...]) -> bytes:
    if len(row) != len(FIELD_LIMITS):
        raise ValueError("invalid native row length")
    for field, limit in zip(row, FIELD_LIMITS, strict=True):
        field_bytes(field, limit)
    encoded = (json.dumps([TAG, *row], ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    if len(encoded) > MAX_LINE_BYTES:
        raise ValueError("native row exceeds the wire budget")
    return encoded


def read_rows(stream: BinaryIO, scope: str) -> Iterator[tuple[str, ...]]:
    """Decode one private scope; complete validation requires reaching EOF."""
    field_bytes(scope, FIELD_LIMITS[0])
    previous = b""
    total = 0
    for count in range(1, MAX_ROWS + 2):
        line = stream.readline(MAX_LINE_BYTES + 1)
        if not line:
            return
        total += len(line)
        if len(line) > MAX_LINE_BYTES or total > MAX_SNAPSHOT_BYTES or count > MAX_ROWS:
            raise ValueError("native interchange exceeds its budget")
        try:
            row = json.loads(line.decode("utf-8", errors="strict"))
        except (ValueError, RecursionError) as exc:
            raise ValueError("invalid native interchange JSON") from exc
        if not isinstance(row, list) or len(row) != 7 or row[0] != TAG or row[1] != scope:
            raise ValueError("invalid native row tag, length, or scope")
        fields = tuple(row[1:])
        if encode_row(fields) != line:
            raise ValueError("noncanonical native interchange line")
        key = fields[1].encode("utf-8")
        if key <= previous:
            raise ValueError("native keys must be unique and ordered")
        previous = key
        yield fields


def source_rows(database: Path, scope: str) -> Iterator[bytes]:
    """Stream exactly one validated SQLite scope without changing the database."""
    field_bytes(scope, FIELD_LIMITS[0])
    select = ", ".join(
        f"CASE WHEN typeof({name}) = 'text' AND length(CAST({name} AS BLOB)) <= ? "
        f"THEN CAST({name} AS BLOB) END"
        for name in NATIVE_COLUMNS
    )
    total = 0
    previous = b""
    with open_snapshot(database) as connection:
        rows = connection.execute(
            f"SELECT {select} FROM main.memory_v1 WHERE scope COLLATE BINARY = ? "
            "ORDER BY memory_key COLLATE BINARY LIMIT ?",
            (*FIELD_LIMITS, scope, MAX_ROWS + 1),
        )
        for count, row in enumerate(rows, 1):
            if count > MAX_ROWS or not all(isinstance(field, bytes) for field in row):
                raise ValueError("unsupported native row or row budget exceeded")
            if row[0] != scope.encode("utf-8") or row[1] <= previous:
                raise ValueError("unexpected native scope or key order")
            previous = row[1]
            encoded = encode_row(tuple(field.decode("utf-8", errors="strict") for field in row))
            total += len(encoded)
            if total > MAX_SNAPSHOT_BYTES:
                raise ValueError("native interchange exceeds the total byte budget")
            yield encoded
