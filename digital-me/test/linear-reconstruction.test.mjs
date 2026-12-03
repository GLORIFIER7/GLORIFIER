import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconstructLinearProposal } from '../src/linear-reconstruction.mjs';
import { reconstructReviewedProposal } from '../src/dispatcher-reviewed-reconstruction.mjs';

test('reconstructs exact reviewed merge contents without altering refs or a worktree', async t => {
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
  const file = { path: 'src/repair.ts', before: git('rev-parse', main + ':src/repair.ts'),
    after: git('rev-parse', head + ':src/repair.ts'), status: 'modified' };
  const digest = createHash('sha256').update(JSON.stringify({ base: main, head, files: [file] })).digest('hex');
  const record = { proposal: 1232, head, base: main, paths: input.allowedPaths, digest };
  const repo = { full_name: 'GLORIFIER7/GLORIFIER' };
  const pull = { number: 1232, state: 'open', head: { sha: head, repo }, base: { ref: 'main', sha: main, repo } };
  const api = async path => path.includes('/commits?') ? [{ sha: head, parents: [{ sha: main }, { sha: proposal }] }] : pull;
  const readMain = async () => ({ sha: main, verified: true, reason: 'valid' });
  const schedulerInput = { cwd, sourceSha: main, api, readMain };
  const dependencies = { readInventory: () => [record], withObjects: (_base, _record, run) => run(cwd) };
  const scheduled = await reconstructReviewedProposal(schedulerInput, dependencies);
  assert.deepEqual(scheduled, { status: 'EXACT_TREE_VERIFIED', proposal: 1232, digest, ...result, publicationAuthorized: false });
  await assert.rejects(reconstructReviewedProposal(schedulerInput, { ...dependencies,
    readInventory: () => [{ ...record, digest: '0'.repeat(64) }],
  }), /REVIEW_DIGEST_MISMATCH/);
  await assert.rejects(reconstructReviewedProposal({ ...schedulerInput, readMain: async () => ({ sha: base }) },
    dependencies), /RECONSTRUCTION_SCOPE_CHANGED/);
  const denied = { status: 'RECONSTRUCTION_CANDIDATES_DENIED', denied: 1, publicationAuthorized: false };
  assert.deepEqual(await reconstructReviewedProposal(schedulerInput, { ...dependencies,
    readInventory: () => [{ ...record, digest: '0'.repeat(64) }],
  }), denied);
  assert.deepEqual(await reconstructReviewedProposal({ ...schedulerInput, readMain: async () => ({ sha: base }) },
    dependencies), denied);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');

  // Production reads the record from the current protected commit tree.
  git('switch', '--quiet', '--detach', main);
  mkdirSync(join(cwd, '.github', 'digital-me-authorizations'), { recursive: true });
  writeFileSync(join(cwd, '.github', 'digital-me-authorizations', '1232-' + head + '.json'),
    JSON.stringify({ schemaVersion: 1, repository: repo.full_name, ...record }));
  writeFileSync(join(cwd, '.github', 'digital-me-authorizations', '1232-' + head + '-supersedes-1231.json'),
    JSON.stringify({ schemaVersion: 1, repository: repo.full_name, ...record, supersedes: 1231 }));
  git('add', '.');
  git('commit', '-qm', 'independently reviewed scope record');
  const currentMain = git('rev-parse', 'HEAD');
  const pullOnCurrentMain = { ...pull, base: { ...pull.base, sha: currentMain } };
  const observed = await reconstructReviewedProposal({
    ...schedulerInput,
    sourceSha: currentMain,
    readMain: async () => ({ sha: currentMain, verified: true, reason: 'valid' }),
    api: async path => path.includes('/commits?') ? api(path) : pullOnCurrentMain,
  }, { withObjects: dependencies.withObjects });
  assert.equal(observed.parent, currentMain);
  assert.equal(observed.digest, digest);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('status', '--porcelain'), '');
});
