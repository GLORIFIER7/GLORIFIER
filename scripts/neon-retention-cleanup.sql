-- Owner-run retention cleanup for the GLORIFIER Postgres (Neon) database.
-- Deletes all but the newest :keep_rows rows of two history tables whose older
-- rows no code reads: the app only ever selects the newest row of each
-- (geas-architecture-scientist.ts and integration-control-plane.ts).
-- It also trims provider probe events (event_type 'provider_discovery_probe') in
-- connection_events that are older than :probe_keep_days days. No code reads those
-- rows back (the app only counts the table), and the newest probe of each connection
-- is always kept. Every other connection event, such as approvals, verifications and
-- authorizations, is left as it is.
-- NOT EXISTS (not NOT IN) keeps the match correct even if a key were ever NULL.
-- It touches no other table and prints nothing but the outcome.
-- Expects psql variables keep_rows (1 to 1000) and probe_keep_days (1 to 365).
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
SELECT (:probe_keep_days BETWEEN 1 AND 365) AS probe_keep_days_ok \gset
\if :probe_keep_days_ok
\else
  \echo 'probe_keep_days must be between 1 and 365. Nothing was deleted.'
  SELECT 'probe_keep_days out of range'::int;
\endif

BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '10min';

DELETE FROM public.geas_architecture_scans AS old_row
WHERE NOT EXISTS (
  SELECT 1
  FROM (
    SELECT scan_id FROM public.geas_architecture_scans
    ORDER BY started_at DESC, scan_id DESC
    LIMIT :keep_rows
  ) AS kept
  WHERE kept.scan_id = old_row.scan_id
);

DELETE FROM public.integration_control_snapshots AS old_row
WHERE NOT EXISTS (
  SELECT 1
  FROM (
    SELECT id FROM public.integration_control_snapshots
    ORDER BY synchronized_at DESC, id DESC
    LIMIT :keep_rows
  ) AS kept
  WHERE kept.id = old_row.id
);

-- One pass ranks each connection's probes newest first, so the newest (rank 1) is never deleted.
DELETE FROM public.connection_events AS old_probe
USING (
  SELECT id
  FROM (
    SELECT id, created_at,
           row_number() OVER (PARTITION BY connection_id ORDER BY created_at DESC, id DESC) AS newest_first
    FROM public.connection_events
    WHERE event_type = 'provider_discovery_probe'
  ) AS ranked
  WHERE ranked.newest_first > 1
    AND ranked.created_at < now() - make_interval(days => :probe_keep_days)
) AS expired
WHERE old_probe.id = expired.id
  AND old_probe.event_type = 'provider_discovery_probe';

COMMIT;

SELECT 'Deleted older rows; kept the newest ' || :keep_rows || ' in each history table, and provider probes from the last ' || :probe_keep_days || ' days plus the newest probe of each connection.';
