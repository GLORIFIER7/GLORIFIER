// Runs the reviewed-proposal publisher's embedded regression test outside its
// owner-dispatched job, so pull requests exercise it. Offline: the extracted
// test is given only PATH, no tokens, keys or network credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const WORKFLOW = new URL('../.github/workflows/digital-me-reviewed-proposal.yml', import.meta.url);
const INDENT = ' '.repeat(10);

export function extractHeredoc(source, file, marker) {
  const lines = source.split('\n');
  const openers = lines.flatMap((line, i) => (line === `${INDENT}cat > ${file} <<'${marker}'` ? [i] : []));
  assert.equal(openers.length, 1, `expected exactly one ${file} heredoc`);
  const closers = lines.flatMap((line, i) => (i > openers[0] && line === `${INDENT}${marker}` ? [i] : []));
  assert.ok(closers.length >= 1, `unterminated ${marker} heredoc`);
  const body = lines.slice(openers[0] + 1, closers[0]);
  for (const line of body) {
    assert.ok(line === '' || line.startsWith(INDENT), `${marker} line has unexpected indentation`);
  }
  return body.map((line) => line.slice(INDENT.length)).join('\n') + '\n';
}

test('extraction fails closed when a heredoc marker is missing', () => {
  assert.throws(() => extractHeredoc('', 'publisher.mjs', 'PUBLISHER_JS'), /exactly one/);
});

test('reviewed-proposal embedded publisher regression tests pass', () => {
  const source = readFileSync(WORKFLOW, 'utf8');
  const dir = mkdtempSync(join(tmpdir(), 'glorifier-proposal-publisher-'));
  try {
    writeFileSync(join(dir, 'publisher.mjs'), extractHeredoc(source, 'publisher.mjs', 'PUBLISHER_JS'), { mode: 0o600 });
    writeFileSync(join(dir, 'publisher.test.mjs'), extractHeredoc(source, 'publisher.test.mjs', 'PUBLISHER_TEST'), { mode: 0o600 });
    const run = spawnSync(process.execPath, ['--test', 'publisher.test.mjs'], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
