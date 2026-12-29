"""Runtime integration checks for migrations applied to a disposable PostgreSQL database."""
from __future__ import annotations

import json
import os
import sys
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import psycopg
from psycopg import Error


DATABASE_URL = os.environ.get("GLORIFIER_TEST_DATABASE_URL")
if not DATABASE_URL:
    raise RuntimeError("Required environment variable GLORIFIER_TEST_DATABASE_URL is not set")


def rejected(connection, statement: str, params: tuple) -> None:
    try:
        connection.execute(statement, params)
    except Error:
        return
    raise AssertionError("Expected database constraint to reject invalid data")


def check_task_run_repository() -> None:
    """Write through the repository, and require it to give up while the table stays locked."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from app.database import task_runs

    # The disposable database has no certificate; every other option stays in force.
    options = {
        name: value for name, value in task_runs.neon_connection_options().items()
        if name not in {"sslmode", "sslrootcert", "channel_binding"}
    }
    record = {"action_class": "integration_test", "status": "VERIFIED", "evidence": ["check:ok"]}
    with patch.object(task_runs, "neon_connection_options", lambda _timeout=3: options):
        repository = task_runs.TaskRunRepository(DATABASE_URL)
        request_id = str(uuid4())
        repository.record(request_id=request_id, **record)
        with psycopg.connect(DATABASE_URL) as conn:
            stored = conn.execute(
                "SELECT count(*) FROM glorifier.task_runs WHERE request_id = %s", (request_id,)
            ).fetchone()
            assert stored == (1,), "The repository must store its record"
            conn.execute("LOCK TABLE glorifier.task_runs IN ACCESS EXCLUSIVE MODE")
            for attempt in (
                lambda: repository.record(request_id=str(uuid4()), **record),
                repository.delete_expired,
            ):
                started = time.monotonic()
                try:
                    attempt()
                except RuntimeError:
                    pass
                else:
                    raise AssertionError("A locked table must fail the statement")
                assert time.monotonic() - started < 15, "The statement must give up in time"
        expired = datetime.now(UTC) + timedelta(days=31)
        assert repository.delete_expired(now=expired) >= 1, "Cleanup must remove the record"


def main() -> None:
    now = datetime.now(UTC)
    request_id = str(uuid4())
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn:
        conn.execute(
            """INSERT INTO glorifier.task_runs
               (request_id, action_class, status, evidence, created_at, expires_at)
               VALUES (%s, 'integration_test', 'VERIFIED', '[]'::jsonb, %s, %s)""",
            (request_id, now, now + timedelta(days=1)),
        )
        conn.execute("DELETE FROM glorifier.task_runs WHERE request_id = %s", (request_id,))

        base = (
            str(uuid4()), "integration_test", "VERIFIED", "[]",
            now, now + timedelta(days=1),
        )
        insert_task = """INSERT INTO glorifier.task_runs
            (request_id, action_class, status, evidence, created_at, expires_at)
            VALUES (%s, %s, %s, %s::jsonb, %s, %s)"""
        rejected(conn, insert_task, (str(uuid4()), "Bad Action", base[2], base[3], base[4], base[5]))
        rejected(conn, insert_task, (str(uuid4()), base[1], "success", base[3], base[4], base[5]))
        rejected(
            conn, insert_task,
            (str(uuid4()), base[1], base[2], json.dumps(["x"] * 21), base[4], base[5]),
        )
        rejected(
            conn, insert_task,
            (str(uuid4()), base[1], base[2], "[]", base[4], base[4] + timedelta(days=31)),
        )

        conn.execute(
            """INSERT INTO glorifier.audit_events
               (request_id, event_type, status, action_class, evidence, details)
               VALUES (%s, 'task_received', 'VERIFIED', 'integration_test', '[]'::jsonb, '{}'::jsonb)""",
            (str(uuid4()),),
        )
        rejected(
            conn,
            """INSERT INTO glorifier.audit_events
               (request_id, event_type, status, action_class, evidence, details)
               VALUES (%s, 'unknown_event', 'VERIFIED', 'integration_test', '[]'::jsonb, '{}'::jsonb)""",
            (str(uuid4()),),
        )
        rejected(
            conn,
            """INSERT INTO glorifier.audit_events
               (request_id, event_type, status, action_class, evidence, details)
               VALUES (%s, 'task_received', 'VERIFIED', 'integration_test', '{}'::jsonb, '{}'::jsonb)""",
            (str(uuid4()),),
        )

        rls = conn.execute(
            """SELECT c.relrowsecurity FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'glorifier' AND c.relname = 'audit_events'"""
        ).fetchone()
        assert rls == (True,), "Supabase audit table must have RLS enabled"

        grants = conn.execute(
            """SELECT
                 has_schema_privilege('service_role', 'glorifier', 'USAGE'),
                 has_table_privilege('service_role', 'glorifier.audit_events', 'INSERT'),
                 has_table_privilege('service_role', 'glorifier.audit_events', 'SELECT'),
                 has_table_privilege('service_role', 'glorifier.audit_events', 'UPDATE'),
                 has_table_privilege('service_role', 'glorifier.audit_events', 'DELETE'),
                 has_table_privilege('service_role', 'glorifier.audit_events', 'TRUNCATE')"""
        ).fetchone()
        assert grants == (True, True, False, False, False, False), f"Unexpected service_role grants: {grants}"

    check_task_run_repository()
    print("Disposable PostgreSQL migration integration checks passed.")


if __name__ == "__main__":
    main()
