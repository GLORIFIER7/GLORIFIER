"""Opt-in SQLite revision primitive for an isolated, exclusive-writer store.

The caller must enforce GEAS authorization, exclusive writer ownership and
retention before use. Not a migration, public API, or substitute for GEAS.
The first saved revision preserves the observed baseline, not lost history.
"""

from contextlib import closing, contextmanager
from hashlib import sha256
from hmac import compare_digest
from pathlib import Path
import re
import sqlite3

from export_native_memory import NATIVE_COLUMNS, validate_schema
from native_interchange import FIELD_LIMITS, encode_row, field_bytes

SCHEMA = """CREATE TABLE native_memory_revisions (
    scope TEXT COLLATE BINARY NOT NULL,
    memory_key TEXT COLLATE BINARY NOT NULL,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 1000),
    prior_record BLOB NOT NULL,
    successor_sha256 TEXT NOT NULL CHECK (length(successor_sha256) = 64),
    PRIMARY KEY (scope, memory_key, revision)
) WITHOUT ROWID"""
MAX_REVISIONS = 1_000
SHA256 = re.compile(r"[a-f0-9]{64}\Z")


class RevisionConflict(ValueError):
    pass


@contextmanager
def transaction(path: Path):
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=rw", uri=True,
                                 timeout=2, isolation_level=None)) as conn:
        conn.execute("PRAGMA trusted_schema=OFF")
        conn.execute("PRAGMA synchronous=FULL")
        conn.execute("BEGIN IMMEDIATE")
        try:
            validate_schema(conn)
            if conn.execute("SELECT 1 FROM main.sqlite_schema WHERE type='trigger' "
                            "AND tbl_name IN ('memory_v1','native_memory_revisions') LIMIT 1").fetchone():
                raise ValueError("revision transaction requires trigger-free tables")
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise


def assert_history_schema(conn, *, create=False):
    row = conn.execute("SELECT sql FROM main.sqlite_schema WHERE name='native_memory_revisions'").fetchone()
    if row is None and create:
        conn.execute(SCHEMA)
    elif row != (SCHEMA,):
        raise ValueError("unsupported native revision table")


def initialize(path: Path) -> None:
    """Explicitly create the empty companion table in an existing database."""
    with transaction(path) as conn:
        assert_history_schema(conn, create=True)


def fingerprint(row: tuple[str, ...]) -> str:
    return sha256(encode_row(row)).hexdigest()


def current_row(conn, scope, key):
    select = ", ".join(
        f"CASE WHEN typeof({name}) = 'text' AND length(CAST({name} AS BLOB)) <= ? "
        f"THEN CAST({name} AS BLOB) END" for name in NATIVE_COLUMNS)
    row = conn.execute(f"SELECT {select} FROM main.memory_v1 "
                       "WHERE scope COLLATE BINARY=? AND memory_key COLLATE BINARY=?",
                       (*FIELD_LIMITS, scope, key)).fetchone()
    if row is None or not all(isinstance(value, bytes) for value in row):
        raise RevisionConflict("missing or unsupported active record")
    return tuple(value.decode("utf-8", errors="strict") for value in row)


def replace(path: Path, scope: str, key: str, expected_revision: int, expected_digest: str,
            new_value: str, new_source: str, updated_at: str) -> str:
    """Store one prior version and update the active row in a single transaction."""
    field_bytes(scope, FIELD_LIMITS[0])
    field_bytes(key, FIELD_LIMITS[1])
    if (type(expected_revision) is not int or not 0 <= expected_revision < MAX_REVISIONS
            or not isinstance(expected_digest, str) or not SHA256.fullmatch(expected_digest)):
        raise ValueError("invalid revision precondition")
    with transaction(path) as conn:
        assert_history_schema(conn)
        prior = current_row(conn, scope, key)
        current_digest = fingerprint(prior)
        if not compare_digest(current_digest, expected_digest):
            raise RevisionConflict("active record changed")
        chain = conn.execute(
            "SELECT revision, successor_sha256 FROM main.native_memory_revisions "
            "WHERE scope=? AND memory_key=? ORDER BY revision DESC LIMIT 1", (scope, key)
        ).fetchone()
        if (chain is None and expected_revision != 0) or (
                chain is not None and chain != (expected_revision, current_digest)):
            raise RevisionConflict("revision chain no longer matches active record")
        successor = (*prior[:2], new_value, new_source, prior[4], updated_at)
        digest = fingerprint(successor)
        if compare_digest(digest, current_digest):
            return current_digest
        conn.execute("INSERT INTO main.native_memory_revisions VALUES (?, ?, ?, ?, ?)",
                     (scope, key, expected_revision + 1, encode_row(prior), digest))
        changed = conn.execute("UPDATE main.memory_v1 SET value=?, source=?, updated_at=? "
                               "WHERE scope COLLATE BINARY=? AND memory_key COLLATE BINARY=?",
                               (new_value, new_source, updated_at, scope, key))
        if changed.rowcount != 1 or current_row(conn, scope, key) != successor:
            raise RevisionConflict("active revision write was not verified")
        return digest
