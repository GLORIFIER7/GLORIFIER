import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {containsCredential, isReadable, isWritable, reviewChange, withoutCredentials, workspacePath} from '../src/coding-agent/policy.mjs';

test('accepts ordinary repository paths and refuses every way out of the repository', () => {
  assert.equal(workspacePath('src/lib/pages.ts'), 'src/lib/pages.ts');
  assert.equal(workspacePath('./src/lib/pages.ts'), 'src/lib/pages.ts');
  for (const path of ['', '/etc/passwd', '../x', 'src/../../x', 'src//x', 'C:/x', 'src\\x', 'a\0b', 'a\nb', '.git/config', 'services/x/.GIT/config', 'x'.repeat(301), null, 7]) {
    assert.equal(workspacePath(path), null, String(path));
  }
});

test('never reads files that hold credentials', () => {
  for (const path of ['.env', 'services/a/.env.production', '.npmrc', 'keys/server.pem', 'home/.ssh/id_ed25519', 'config/secrets/a.json']) {
    assert.equal(isReadable(path), false, path);
  }
  for (const path of ['README.md', '.github/workflows/main.yml', 'CLAUDE.md', 'package.json', '.env.example']) assert.equal(isReadable(path), true, path);
});

test('writes ordinary source, tests and documents only', () => {
  for (const path of ['src/lib/pages.ts', 'src/lib/pages.test.ts', 'scripts/report.mjs', 'docs/guide.md', 'src/components/Panel.tsx']) assert.equal(isWritable(path), true, path);
  for (const path of ['.gitattributes', 'docs/.gitattributes', '.gitmodules']) assert.equal(isWritable(path), false, `${path} changes what a reviewer sees`);
  for (const path of ['docs/100%.md', 'src/a%2fb.ts']) assert.equal(isWritable(path), false, `${path} can't be sent to GitHub`);
  for (const path of ['.github/workflows/a.yml', 'CLAUDE.md', 'AGENTS.md', 'package.json', 'server.ts', 'src/lib/governance/x.ts', 'src/lib/auth/x.ts',
    'digital-me/src/coding-agent/policy.mjs', 'scripts/ai-fleet-diff-policy.mjs', 'database/migrations/1.sql', 'wrangler.toml', 'services/neural/uv.lock', '.env.example']) {
    assert.equal(isWritable(path), false, path);
  }
});

test('protects at least what the repository guard protects', () => {
  const guard = readFileSync(new URL('../../.claude/hooks/agent-policy.mjs', import.meta.url), 'utf8');
  const block = guard.slice(guard.indexOf('PROTECTED_PATHS'), guard.indexOf('];', guard.indexOf('PROTECTED_PATHS')));
  const expected = [...block.matchAll(/^\s+\/(.+)\/i,$/gm)].map(match => match[1]);
  assert.ok(expected.length >= 9);
  const own = readFileSync(new URL('../src/coding-agent/policy.mjs', import.meta.url), 'utf8');
  for (const source of expected) assert.ok(own.includes(`/${source}/i`), `missing ${source}`);
});

test('recognises credential formats without flagging ordinary code about tokens', () => {
  const pem = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  for (const text of [`x ${pem}`, `ghp_${'a1'.repeat(18)}`, `github_pat_${'a1'.repeat(15)}`, `AKIA${'A1'.repeat(8)}`, `npm_${'a1'.repeat(18)}`, `postgres:/${'/'}user${':p4ss'}@db.example.com/x`]) {
    assert.equal(containsCredential(text), true, text);
  }
  for (const text of ['const token = await readToken();', 'headers.authorization = bearer(token);', 'https://example.com/a@b', 'sk-test']) assert.equal(containsCredential(text), false, text);
});

const file = {path: 'src/a.mjs', additions: 3, deletions: 1, binary: false, symlink: false};
test('reviews a whole change with the limits of the existing diff policy', () => {
  assert.deepEqual(reviewChange({files: [file], diffText: '@@ -1 +1 @@\n-a\n+b\n'}), {allowed: true, reason: null});
  assert.equal(reviewChange({files: [], diffText: ''}).reason, 'empty_diff');
  assert.equal(reviewChange({files: [{...file, path: 'CLAUDE.md'}], diffText: ''}).allowed, false);
  assert.equal(reviewChange({files: [{...file, path: 'services/neural/uv.lock'}], diffText: ''}).reason, 'protected_path_requires_human_change');
  assert.equal(reviewChange({files: [{...file, path: 'docs/100%.md'}], diffText: ''}).reason, 'protected_path_requires_human_change');
  assert.equal(reviewChange({files: [{...file, additions: 501}], diffText: ''}).reason, 'file_diff_too_large');
  assert.equal(reviewChange({files: [file], diffText: `@@ -1 +1 @@\n-a\n+npm_${'a1'.repeat(18)}\n`}).reason, 'credential_in_change');
});

test('takes credentials out of a text and leaves the rest as it is', () => {
  const token = `ghp_${'a1'.repeat(18)}`, pem = `-----BEGIN PRIVATE KEY-----\n${'QUJD'.repeat(16)}\n-----END PRIVATE KEY-----`;
  const shown = withoutCredentials(`first\nconst a = '${token}', b = '${token}';\n${pem}\npostgres://user:hunter2@db/app\nlast`);
  assert.match(shown, /^first\nconst a = '\(.*credential.*\)', b = '\(.*\)';\n[\s\S]*db\/app\nlast$/);
  for (const secret of ['a1a1', 'QUJD', 'hunter2']) assert.ok(!shown.includes(secret), secret);
  // Long output is cut in the middle, and a key can be cut with it.
  assert.ok(!withoutCredentials(pem.slice(0, 60)).includes('QUJD'), 'the end of the key is missing');
  assert.ok(!withoutCredentials(pem.slice(40)).includes('QUJD'), 'the start of the key is missing');
  const plain = "const token = process.env.TOKEN;\nexpected 'sk-test' to equal undefined\n";
  assert.equal(withoutCredentials(plain), plain);
});
