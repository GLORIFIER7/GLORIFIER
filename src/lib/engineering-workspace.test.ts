import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ENGINEERING_WORKSPACE_LINKS,
  parseGitHubRepository,
  parseGitHubPullRequests,
  parseGitHubMainRevision,
} from './engineering-workspace.ts';
import { readFileSync } from 'node:fs';
import { CODING_KINDS, CODING_RUN_LISTS, codingIssueUrl, parseCodingDrafts, parseCodingRuns } from './coding-jobs.ts';

test('workspace destinations use fixed HTTPS URLs and preserve existing repository ownership', () => {
  assert.equal(ENGINEERING_WORKSPACE_LINKS.repository, 'https://github.com/GLORIFIER7/GLORIFIER');
  assert.equal(ENGINEERING_WORKSPACE_LINKS.editor, 'https://github.dev/GLORIFIER7/GLORIFIER');
  for (const destination of Object.values(ENGINEERING_WORKSPACE_LINKS)) {
    const url = new URL(destination);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.username, '');
    assert.equal(url.password, '');
  }
});

test('observes repository data only when returned for the intended repository', () => {
  assert.deepEqual(parseGitHubRepository({
    full_name: 'GLORIFIER7/GLORIFIER',
    default_branch: 'main',
    open_issues_count: 7,
    pushed_at: '2026-11-23T07:44:30Z',
  }), {
    name: 'GLORIFIER7/GLORIFIER',
    defaultBranch: 'main',
    openIssuesAndPullRequests: 7,
    pushedAt: '2026-11-23T07:44:30Z',
  });
  assert.equal(parseGitHubRepository({full_name:'someone/other',default_branch:'main'}), null);
  assert.equal(parseGitHubRepository({full_name:'GLORIFIER7/GLORIFIER',open_issues_count:-1}), null);
  assert.equal(parseGitHubRepository({full_name:'GLORIFIER7/GLORIFIER',open_issues_count:'7'}), null);
});

test('validates pull request API shape and never accepts fabricated counts', () => {
  assert.equal(parseGitHubPullRequests([{number: 1},{number: 2}]), 2);
  assert.equal(parseGitHubPullRequests([]), 0);
  assert.equal(parseGitHubPullRequests({message:'API rate limit exceeded'}), null);
  assert.equal(parseGitHubPullRequests([{number:'1'}]), null);
  assert.equal(parseGitHubPullRequests([{number:-2}]), null);
});

test('reports main signature only for a correctly bound GitHub commit', () => {
  const sha = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const observation = {
    sha, url: 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/commits/' + sha,
    commit: { tree: { sha: tree }, verification: { verified: true, reason: 'valid' } },
  };
  assert.deepEqual(parseGitHubMainRevision(observation), { sha, tree, signature: 'verified' });
  for (const verification of [{ verified: true, reason: 'unknown_key' }, { verified: false, reason: 'unsigned' }, {}, null]) {
    assert.deepEqual(parseGitHubMainRevision({ ...observation, commit: { ...observation.commit, verification } }),
      { sha, tree, signature: 'not-verified' });
  }
  for (const value of [
    null, { ...observation, sha: 'short' }, { ...observation, url: observation.url.replace('GLORIFIER7', 'other') },
    { ...observation, url: observation.url + '?redirect=true' },
    { ...observation, commit: { ...observation.commit, tree: { sha: 'bad' } } },
  ]) assert.equal(parseGitHubMainRevision(value), null);
});

test('declines oversized or duplicate first page pull request observations', () => {
  assert.equal(parseGitHubPullRequests([{ number: 1 }, { number: 1 }]), null);
  assert.equal(parseGitHubPullRequests(Array.from({ length: 101 }, (_, i) => ({ number: i + 1 }))), null);
  assert.equal(parseGitHubPullRequests(Array.from({ length: 100 }, (_, i) => ({ number: i + 1 }))), 100);
});

test('a coding job opens as a prefilled issue that the coding agent can read', () => {
  const url = new URL(codingIssueUrl({ kind: 'feature', title: '  Count   the last page ', details: 'pageCount(11, 5) gives 2.\nIt must give 3 & more.' })!);
  assert.equal(url.origin + url.pathname, 'https://github.com/GLORIFIER7/GLORIFIER/issues/new');
  assert.equal(url.searchParams.get('title'), 'Count the last page');
  assert.equal(url.searchParams.get('body'), 'pageCount(11, 5) gives 2.\nIt must give 3 & more.\n\nKind: feature');
  assert.deepEqual(CODING_KINDS.map(({ command }) => command), ['/glorifier fix', '/glorifier fix', '/glorifier plan', '/glorifier explain']);
  assert.equal(codingIssueUrl({ kind: 'fix', title: 'short', details: '' }), null, 'the agent needs at least ten characters');
  assert.equal(codingIssueUrl({ kind: 'fix', title: 'Long enough title', details: 'ä'.repeat(3_000) }), null, 'a link has a greatest length');
});

