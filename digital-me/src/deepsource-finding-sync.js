// Fixed-scope, query-only DeepSource Cloud API adapter. Never export raw issue
// text, API error bodies, tokens, or any authorization decision.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createFindingReadApi } from './security-finding-sync.mjs';

const REPO = 'GLORIFIER7/GLORIFIER';
const ENDPOINT = 'https://api.deepsource.com/graphql/';
const MAX_TARGETS = 12;
const MAX_PAGES = 5;
const REPOSITORY_QUERY = 'query RepositoryIdentity { repository(name:"GLORIFIER",login:"GLORIFIER7",vcsProvider:GITHUB) { id name vcsProvider defaultBranch isActivated } }';
const RUN_QUERY = 'query CommitAnalysis($sha:String!,$after:String) { run(commitOid:$sha) { id runUid commitOid status finishedAt repository { id } checks(first:30,after:$after) { totalCount pageInfo { hasNextPage endCursor } edges { node { id status analyzer { shortcode } summary { occurrencesIntroduced occurrencesResolved occurrencesSuppressed } } } } } }';
const ISSUE_QUERY = 'query CheckFindings($id:ID!,$after:String) { node(id:$id) { ... on Check { id issues(first:100,after:$after) { totalCount pageInfo { hasNextPage endCursor } edges { node { id shortcode path beginLine endLine severity category source isSuppressed } } } } } }';
const validSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_+\/=-]{1,250}$/.test(value);
const atom = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,100}$/.test(value) ? value : null;
// Repository-relative display data only; never use a locator as a local filename.
const safePath = value => typeof value === 'string' && value.length > 0 && value.length <= 250 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u.test(value) && !/^[A-Za-z]:/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..') ? value : null;
const line = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const finished = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

const createReader = (token, fetcher) => {
  const deadline = Date.now() + 120000;
  let remaining = 100;
  return async (query, variables = {}) => {
    if (--remaining < 0 || Date.now() >= deadline) throw Error('read budget');
    const response = await fetcher(ENDPOINT, {
      method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1, Math.min(10000, deadline - Date.now()))),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw Error('API unavailable');
    const body = await response.json();
    if (!body?.data || body.errors?.length) throw Error('GraphQL unavailable');
    return body.data;
  };
};

const readConnection = async readPage => {
  const rows = [];
  const ids = new Set();
  const cursors = new Set();
  let cursor = null;
  let expected = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await readPage(cursor);
    if (!Array.isArray(result?.edges) || count(result.totalCount) === null ||
      typeof result.pageInfo?.hasNextPage !== 'boolean') throw Error('invalid inventory');
    if (expected !== null && expected !== result.totalCount) throw Error('changed inventory');
    expected = result.totalCount;
    for (const edge of result.edges) {
      const row = edge?.node;
      if (!validId(row?.id) || ids.has(row.id)) throw Error('invalid identity');
      ids.add(row.id);
      rows.push(row);
    }
    if (!result.pageInfo.hasNextPage) {
      if (rows.length !== expected) throw Error('incomplete inventory');
      return rows;
    }
    cursor = result.pageInfo.endCursor;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 1000 || cursors.has(cursor)) throw Error('invalid cursor');
    cursors.add(cursor);
  }
  throw Error('inventory exceeds budget');
};

const sourceUrl = (headSha, path, start, end) => {
  if (path === null) return null;
  const fragment = start === null ? '' : '#L' + start + (end !== null && end > start ? '-L' + end : '');
  return 'https://github.com/' + REPO + '/blob/' + headSha + '/' + path.split('/').map(encodeURIComponent).join('/') + fragment;
};

const record = (issue, headSha) => ({
  id: issue.id, source: 'deepsource', kind: 'analysis-issue', rule: atom(issue.shortcode),
  path: safePath(issue.path), line: line(issue.beginLine), endLine: line(issue.endLine),
  severity: atom(issue.severity), category: atom(issue.category), issueSource: atom(issue.source),
  suppressed: typeof issue.isSuppressed === 'boolean' ? issue.isSuppressed : null,
  headBinding: 'exact', sourceUrl: sourceUrl(headSha, safePath(issue.path), line(issue.beginLine), line(issue.endLine)),
});

const readCheck = async (read, check, headSha) => {
  const report = { id: check.id, analyzer: atom(check.analyzer?.shortcode), status: atom(check.status),
    introduced: count(check.summary?.occurrencesIntroduced), resolved: count(check.summary?.occurrencesResolved),
    suppressed: count(check.summary?.occurrencesSuppressed), complete: false, records: [] };
  try {
    const issues = await readConnection(async after => {
      const node = (await read(ISSUE_QUERY, { id: check.id, after })).node;
      if (node?.id !== check.id) throw Error('check mismatch');
      return node.issues;
    });
    const records = issues.map(issue => record(issue, headSha));
    return { ...report, complete: records.every(issue => issue.path !== null), records };
  } catch {
    return report;
  }
};

