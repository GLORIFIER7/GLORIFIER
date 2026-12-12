import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/neon-retention-cleanup.yml', import.meta.url), 'utf8');
const counts = readFileSync(new URL('./neon-retention-counts.sql', import.meta.url), 'utf8');
const cleanup = readFileSync(new URL('./neon-retention-cleanup.sql', import.meta.url), 'utf8');
const stripSql = (sql) => sql.replace(/--.*$/gm, '');
const stripYamlComments = (yaml) => yaml.replace(/^\s*#.*$/gm, '');
const HISTORY_TABLES = ['public.geas_architecture_scans', 'public.integration_control_snapshots'];
const TABLES = [...HISTORY_TABLES, 'public.connection_events'];

test('Neon retention cleanup runs only when the owner starts it on main, as a dry run by default', () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:\n    inputs:/m);
  assert.doesNotMatch(workflow, /^\s+(schedule|push|pull_request|pull_request_target|issue_comment|workflow_run):/m);
  assert.ok(workflow.includes(
    "github.ref == 'refs/heads/main' && github.actor_id == '32674233' && github.triggering_actor == 'GLORIFIER7' && github.run_attempt == 1",
  ), 'reruns by anyone else, or any rerun, must not reach the delete');
  assert.match(workflow, /options:\n\s+- dry-run\n\s+- delete\n\s+default: dry-run/);
});

test('Neon retention cleanup has read-only repository permissions and no retained credentials', () => {
  assert.match(workflow, /^permissions:\n  contents: read\s*$/m);
  assert.doesNotMatch(workflow, /: write\b/);
  assert.match(workflow, /persist-credentials: false/);
  const secrets = [...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(secrets)], ['DATABASE_URL']);
  assert.doesNotMatch(workflow, /echo[^\n]*\$DATABASE_URL/, 'the connection string must never be printed');
  const steps = stripYamlComments(workflow);
  assert.doesNotMatch(steps, /upload-artifact|deploy|gh pr|git push/i);
});

