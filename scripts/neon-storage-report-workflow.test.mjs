import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/neon-storage-report.yml', import.meta.url), 'utf8');
const query = readFileSync(new URL('./neon-storage-report.sql', import.meta.url), 'utf8');
const retentionCounts = readFileSync(new URL('./neon-retention-counts.sql', import.meta.url), 'utf8');

test('Neon storage report runs only when the owner starts it on main', () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:\s*$/m);
  assert.doesNotMatch(workflow, /^\s+(schedule|push|pull_request|pull_request_target|issue_comment|workflow_run):/m);
  assert.ok(workflow.includes("github.ref == 'refs/heads/main' && github.actor_id == '32674233'"));
});

test('Neon storage report has read-only repository permissions and no retained credentials', () => {
  assert.match(workflow, /^permissions:\n  contents: read\s*$/m);
  assert.doesNotMatch(workflow, /: write\b/);
  assert.match(workflow, /persist-credentials: false/);
  const secrets = [...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(secrets)], ['DATABASE_URL']);
  assert.doesNotMatch(workflow, /echo[^\n]*\$DATABASE_URL/, 'the connection string must never be printed');
  const steps = workflow.replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(steps, /upload-artifact|deploy|gh pr|git push/i);
});

test('Neon storage report query is a rolled-back READ ONLY transaction over catalog statistics', () => {
  const statements = query.replace(/--.*$/gm, '');
  assert.match(statements, /BEGIN TRANSACTION READ ONLY;/);
  assert.match(statements, /ROLLBACK;\s*$/);
  assert.match(statements, /\\set ON_ERROR_STOP on/);
  assert.doesNotMatch(
    statements,
    /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|VACUUM|ANALYZE|GRANT|REVOKE|COPY|COMMIT|CALL|DO)\b/i,
  );
  const sources = [...statements.matchAll(/\bFROM\s+([a-z_.]+)/gi)].map((match) => match[1]);
  assert.deepEqual([...new Set(sources)], ['pg_stat_user_tables']);
});

test('Neon storage report prints the report to the job log and the job summary', () => {
  assert.match(workflow, /^\s+cat "\$RUNNER_TEMP\/neon-storage-report\.md"\s*$/m);
  assert.match(workflow, /cat "\$RUNNER_TEMP\/neon-storage-report\.md" >> "\$GITHUB_STEP_SUMMARY"/);
});

test('storage evidence distinguishes measured database bytes from an unobserved plan limit', () => {
  assert.doesNotMatch(query, /\d+\s*(?:MB|GB|TB) project limit|Database size \(logical/i);
  assert.match(query, /pg_database_size\(current_database\(\)\)/);
  assert.match(query, /project quota and billable usage are not verified/i);
  assert.match(query, /SET LOCAL lock_timeout = '2s';/);
  assert.match(query, /SET LOCAL statement_timeout = '30s';/);
});

test('the storage and retention reports give the same measured size the same label', () => {
  const sizeLine = "SELECT 'Database disk usage (current database only): **' || pg_size_pretty(pg_database_size(current_database())) || '**';";
  for (const report of [query, retentionCounts]) assert.ok(report.includes(sizeLine));
});

test('catalog identifiers cannot inject actions commands or markdown into storage summaries', () => {
  assert.equal((query.match(/CASE WHEN (?:s\.)?schemaname::text ~ /g) ?? []).length, 2);
  assert.equal((query.match(/CASE WHEN s\.relname::text ~ /g) ?? []).length, 1);
  assert.equal((query.match(/ELSE '\[redacted\]' END/g) ?? []).length, 3);
});
