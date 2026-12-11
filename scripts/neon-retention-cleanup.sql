-- Owner-run retention cleanup for the GLORIFIER Postgres (Neon) database.
-- Deletes all but the newest :keep_rows rows of two history tables whose older
-- rows no code reads: the app only ever selects the newest row of each
-- (geas-architecture-scientist.ts and integration-control-plane.ts).
-- It touches no other table and prints nothing but the outcome.
-- Expects psql variable keep_rows (1 to 1000).
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\pset footer off

SELECT (:keep_rows BETWEEN 1 AND 1000) AS keep_rows_ok \gset
\if :keep_rows_ok
\else
  \echo 'keep_rows must be between 1 and 1000. Nothing was deleted.'
  SELECT 'keep_rows out of range'::int;
\endif

BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '10min';

DELETE FROM public.geas_architecture_scans
WHERE scan_id NOT IN (
  SELECT scan_id FROM public.geas_architecture_scans
  ORDER BY started_at DESC, scan_id DESC
  LIMIT :keep_rows
);

DELETE FROM public.integration_control_snapshots
WHERE id NOT IN (
  SELECT id FROM public.integration_control_snapshots
  ORDER BY synchronized_at DESC, id DESC
  LIMIT :keep_rows
);

COMMIT;

SELECT 'Deleted older rows; kept the newest ' || :keep_rows || ' in each table.';