test('Neon retention cleanup passes inputs through env, never into run scripts directly', () => {
  const runBlocks = [...workflow.matchAll(/run: \|\n((?: {10}.*\n?)+)/g)].map((match) => match[1]);
  assert.ok(runBlocks.length >= 4);
  for (const block of runBlocks) assert.doesNotMatch(block, /\$\{\{/);
});

test('Neon retention cleanup deletes only after the delete mode and the exact confirmation phrase', () => {
  assert.match(workflow, /if: \$\{\{ inputs\.mode == 'delete' \}\}/);
  const phrase = "'delete old scans, snapshots and probes'";
  assert.ok(workflow.split(phrase).length - 1 >= 2, 'the phrase is checked before and inside the delete step');
  assert.match(workflow, /\^\[0-9\]\{1,4\}\$/);
  assert.match(workflow, /10#\$KEEP_ROWS < 1 \|\| 10#\$KEEP_ROWS > 1000/);
  assert.match(workflow, /\^\[0-9\]\{1,3\}\$/);
  assert.match(workflow, /10#\$PROBE_KEEP_DAYS < 1 \|\| 10#\$PROBE_KEEP_DAYS > 365/);
  const probeInput = workflow.slice(workflow.indexOf('      probe_keep_days:'), workflow.indexOf('      confirm:'));
  assert.match(probeInput, /^        default: '30'$/m);
});

test('Neon retention cleanup only vacuums the tables it trims', () => {
  const steps = stripYamlComments(workflow);
  const vacuumed = [...steps.matchAll(/for table in ([^;]+);/g)].flatMap((match) => match[1].trim().split(/\s+/));
  assert.deepEqual(vacuumed, TABLES);
  assert.match(steps, /export PGOPTIONS='-c lock_timeout=10s'\n\s+for table/, 'VACUUM FULL must not queue behind app locks');
  assert.match(steps, /db_host="\$\{db_rest%%\[:\/\?\]\*\}"/, 'only the host part may be rewritten');
  assert.match(steps, /DIRECT_DATABASE_URL="\$\{db_userinfo\}@\$\{db_host\/-pooler\.\/\.\}\$\{db_rest#"\$db_host"\}"/, 'VACUUM must use the direct host, since the pooler rejects startup options');
  assert.doesNotMatch(steps, /psql "\$DATABASE_URL"[^\n]*VACUUM/, 'VACUUM must not run through the pooler');
  assert.doesNotMatch(steps, /echo[^\n]*\$DIRECT_DATABASE_URL/, 'the direct connection string must never be printed');
  assert.doesNotMatch(steps, /\b(TRUNCATE|DROP|ALTER|INSERT|UPDATE)\b/);
});

test('Neon retention counts query is a rolled-back READ ONLY transaction that prints no row data', () => {
  const statements = stripSql(counts);
  assert.match(statements, /BEGIN TRANSACTION READ ONLY;/);
  assert.match(statements, /ROLLBACK;\s*$/);
  assert.match(statements, /\\set ON_ERROR_STOP on/);
  assert.doesNotMatch(
    statements,
    /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|VACUUM|GRANT|REVOKE|COPY|COMMIT|CALL|DO)\b/i,
  );
  const sources = [...statements.matchAll(/\bFROM\s+([a-z_.]+)/gi)].map((match) => match[1]);
  assert.deepEqual([...new Set(sources)], TABLES);
  assert.doesNotMatch(statements, /\b(result|snapshot|digest_sha256|details|actor)\b/, 'payload columns are never selected');
  assert.match(statements, /make_interval\(days => :probe_keep_days\)/);
});

test('Neon retention cleanup query keeps the newest rows of each table and deletes nothing else', () => {
  const statements = stripSql(cleanup);
  assert.match(statements, /\\set ON_ERROR_STOP on/);
  assert.match(statements, /BETWEEN 1 AND 1000/);
  assert.match(statements, /:probe_keep_days BETWEEN 1 AND 365/);
  assert.doesNotMatch(statements, /\b(TRUNCATE|DROP|ALTER|INSERT|UPDATE|CREATE|GRANT|REVOKE|COPY)\b/i);
  const deleted = [...statements.matchAll(/DELETE FROM\s+([a-z_.]+)/gi)].map((match) => match[1]);
  assert.deepEqual(deleted, TABLES);
  assert.match(statements, /ORDER BY started_at DESC, scan_id DESC\s+LIMIT :keep_rows/);
  assert.match(statements, /ORDER BY synchronized_at DESC, id DESC\s+LIMIT :keep_rows/);
  assert.match(statements, /BEGIN;[\s\S]*COMMIT;/);
  assert.doesNotMatch(statements, /NOT IN\b/i, 'NOT IN would match nothing if a key were NULL');
  assert.equal((statements.match(/WHERE NOT EXISTS/g) ?? []).length, 2);
});

test('Neon retention cleanup trims only old provider probes and keeps the newest probe of each connection', () => {
  const statements = stripSql(cleanup);
  const probeDelete = statements.slice(statements.indexOf('DELETE FROM public.connection_events'), statements.indexOf('COMMIT;'));
  assert.ok(probeDelete.length > 0);
  // Every row it deletes is a provider probe older than the cutoff; approvals,
  // verifications and every other event type are never matched.
  assert.equal((probeDelete.match(/event_type = '([a-z_]+)'/g) ?? []).length, 2);
  assert.equal((probeDelete.match(/event_type = 'provider_discovery_probe'/g) ?? []).length, 2);
  assert.match(probeDelete, /AND old_probe\.event_type = 'provider_discovery_probe';/);
  assert.doesNotMatch(probeDelete, /event_type\s*(<>|!=|NOT|IN\b|LIKE)/i);
  assert.match(probeDelete, /ranked\.created_at < now\(\) - make_interval\(days => :probe_keep_days\)/);
  // Each connection's probes are ranked newest first and rank 1 is never deleted.
  assert.match(probeDelete, /row_number\(\) OVER \(PARTITION BY connection_id ORDER BY created_at DESC, id DESC\)/);
  assert.match(probeDelete, /WHERE ranked\.newest_first > 1/);
  assert.match(probeDelete, /WHERE old_probe\.id = expired\.id/);
});
