import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const sourcePath = value => typeof value === 'string' && value.length <= 180 &&
  /^(?:src|tests|digital-me\/(?:src|test))\//.test(value) &&
  /\.(?:js|mjs|jsx|ts|tsx|py)$/.test(value) &&
  value.split('/').every(segment => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(segment));

function requireThat(condition, reason) {
  if (!condition) throw new Error(reason);
}

// The caller supplies signed-main and reviewed-scope evidence. This function
// only builds a Git tree from immutable objects. It updates neither refs nor files.
export function reconstructLinearProposal({ cwd, main, head, reviewedBase, allowedPaths }) {
export function reconstructLinearProposal({ cwd, main, head, reviewedBase, allowedPaths, reviewDigest }) {
  requireThat([main, head, reviewedBase].every(sha) && main !== head, 'INVALID_PROPOSAL_SHAS');
  requireThat(Array.isArray(allowedPaths) && allowedPaths.length > 0 && allowedPaths.length <= 20 &&
    allowedPaths.every(sourcePath) && new Set(allowedPaths).size === allowedPaths.length, 'INVALID_REVIEWED_PATHS');

  const temp = mkdtempSync(join(tmpdir(), 'glorifier-linear-'));
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
  if (reviewDigest !== undefined) requireThat(typeof reviewDigest === 'string' && /^[a-f0-9]{64}$/.test(reviewDigest), 'INVALID_REVIEW_DIGEST');

  const temp = mkdtempSync(join(tmpdir(), 'glorifier-linear-'));
  const git = (...args) => execFileSync('/usr/bin/git', ['--no-replace-objects', ...args], {
    cwd,
    env: {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_INDEX_FILE: join(temp, 'index'),
      GIT_OPTIONAL_LOCKS: '0',
    },
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    for (const commit of [main, head, reviewedBase]) {
      requireThat(git('cat-file', '-t', commit).trim() === 'commit', 'EXPECTED_COMMIT');
    }
    requireThat(git('merge-base', '--all', main, head).trim() === reviewedBase, 'REVIEWED_BASE_CHANGED');
    requireThat(git('rev-list', '--merges', '--max-count=1', main + '..' + head).trim(), 'PROPOSAL_ALREADY_LINEAR');

    const diff = (from, to) => git('diff-tree', '--no-commit-id', '-r', '--raw', '--no-abbrev', '--no-renames', '-z', from, to);
    const raw = diff(reviewedBase, head);
    const fields = raw.split('\0');
    requireThat(fields.pop() === '' && fields.length === allowedPaths.length * 2, 'UNEXPECTED_PROPOSAL_DIFF');

    const changes = [];
    const paths = new Set(allowedPaths);
    for (let index = 0; index < fields.length; index += 2) {
      const match = /^:(000000|100644) 100644 ([a-f0-9]{40}) ([a-f0-9]{40}) ([AM])$/.exec(fields[index]);
      const path = fields[index + 1];
      requireThat(match && paths.delete(path), 'UNREVIEWED_OR_NONREGULAR_FILE');
      const [, mode, before, after, status] = match;
      requireThat(status === 'A' ? mode === '000000' && before === '0'.repeat(40) : mode === '100644', 'INVALID_PREIMAGE');
      requireThat(git('ls-tree', '-z', main, '--', path) ===
        (status === 'A' ? '' : `100644 blob ${before}\t${path}\0`), 'MAIN_PREIMAGE_CHANGED');
      requireThat(git('cat-file', '-t', after).trim() === 'blob', 'EXPECTED_BLOB');
      changes.push({ path, after });
      changes.push({ path, before: status === 'A' ? null : before, after, status: status === 'A' ? 'added' : 'modified' });
    }

    if (reviewDigest !== undefined) {
      const files = changes.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      const actual = createHash('sha256').update(JSON.stringify({ base: reviewedBase, head, files })).digest('hex');
      requireThat(actual === reviewDigest, 'REVIEW_DIGEST_MISMATCH');
    }

    git('read-tree', main);
    for (const { path, after } of changes) git('update-index', '--add', '--cacheinfo', `100644,${after},${path}`);
    const tree = git('write-tree').trim();
    requireThat(sha(tree) && diff(main, tree) === raw, 'REBUILT_TREE_MISMATCH');
    return { parent: main, sourceHead: head, reviewedBase, tree, paths: changes.map(change => change.path) };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