const run = { id: 5, display_title: 'Coding job: Count the last page', status: 'in_progress', conclusion: null, html_url: 'https://github.com/GLORIFIER7/GLORIFIER/actions/runs/5', created_at: '2027-01-02T05:00:00Z' };
test('reads the coding jobs from the public list of runs and says where each one stands', () => {
  const words = (change: object) => parseCodingRuns([{ workflow_runs: [{ ...run, ...change }] }])?.[0]?.state;
  assert.equal(words({}), 'At work');
  assert.equal(words({ status: 'queued' }), 'Waiting for a machine');
  assert.equal(words({ status: 'waiting' }), 'Ready, waits for the reviewer');
  assert.equal(words({ status: 'completed', conclusion: 'success' }), 'Finished');
  assert.equal(words({ status: 'completed', conclusion: 'failure' }), 'Stopped without a finished change');
  assert.equal(words({ status: 'completed', conclusion: 'something_new' }), 'Ended');
});

test('shows only coding jobs, the newest first and each one once', () => {
  const older = { ...run, id: 4, html_url: run.html_url.replace(/5$/, '4'), created_at: '2027-01-02T04:00:00Z' };
  const jobs = parseCodingRuns([{ workflow_runs: [older, run] }, { workflow_runs: [run] }, { workflow_runs: [] }]);
  assert.deepEqual(jobs?.map(({ id, title }) => [id, title]), [[5, 'Count the last page'], [4, 'Count the last page']]);
  // Every comment on GitHub starts the intake, and a bot's comment leaves a failed start behind.
  const others = [{ ...run, display_title: 'Some issue', status: 'completed', conclusion: 'success' }, { ...run, display_title: 'GLORIFIER Digital Me — coding intake', status: 'completed', conclusion: 'startup_failure' }];
  assert.deepEqual(parseCodingRuns([{ workflow_runs: others }]), []);
  assert.deepEqual(CODING_RUN_LISTS.map(url => new URL(url).searchParams.get('status')), ['queued', 'in_progress', 'waiting', 'success', 'failure']);
  const intake = readFileSync(new URL('../../.github/workflows/digital-me-coding-intake.yml', import.meta.url), 'utf8');
  assert.match(intake, /^run-name: >-\n(?: {2}.*\n)* {2}format\('Coding job: \{0\}', github\.event\.issue\.title\)/m, 'the name that the list looks for');
});

test('never shows a link or a list it cannot trust', () => {
  for (const html_url of ['https://evil.example/actions/runs/5', 'javascript:alert(1)', 'https://github.com/GLORIFIER7/GLORIFIER/actions/runs/6']) {
    assert.equal(parseCodingRuns([{ workflow_runs: [{ ...run, html_url }] }]), null, html_url);
  }
  for (const value of [null, {}, { workflow_runs: [{}] }, { workflow_runs: 'x' }, { message: 'API rate limit exceeded' }]) assert.equal(parseCodingRuns([{ workflow_runs: [] }, value]), null);
});

const draft = { number: 1701, title: 'Count a partly filled page', state: 'open', draft: true, merged_at: null, html_url: 'https://github.com/GLORIFIER7/GLORIFIER/pull/1701', user: { login: 'glorifier-digital-me[bot]' }, head: { ref: 'digital-me/code-0123456789abcdef0123' } };
test('shows the drafts that the coding agent opened, and nobody else\'s', () => {
  const words = (change: object) => parseCodingDrafts([{ ...draft, ...change }])?.map(({ number, title, state }) => `${number} ${title}: ${state}`);
  assert.deepEqual(words({}), ['1701 Count a partly filled page: Draft, waits for your go-ahead']);
  assert.deepEqual(words({ draft: false }), ['1701 Count a partly filled page: In review']);
  assert.deepEqual(words({ state: 'closed', merged_at: '2027-01-02T07:00:00Z' }), ['1701 Count a partly filled page: Merged']);
  assert.deepEqual(words({ state: 'closed' }), ['1701 Count a partly filled page: Closed without merging']);
  for (const other of [{ user: { login: 'someone' } }, { user: null }, { head: { ref: 'digital-me/repair-1' } }, { head: null }]) assert.deepEqual(words(other), []);
  for (const html_url of ['https://evil.example/pull/1701', 'https://github.com/GLORIFIER7/GLORIFIER/pull/1']) assert.equal(words({ html_url }), undefined);
  assert.equal(parseCodingDrafts({ message: 'API rate limit exceeded' }), null);
});
