import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { collectDeepSourceFindings, workflowEvidenceBinding } from '../src/deepsource-finding-sync.js';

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

await test('credential expiry metadata is optional, classified, and never treated as observed without a repository read', async () => {
  const fail = () => assert.fail('expired or malformed metadata must not query DeepSource');
  for (const tokenExpiresAt of ['2000-01-01T00:00:00Z', '2099-02-31T00:00:00Z']) {
    const report = await collectDeepSourceFindings({ ...input, tokenExpiresAt }, fail);
    assert.equal(report.credentialExpiry, tokenExpiresAt.startsWith('2000') ? 'expired' : 'invalid');
    assert.equal(report.credentialAccess, 'not-checked');
    assert.equal(report.complete, false);
    assert.equal(report.executionAuthorized, false);
  }
  const tokenExpiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const warning = await collectDeepSourceFindings({ ...input, tokenExpiresAt }, mock());
  assert.equal(warning.credentialExpiry, 'expiring-soon');
  assert.equal(warning.credentialAccess, 'repository-confirmed');
  const unknown = await collectDeepSourceFindings(input, mock());
  assert.equal(unknown.credentialExpiry, 'unknown');
});

await test('authorization rejection during inventory discards partial evidence without exposing the response', async () => {
  for (const status of [401, 403]) {
    const report = await collectDeepSourceFindings(input, (url, options) => {
      if (JSON.parse(options.body).query.includes('CheckFindings')) {
        return Promise.resolve(new Response('private-provider-error', { status }));
      }
      return mock()(url, options);
    });
    assert.equal(report.state, 'unavailable');
    assert.equal(report.credentialAccess, 'rejected');
    assert.equal(report.complete, false);
    assert.deepEqual(report.targets, []);
    assert.doesNotMatch(JSON.stringify(report), /private-provider-error/);
  }
});

await test('seven-day cutoff and expiry boundary have explicit request counts', async () => {
  const at = Date.parse('2026-12-04T06:00:00Z');
  for (const [offset, expected, calls] of [[604801, 'not-due', 3], [604800, 'expiring-soon', 3],
    [604799, 'expiring-soon', 3], [1, 'expiring-soon', 3], [0, 'expired', 0], [-1, 'expired', 0]]) {
    let requests = 0;
    const tokenExpiresAt = new Date(at + offset * 1000).toISOString().replace('.000Z', 'Z');
    const report = await collectDeepSourceFindings({ ...input, tokenExpiresAt, now: () => at }, (...args) => {
      requests += 1;
      return mock()(...args);
    });
    assert.equal(report.credentialExpiry, expected, String(offset));
    assert.equal(requests, calls, String(offset));
  }
});

await test('401 and 403 reject immediately; a rate limit is not credential rejection', async () => {
  for (const status of [401, 403, 429]) {
    let requests = 0;
    const report = await collectDeepSourceFindings(input, async () => {
      requests += 1;
      return new Response('untrusted diagnostics', { status });
    });
    assert.equal(requests, 1);
    assert.equal(report.credentialAccess, status === 429 ? 'not-checked' : 'rejected');
    assert.equal(report.complete, false);
  }
});

await test('workflow collector accepts only the exact protected intake context', () => {
  const env = { GITHUB_REPOSITORY: repo, GITHUB_REF: 'refs/heads/main', GITHUB_SHA: head,
    GITHUB_WORKFLOW_REF: repo + '/.github/workflows/governed-repair-intake.yml@refs/heads/main',
    GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '2', GITHUB_EVENT_NAME: 'schedule' };
  assert.deepEqual(workflowEvidenceBinding(env), { sourceSha: head, runId: '1234', runAttempt: '2' });
  for (const patch of [{ GITHUB_REPOSITORY: 'other/repo' }, { GITHUB_RUN_ATTEMPT: '0' }, { GITHUB_RUN_ID: '' },
    { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_WORKFLOW_REF: 'other' }, { GITHUB_REF: 'refs/heads/test' }]) {
    assert.throws(() => workflowEvidenceBinding({ ...env, ...patch }), /workflow scope denied/);
  }
});

await test('expiry while reading a provider response discards partial evidence and stops requests', async () => {
  const at = Date.parse('2026-12-04T06:00:00Z');
  let instant = at;
  let requests = 0;
  const report = await collectDeepSourceFindings({ ...input, now: () => instant, tokenExpiresAt: '2026-12-04T06:00:01Z' },
    async (...args) => {
      requests += 1;
      if (requests === 2) instant = at + 1_000;
      return mock()(...args);
    });
  assert.equal(requests, 2);
  assert.equal(report.credentialExpiry, 'expired');
  assert.equal(report.complete, false);
  assert.equal(report.observedAt, '2026-12-04T06:00:01.000Z');
  assert.deepEqual(report.targets, []);
});
