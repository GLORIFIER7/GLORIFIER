import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./mission-lifecycle.mjs', import.meta.url));
test('mission lifecycle rejects any nonfixture connection before database contact', () => {
  for (const value of [
    'postgresql://postgres@db.example.invalid:5432/empty',
    'postgresql://postgres@127.0.0.1:5418/test?host=db.example.invalid',
    'postgresql://postgres@localhost:5418/test',
    'postgresql://postgres@127.0.0.1/test',
  ]) {
    const run = spawnSync(process.execPath, [script], {
      env: { PATH: process.env.PATH, MISSION_E2E_DATABASE_URL: value },
      encoding: 'utf8', timeout: 5000,
    });
    const logDirectory = /^Server logs: (.+)$/m.exec(run.stdout)?.[1];
    if (logDirectory && /[\\/]mission-e2e-[A-Za-z0-9]+$/.test(logDirectory)) rmSync(logDirectory, { recursive: true, force: true });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Mission E2E requires a loopback PostgreSQL test database/);
    assert.doesNotMatch(run.stderr, /ENOTFOUND|ECONNREFUSED|connection refused/i);
  }
});
