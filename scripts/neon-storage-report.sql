-- Read-only storage report for the GLORIFIER Postgres (Neon) database.
-- Runs inside a READ ONLY transaction and only reads catalog statistics:
-- no table rows, no secrets, no writes. Output is Markdown for the job summary.
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\pset footer off

BEGIN TRANSACTION READ ONLY;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

SELECT '## Neon storage report';
SELECT '';
SELECT 'Database disk usage (current database only): **' || pg_size_pretty(pg_database_size(current_database())) || '**';
SELECT '';
SELECT 'Project quota and billable usage are not verified. Check the provider dashboard for plan limits, other branches and history.';
SELECT '';
SELECT '### 25 largest tables (table + indexes + TOAST)';
SELECT '';
SELECT '| Table | Total | Table only | Indexes | Est. rows | Dead rows | Last autovacuum (UTC) |';
SELECT '| --- | --- | --- | --- | --- | --- | --- |';
SELECT format('| %s.%s | %s | %s | %s | %s | %s | %s |',
              CASE WHEN s.schemaname::text ~ '^[A-Za-z_][A-Za-z0-9_]*$' THEN s.schemaname::text ELSE '[redacted]' END,
              CASE WHEN s.relname::text ~ '^[A-Za-z_][A-Za-z0-9_]*$' THEN s.relname::text ELSE '[redacted]' END,
              pg_size_pretty(pg_total_relation_size(s.relid)),
              pg_size_pretty(pg_relation_size(s.relid)),
              pg_size_pretty(pg_indexes_size(s.relid)),
              s.n_live_tup,
              s.n_dead_tup,
              coalesce(to_char(s.last_autovacuum AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI'), 'never'))
FROM pg_stat_user_tables s
ORDER BY pg_total_relation_size(s.relid) DESC
LIMIT 25;

SELECT '';
SELECT '### Size by schema';
SELECT '';
SELECT '| Schema | Total |';
SELECT '| --- | --- |';
SELECT format('| %s | %s |',
              CASE WHEN schemaname::text ~ '^[A-Za-z_][A-Za-z0-9_]*$' THEN schemaname::text ELSE '[redacted]' END,
              pg_size_pretty(sum(pg_total_relation_size(relid))::bigint))
FROM pg_stat_user_tables
GROUP BY schemaname
ORDER BY sum(pg_total_relation_size(relid)) DESC;

ROLLBACK;
