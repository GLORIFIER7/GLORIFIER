import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconstructLinearProposal } from '../src/linear-reconstruction.mjs';

test('reconstructs exact reviewed merge contents without altering refs or a worktree', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'linear-reconstruction-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet');
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src', 'repair.ts'), 'before\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(cwd, 'src', 'repair.ts'), 'after\n');
  git('commit', '-qam', 'repair');
  const proposal = git('rev-parse', 'HEAD');
  git('switch', '--quiet', '--detach', base);
  writeFileSync(join(cwd, 'README.md'), 'new main\n');
  git('add', '.');
  git('commit', '-qm', 'advance main');
  const main = git('rev-parse', 'HEAD');
  git('merge', '--no-ff', '--no-edit', proposal);
  const head = git('rev-parse', 'HEAD');
  const refs = git('show-ref');
  const input = { cwd, main, head, reviewedBase: main, allowedPaths: ['src/repair.ts'] };
  const result = reconstructLinearProposal(input);
  assert.deepEqual(result, { parent: main, sourceHead: head, reviewedBase: main,
    tree: git('rev-parse', 'HEAD^{tree}'), paths: input.allowedPaths });
  assert.throws(() => reconstructLinearProposal({ ...input, reviewedBase: base }), /REVIEWED_BASE_CHANGED/);
  assert.throws(() => reconstructLinearProposal({ ...input, allowedPaths: ['src/other.ts'] }), /UNREVIEWED_OR_NONREGULAR_FILE/);
  assert.throws(() => reconstructLinearProposal({ ...input, head: proposal, reviewedBase: base }), /PROPOSAL_ALREADY_LINEAR/);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
});
