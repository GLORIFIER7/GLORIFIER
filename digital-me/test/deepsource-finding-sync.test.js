import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { collectDeepSourceFindings } from '../src/deepsource-finding-sync.js';

const head = 'a'.repeat(40);
const repo = 'GLORIFIER7/GLORIFIER';
const repository = { id: 'repo-id', name: 'GLORIFIER', vcsProvider: 'GITHUB', defaultBranch: 'main', isActivated: true };
const connection = nodes => ({ totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, edges: nodes.map(node => ({ node })) });
const issue = { id: 'issue-id', shortcode: 'JS-R1005', path: 'src/lib/a2a-runtime.ts', beginLine: 885, endLine: 890, severity: 'MINOR', category: 'ANTIPATTERN', source: 'STATIC_ANALYSIS', isSuppressed: false, title: 'SECRET-DO-NOT-EXPORT' };
const check = { id: 'check-id', status: 'FAILURE', analyzer: { shortcode: 'javascript' }, summary: { occurrencesIntroduced: 1, occurrencesResolved: 0, occurrencesSuppressed: 0 } };
const run = { id: 'run-id', runUid: '12345678-1234-1234-1234-123456789abc', commitOid: head, status: 'SUCCESS', finishedAt: '2026-12-02T08:00:00Z', repository: { id: repository.id }, checks: connection([check]) };
// In-memory mock credential; never used for a real API request.
const fixtureCredential = randomUUID();
const pull = { number: 1224, state: 'open', base: { repo: { full_name: repo } },
  head: { sha: head, repo: { full_name: repo } } };
const input = { repository: repo, targets: [{ headSha: head, number: 1224 }], token: fixtureCredential,
  get: async path => {
    assert.equal(path, '/repos/GLORIFIER7/GLORIFIER/pulls/1224');
    return { data: pull };
  } };
const response = data => new Response(JSON.stringify({ data }));
const mock = ({ runData = run, issueData = connection([issue]) } = {}) => (url, options) => {
  assert.equal(url, 'https://api.deepsource.com/graphql/');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.Authorization, `Bearer ${fixtureCredential}`);
  const { query, variables } = JSON.parse(options.body);
  assert.match(query, /^query /);
  assert.doesNotMatch(query, /\bmutation\b/);
  if (query.includes('RepositoryIdentity')) return Promise.resolve(response({ repository }));
  if (query.includes('CommitAnalysis')) {
    assert.equal(variables.sha, head);
    return Promise.resolve(response({ run: runData }));
  }
  assert.equal(variables.id, check.id);
  return Promise.resolve(response({ node: { id: check.id, issues: issueData } }));
};

await test('exact-head DeepSource issues enter the evidence index without exposing token or raw text', async () => {
  const report = await collectDeepSourceFindings(input, mock());
  assert.equal(report.complete, true);
  assert.equal(report.executionAuthorized, false);
  assert.equal(report.targets[0].headSha, head);
  assert.equal(report.targets[0].checks[0].records[0].rule, 'JS-R1005');
  assert.equal(report.targets[0].checks[0].records[0].line, 885);
  assert.equal(report.targets[0].checks[0].records[0].sourceUrl,
    'https://github.com/' + repo + '/blob/' + head + '/src/lib/a2a-runtime.ts#L885-L890');
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes(fixtureCredential), 'mock credential must not be exported');
  assert.doesNotMatch(serialized, /SECRET-DO-NOT-EXPORT/);
});

await test('wrong repository or stale commit is never accepted as findings evidence', async () => {
  const report = await collectDeepSourceFindings(input, mock({ runData: { ...run, repository: { id: 'wrong' } } }));
  assert.equal(report.complete, false);
  assert.equal(report.targets[0].state, 'unavailable');
  assert.deepEqual(report.targets[0].checks, []);
});

await test('missing token and rejected requests never imply a clean analysis', async () => {
  const absent = await collectDeepSourceFindings({ ...input, token: '' }, () => { throw Error('must not call'); });
  assert.equal(absent.state, 'not-configured');
  assert.equal(absent.complete, false);
  const rejected = await collectDeepSourceFindings(input, () => Promise.resolve(new Response('{}', { status: 401 })));
  assert.equal(rejected.state, 'unavailable');
  assert.equal(rejected.complete, false);
});

await test('GraphQL errors, unfinished runs and incomplete inventories fail closed', async () => {
  const unfinished = await collectDeepSourceFindings(input, mock({ runData: { ...run, finishedAt: null } }));
  assert.equal(unfinished.complete, false);
  const truncated = await collectDeepSourceFindings(input, mock({ issueData: { ...connection([issue]), totalCount: 2 } }));
  assert.equal(truncated.complete, false);
  const error = await collectDeepSourceFindings(input, () => Promise.resolve(new Response(JSON.stringify({ errors: [{ message: 'private' }] }))));
  assert.equal(error.complete, false);
  assert.doesNotMatch(JSON.stringify(error), /private/);
});

await test('finished failed or unknown DeepSource analysis never counts as complete', async () => {
  for (const status of ['FAILURE', 'UNKNOWN', null]) {
    const report = await collectDeepSourceFindings(input, mock({ runData: { ...run, status } }));
    assert.equal(report.complete, false);
    assert.equal(report.targets[0].complete, false);
    assert.equal(report.targets[0].state, 'incomplete');
    assert.equal(report.targets[0].runStatus, status);
  }
});

await test('valid special filenames retain coordinates; invalid locators make DeepSource incomplete', async () => {
  const special = 'src/@scope/(example).ts';
  for (const path of [special, 'src/../private.ts', 'src/control\u0085.ts', 'src\\windows.ts', '/absolute.ts', 'C:/absolute.ts']) {
    const report = await collectDeepSourceFindings(input, mock({ issueData: connection([{ ...issue, path }]) }));
    const usable = path === special;
    assert.equal(report.complete, usable, path);
    const result = report.targets[0].checks[0];
    assert.equal(result.complete, usable);
    assert.equal(result.records[0].path, usable ? special : null);
  }
});

await test('drops observed findings if the PR advances during the DeepSource read', async () => {
  let reads = 0;
  const report = await collectDeepSourceFindings({ ...input, get: async () => ({ data: ++reads === 1 ?
    pull : { ...pull, head: { ...pull.head, sha: 'b'.repeat(40) } } }) }, mock());
  assert.equal(reads, 2);
  assert.equal(report.complete, false);
  assert.equal(report.targets[0].state, 'stale');
  assert.deepEqual(report.targets[0].checks, []);
});

await test('a missing or denied GitHub read cannot substantiate a current PR finding', async () => {
  for (const get of [undefined, async () => { throw Error('read denied'); }]) {
    const report = await collectDeepSourceFindings({ ...input, get }, mock());
    assert.equal(report.complete, false);
    assert.equal(report.targets[0].state, 'unavailable');
    assert.deepEqual(report.targets[0].checks, []);
  }
});
