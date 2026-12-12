-- Read-only row counts and sizes for the Neon retention cleanup.
-- Runs inside a READ ONLY transaction that is rolled back. It prints counts and
-- sizes only, never row contents, because the job log of this public repo is public.
-- Expects psql variables: keep_rows (newest rows kept per table) and heading.
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\pset footer off

BEGIN TRANSACTION READ ONLY;

SELECT '### ' || :'heading';
SELECT '';
SELECT 'Database size (logical, current branch): **' || pg_size_pretty(pg_database_size(current_database())) || '**';
SELECT '';
SELECT '| Table | Rows | Rows older than the newest ' || :keep_rows || ' | Total size |';
SELECT '| --- | --- | --- | --- |';
SELECT format('| public.geas_architecture_scans | %s | %s | %s |',
              count(*),
              greatest(count(*) - :keep_rows, 0),
              pg_size_pretty(pg_total_relation_size('public.geas_architecture_scans')))
FROM public.geas_architecture_scans;
SELECT format('| public.integration_control_snapshots | %s | %s | %s |',
              count(*),
              greatest(count(*) - :keep_rows, 0),
              pg_size_pretty(pg_total_relation_size('public.integration_control_snapshots')))
FROM public.integration_control_snapshots;
SELECT '';

ROLLBACK;
