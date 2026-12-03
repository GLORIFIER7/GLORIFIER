import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconstructLinearProposal } from './linear-reconstruction.mjs';

const repository = 'GLORIFIER7/GLORIFIER';
const recordDir = '.github/digital-me-authorizations';
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function requireThat(condition, reason) {
  if (!condition) throw new Error(reason);
}

function git(cwd, ...args) {
  return execFileSync('/usr/bin/git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
    '-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never', ...args], {
    cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024,
    env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function readRecordInventory(cwd, sourceSha) {
  const entries = git(cwd, 'ls-tree', '-r', '-z', sourceSha, '--', recordDir + '/').split('\0').filter(Boolean);
  requireThat(entries.length <= 100, 'RECONSTRUCTION_REVIEW_INVENTORY_LIMIT');
  return entries.map(entry => {
    const file = /^100644 blob ([a-f0-9]{40})\t\.github\/digital-me-authorizations\/([1-9][0-9]{0,15})-([a-f0-9]{40})\.json$/.exec(entry);
    const file = /^100644 blob ([a-f0-9]{40})\t\.github\/digital-me-authorizations\/([1-9][0-9]{0,15})-([a-f0-9]{40})(?:-supersedes-([1-9][0-9]{0,15}))?\.json$/.exec(entry);
    requireThat(file && Number.isSafeInteger(Number(file[2])), 'RECONSTRUCTION_REVIEW_RECORD_FILE');
    requireThat(Number(git(cwd, 'cat-file', '-s', file[1]).trim()) <= 8192, 'RECONSTRUCTION_REVIEW_RECORD_SIZE');
    const record = JSON.parse(git(cwd, 'cat-file', 'blob', file[1]));
    requireThat(record?.schemaVersion === 1 && record.repository === repository &&
      record.proposal === Number(file[2]) && record.head === file[3] && sha(record.base) &&
      hash(record.digest) && Array.isArray(record.paths), 'RECONSTRUCTION_REVIEW_RECORD_SCOPE');
    const supersedes = file[4] === undefined ? undefined : Number(file[4]);
    requireThat(record.supersedes === supersedes &&
      (supersedes === undefined || Number.isSafeInteger(supersedes)), 'RECONSTRUCTION_REVIEW_RECORD_SCOPE');
    return record;
  });
}

function withProposalObjects(sourceSha, record, run) {
  const temp = mkdtempSync(join(tmpdir(), 'glorifier-reviewed-proposal-'));
  try {
    git(temp, 'init', '--bare', '-q');
    // These are immutable IDs from signed main. Fetch objects, never candidate
    // files, hooks, submodules, or repository-supplied scripts.
    git(temp, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      '--depth=101', 'https://github.com/GLORIFIER7/GLORIFIER.git', ...new Set([sourceSha, record.base, record.head]));
      '--depth=512', 'https://github.com/GLORIFIER7/GLORIFIER.git', ...new Set([sourceSha, record.base, record.head]));
    return run(temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function reconstructReviewedProposal({ cwd, sourceSha, api, readMain },
  { readInventory = readRecordInventory, withObjects = withProposalObjects } = {}) {
  requireThat(sha(sourceSha) && typeof api === 'function' && typeof readMain === 'function', 'RECONSTRUCTION_CONTEXT_DENIED');
  const records = readInventory(cwd, sourceSha);
  for (const record of records) {
    const pull = await api('/repos/' + repository + '/pulls/' + record.proposal);
    requireThat(pull?.number === record.proposal, 'RECONSTRUCTION_PULL_SCOPE');
    if (pull.state === 'closed' || pull.head?.sha !== record.head) continue;
    requireThat(pull.state === 'open' && pull.head.repo?.full_name === repository &&
      pull.base?.repo?.full_name === repository && pull.base.ref === 'main' && pull.base.sha === sourceSha, 'RECONSTRUCTION_PULL_SCOPE');
    const commits = await api('/repos/' + repository + '/pulls/' + record.proposal + '/commits?per_page=31');
    requireThat(Array.isArray(commits) && commits.length > 0 && commits.length <= 30 &&
      commits.at(-1)?.sha === record.head && commits.every(commit => sha(commit?.sha) &&
        Array.isArray(commit.parents) && commit.parents.length > 0 && commit.parents.every(parent => sha(parent?.sha))),
      'RECONSTRUCTION_COMMIT_INVENTORY');
    if (!commits.some(commit => commit.parents.length > 1)) continue;
    const candidate = withObjects(sourceSha, record, objectDir => reconstructLinearProposal({
      cwd: objectDir, main: sourceSha, head: record.head, reviewedBase: record.base,
      allowedPaths: record.paths, reviewDigest: record.digest,
    }));
    const main = await readMain();
    const current = await api('/repos/' + repository + '/pulls/' + record.proposal);
    requireThat(main?.sha === sourceSha && main.verified === true && main.reason === 'valid' &&
      current?.number === record.proposal && current.state === 'open' &&
      current.head?.sha === record.head && current.head.repo?.full_name === repository &&
      current.base?.repo?.full_name === repository && current.base.ref === 'main' && current.base.sha === sourceSha, 'RECONSTRUCTION_SCOPE_CHANGED');
    return { status: 'EXACT_TREE_VERIFIED', proposal: record.proposal, digest: record.digest,
      ...candidate, publicationAuthorized: false };
  }
  let denied = 0;
  for (const record of records) {
    try {
      const pull = await api('/repos/' + repository + '/pulls/' + record.proposal);
      requireThat(pull?.number === record.proposal, 'RECONSTRUCTION_PULL_SCOPE');
      if (pull.state === 'closed' || pull.head?.sha !== record.head) continue;
      requireThat(pull.state === 'open' && pull.head.repo?.full_name === repository &&
        pull.base?.repo?.full_name === repository && pull.base.ref === 'main' && pull.base.sha === sourceSha, 'RECONSTRUCTION_PULL_SCOPE');
      const commits = await api('/repos/' + repository + '/pulls/' + record.proposal + '/commits?per_page=31');
      requireThat(Array.isArray(commits) && commits.length > 0 && commits.length <= 30 &&
        commits.at(-1)?.sha === record.head && commits.every(commit => sha(commit?.sha) &&
          Array.isArray(commit.parents) && commit.parents.length > 0 && commit.parents.every(parent => sha(parent?.sha))),
        'RECONSTRUCTION_COMMIT_INVENTORY');
      if (!commits.some(commit => commit.parents.length > 1)) continue;
      const candidate = withObjects(sourceSha, record, objectDir => reconstructLinearProposal({
        cwd: objectDir, main: sourceSha, head: record.head, reviewedBase: record.base,
        allowedPaths: record.paths, reviewDigest: record.digest,
      }));
      const main = await readMain();
      const current = await api('/repos/' + repository + '/pulls/' + record.proposal);
      requireThat(main?.sha === sourceSha && main.verified === true && main.reason === 'valid' &&
        current?.number === record.proposal && current.state === 'open' &&
        current.head?.sha === record.head && current.head.repo?.full_name === repository &&
        current.base?.repo?.full_name === repository && current.base.ref === 'main' && current.base.sha === sourceSha, 'RECONSTRUCTION_SCOPE_CHANGED');
      return { status: 'EXACT_TREE_VERIFIED', proposal: record.proposal, digest: record.digest,
        ...candidate, publicationAuthorized: false };
    } catch {
      denied++;
    }
  }
  if (denied) return { status: 'RECONSTRUCTION_CANDIDATES_DENIED', denied, publicationAuthorized: false };
  return { status: 'NO_ELIGIBLE_NONLINEAR_PROPOSAL', publicationAuthorized: false };
}
