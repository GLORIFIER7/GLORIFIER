-- Read-only row counts and sizes for the Neon retention cleanup.
-- Runs inside a READ ONLY transaction that is rolled back. It prints counts and
-- sizes only, never row contents, because the job log of this public repo is public.
-- Expects psql variables: keep_rows (newest rows kept per table), probe_keep_days
-- (days of provider probe events kept) and heading.
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\pset footer off

BEGIN TRANSACTION READ ONLY;

SELECT '### ' || :'heading';
SELECT '';
SELECT 'Database disk usage (current database only): **' || pg_size_pretty(pg_database_size(current_database())) || '**';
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
SELECT '| Table | Rows | Provider probe rows | Probe rows older than ' || :probe_keep_days || ' days | Total size |';
SELECT '| --- | --- | --- | --- | --- |';
SELECT format('| public.connection_events | %s | %s | %s | %s |',
              count(*),
              count(*) FILTER (WHERE event_type = 'provider_discovery_probe'),
              count(*) FILTER (WHERE event_type = 'provider_discovery_probe'
                               AND created_at < now() - make_interval(days => :probe_keep_days)),
              pg_size_pretty(pg_total_relation_size('public.connection_events')))
FROM public.connection_events;
SELECT '';
SELECT 'Probe rows older than the cutoff are an upper bound: the newest probe of each connection is always kept.';
SELECT '';

ROLLBACK;