const readTarget = async (read, repositoryId, target) => {
  const report = { ...target, state: 'unavailable', complete: false, checks: [] };
  let identity;
  try {
    const checks = await readConnection(async after => {
      const run = (await read(RUN_QUERY, { sha: target.headSha, after })).run;
      if (!validId(run?.id) || run.commitOid !== target.headSha || run.repository?.id !== repositoryId) throw Error('run mismatch');
      if (!finished(run.finishedAt)) throw Error('run unfinished');
      if (identity && (identity.id !== run.id || identity.finishedAt !== run.finishedAt || identity.status !== run.status)) throw Error('run changed');
      identity = run;
      return run.checks;
    });
    for (const check of checks) report.checks.push(await readCheck(read, check, target.headSha));
    // AnalysisRunStatus.SUCCESS means the scan finished successfully, not that its findings passed.
    const complete = identity.status === 'SUCCESS' && checks.length > 0 && report.checks.every(check => check.complete);
    return { ...report, state: complete ? 'observed' : 'incomplete', complete, runStatus: atom(identity.status), runUid: atom(identity.runUid) };
  } catch {
    return report;
  }
};

const validTarget = target => validSha(target?.headSha) &&
  (target.number === null || (Number.isSafeInteger(target.number) && target.number > 0));

const checkCurrentPull = async (get, target) => {
  if (target.number === null) return 'current'; // Main is an explicit workflow commit, not a PR snapshot.
  if (typeof get !== 'function') return 'unavailable';
  try {
    const { data } = await get('/repos/' + REPO + '/pulls/' + target.number);
    if (data?.number !== target.number || data.base?.repo?.full_name !== REPO ||
        !validSha(data.head?.sha)) return 'unavailable';
    return data.state === 'open' && data.head.sha === target.headSha ? 'current' : 'stale';
  } catch {
    return 'unavailable';
  }
};

export const collectDeepSourceFindings = async ({ repository, targets, token, get }, fetcher = fetch) => {
  if (repository !== REPO || !Array.isArray(targets) || targets.length > 101 || !targets.every(validTarget)) throw Error('scope denied');
  const report = { schemaVersion: 'glorifier-deepsource-finding-index/v1', repository: REPO,
    observedAt: new Date().toISOString(), state: 'not-configured', complete: false,
    executionAuthorized: false, approvalAuthorized: false, mergeAuthorized: false,
    requestedTargets: targets.length, inspectedTargets: 0, targets: [] };
  if (typeof token !== 'string' || !token.trim()) return report;
  const read = createReader(token, fetcher);
  try {
    const identity = (await read(REPOSITORY_QUERY)).repository;
    if (!validId(identity?.id) || identity.name !== 'GLORIFIER' || identity.vcsProvider !== 'GITHUB' ||
      identity.defaultBranch !== 'main' || identity.isActivated !== true) throw Error('repository mismatch');
    for (const target of targets.slice(0, MAX_TARGETS)) {
      let state = await checkCurrentPull(get, target);
      if (state === 'current') {
        const result = await readTarget(read, identity.id, target);
        state = await checkCurrentPull(get, target);
        if (state === 'current') {
          report.targets.push(result);
          continue;
        }
      }
      report.targets.push({ ...target, state, complete: false, checks: [] });
    }
    const complete = targets.length > 0 && targets.length <= MAX_TARGETS && report.targets.every(target => target.complete);
    return { ...report, state: complete ? 'observed' : 'incomplete', complete, inspectedTargets: report.targets.length };
  } catch {
    return { ...report, state: 'unavailable' };
  }
};

const main = async () => {
  const [pullFile, reportFile] = process.argv.slice(2);
  if (!pullFile || !reportFile || process.env.GITHUB_REPOSITORY !== REPO ||
      process.env.GITHUB_REF !== 'refs/heads/main' || !validSha(process.env.GITHUB_SHA)) throw Error('CLI scope denied');
  const pulls = JSON.parse(await readFile(pullFile, 'utf8'));
  if (!Array.isArray(pulls)) throw Error('invalid pull inventory');
  const targets = [{ number: null, headSha: process.env.GITHUB_SHA },
    ...pulls.map(pull => ({ number: pull.number, headSha: pull.headRefOid }))];
  const ghToken = process.env.GH_TOKEN;
  const get = ghToken?.trim() ? createFindingReadApi(ghToken) : undefined;
  const report = await collectDeepSourceFindings({ repository: REPO, targets, token: process.env.DEEPSOURCE_API_TOKEN, get });
  await writeFile(reportFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ status: report.state, complete: report.complete, inspectedTargets: report.inspectedTargets }));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('DeepSource findings collection unavailable'); process.exitCode = 1; });
}
