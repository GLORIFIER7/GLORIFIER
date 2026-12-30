import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAssuranceEvidence as read, storeAssuranceEvidence as store } from '../src/assurance-archive.mjs';

function archive(t) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'dm-assurance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sample = Buffer.from('{"version":1}');
const hash = createHash('sha256').update(sample).digest('hex');
const denied = action => assert.throws(action, { message: 'ASSURANCE_ARCHIVE_REFUSED' });

test('archive atomically publishes private evidence and reuses only exact copies', t => {
  const dir = archive(t);
  assert.equal(store(dir, sample), hash);
  const file = join(dir, hash);
  const first = statSync(file);
  assert.equal(first.mode & 0o777, 0o600);
  assert.equal(store(dir, sample), hash);
  assert.equal(statSync(file).ino, first.ino);
  assert.deepEqual(readdirSync(dir), [hash]);
  assert.deepEqual(read(dir, hash), sample);
});

test('archive bounds both writes and readback', t => {
  const dir = archive(t);
  for (const invalid of [sample.toString(), new Uint8Array(1), Buffer.alloc(0), Buffer.alloc(65537)]) {
    denied(() => store(dir, invalid));
  }
  for (const invalid of [null, '../' + hash, hash.toUpperCase(), hash + '\n', '0'.repeat(64)]) {
    denied(() => read(dir, invalid));
  }
  assert.deepEqual(readdirSync(dir), []);
  for (const size of [1, 65536]) {
    const bytes = Buffer.alloc(size, 42);
    assert.deepEqual(read(dir, store(dir, bytes)), bytes);
  }
  writeFileSync(join(dir, hash), Buffer.alloc(65537), { mode: 0o600 });
  denied(() => read(dir, hash));
});

test('archive refuses corrupt existing bytes without replacing them or leaving a pending file', t => {
  const dir = archive(t);
  const file = join(dir, store(dir, sample));
  const changed = Buffer.from('{"version":2}');
  writeFileSync(file, changed);
  denied(() => read(dir, hash));
  denied(() => store(dir, sample));
  assert.deepEqual(readFileSync(file), changed);
  assert.deepEqual(readdirSync(dir), [hash]);
});

test('archive requires an existing private canonical directory', t => {
  const dir = archive(t);
  const alias = join(dir, 'alias');
  symlinkSync(dir, alias, 'dir');
  for (const invalid of ['.', join(dir, 'missing'), alias]) denied(() => store(invalid, sample));
  store(dir, sample);
  chmodSync(dir, 0o755);
  denied(() => store(dir, sample));
  denied(() => read(dir, hash));
});

test('archive rejects linked, nonregular or overly permissive objects even with a matching digest', t => {
  for (const kind of ['symlink', 'link', 'directory', 'public']) {
    const dir = archive(t);
    const target = join(dir, 'other');
    const file = join(dir, hash);
    writeFileSync(target, sample, { mode: 0o600 });
    if (kind === 'symlink') symlinkSync(target, file);
    if (kind === 'link') linkSync(target, file);
    if (kind === 'directory') mkdirSync(file);
    if (kind === 'public') { writeFileSync(file, sample); chmodSync(file, 0o644); }
    denied(() => read(dir, hash));
    denied(() => store(dir, sample));
    assert.deepEqual(readFileSync(target), sample);
  }
});
