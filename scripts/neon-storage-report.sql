-- Read-only storage report for the GLORIFIER Postgres (Neon) database.
-- Runs inside a READ ONLY transaction and only reads catalog statistics:
-- no table rows, no secrets, no writes. Output is Markdown for the job summary.
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\pset footer off

BEGIN TRANSACTION READ ONLY;

SELECT '## Neon storage report';
SELECT '';
SELECT 'Database size (logical, current branch): **' || pg_size_pretty(pg_database_size(current_database())) || '**';
SELECT '';
SELECT 'Neon''s 1024 MB project limit also counts branch history, so this number can be lower than the Neon dashboard.';
SELECT '';
SELECT '### 25 largest tables (table + indexes + TOAST)';
SELECT '';
SELECT '| Table | Total | Table only | Indexes | Est. rows | Dead rows | Last autovacuum (UTC) |';
SELECT '| --- | --- | --- | --- | --- | --- | --- |';
SELECT format('| %s.%s | %s | %s | %s | %s | %s | %s |',
              s.schemaname,
              s.relname,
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
SELECT format('| %s | %s |', schemaname, pg_size_pretty(sum(pg_total_relation_size(relid))::bigint))
FROM pg_stat_user_tables
GROUP BY schemaname
ORDER BY sum(pg_total_relation_size(relid)) DESC;

ROLLBACK;
