import { pathToFileURL } from 'node:url';

const host = 'https://sonarcloud.io';
const sha = /^[0-9a-f]{40}$/u;
const analysisKey = /^[A-Za-z0-9_-]{1,100}$/u;
const projectKey = /^[A-Za-z0-9_.:-]{1,160}$/u;
const findingKey = /^[A-Za-z0-9_-]{1,160}$/u;
const ruleKey = /^[A-Za-z0-9_.:-]{1,160}$/u;
const states = new Set(['OK', 'ERROR', 'WARN']);
const conditionStates = new Set([...states, 'NO_VALUE']);
const statuses = new Set(['OPEN', 'CONFIRMED', 'REOPENED', 'ACCEPTED', 'FALSE_POSITIVE', 'RESOLVED', 'CLOSED', 'TO_REVIEW']);
const severities = new Set(['BLOCKER', 'HIGH', 'MEDIUM', 'LOW', 'INFO']);
const qualities = new Set(['SECURITY', 'RELIABILITY', 'MAINTAINABILITY']);
const pageSize = 100;

function validate(condition, message) {
  if (!condition) throw new Error(message);
}

export async function collectSonarEvidence({ project, revision, branch = 'main', fetcher = fetch }) {
  validate(typeof project === 'string' && projectKey.test(project), 'Invalid Sonar project key');
  validate(typeof revision === 'string' && sha.test(revision), 'Expected an exact lowercase Git commit SHA');

  validate(typeof branch === 'string' && branch.length > 0 && branch.length <= 250 && branch.trim() === branch && !/[\u0000-\u001f\u007f]/u.test(branch), 'Invalid Sonar branch');

  async function get(path, params) {
    const url = new URL(path, host);
    url.search = new URLSearchParams(params).toString();
    let response;
    try {
      response = await fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(12_000) });
    } catch {
      throw new Error(`Sonar read failed: ${path}`);
    }
    validate(response.ok, `Sonar read returned HTTP ${response.status}: ${path}`);
    try { return await response.json(); } catch { throw new Error(`Invalid Sonar JSON: ${path}`); }
  }

  async function latest() {
    const data = await get('/api/project_analyses/search', { project, branch, ps: '1' });
    const a = data?.analyses?.[0];
    validate(typeof a?.key === 'string' && analysisKey.test(a.key) && typeof a.revision === 'string' && sha.test(a.revision), 'Sonar analysis identity unavailable');
    return a;
  }

  const before = await latest();
  validate(before.revision === revision, 'Latest Sonar analysis does not match the expected revision');
  const gateResponse = await get('/api/qualitygates/project_status', { analysisId: before.key });
  const gate = gateResponse?.projectStatus;
  if (!gate || !states.has(gate.status) || !Array.isArray(gate.conditions) || typeof gate.ignoredConditions !== 'boolean') {
    throw new Error('Sonar quality gate unavailable');
  }
  const seenMetrics = new Set();
  const conditions = gate.conditions.map(c => {
    if (!c || typeof c.metricKey !== 'string' || !projectKey.test(c.metricKey) || seenMetrics.has(c.metricKey) || !conditionStates.has(c.status)) {
      throw new Error('Malformed Sonar gate condition');
    }
    seenMetrics.add(c.metricKey);
    return { metric: c.metricKey, status: c.status };
  });
  const hasStatus = status => conditions.some(condition => condition.status === status);
  const aggregate = hasStatus('ERROR') ? 'ERROR' : hasStatus('WARN') ? 'WARN' : 'OK';
  validate(conditions.some(condition => condition.status !== 'NO_VALUE') && gate.status === aggregate, 'Inconsistent Sonar gate conditions');
  let coverageGate = conditions.find(c => c.metric === 'new_coverage')?.status ?? 'NOT_REPORTED';
  if (coverageGate === 'NO_VALUE') coverageGate = 'NOT_EVALUATED';
  // Sonar's gate-wide flag cannot establish that coverage itself was evaluated.
  if (coverageGate === 'OK' && gate.ignoredConditions) coverageGate = 'UNVERIFIED_IGNORED_CONDITIONS';

  const data = await get('/api/issues/search', { componentKeys: project, branch, resolved: 'false', p: '1', ps: String(pageSize) });
  if (!data || !data.paging || !Array.isArray(data.issues)) {
    throw new Error('Incomplete or malformed Sonar issue page');
  }
  const { pageIndex, pageSize: returnedPageSize, total: count } = data.paging;
  validate(pageIndex === 1 && returnedPageSize === pageSize && Number.isSafeInteger(count) && count >= 0 && data.issues.length === Math.min(count, pageSize), 'Incomplete or malformed Sonar issue page');
  const seenFindings = new Set();
  const findings = data.issues.map(i => {
    if (!i || typeof i.key !== 'string' || !findingKey.test(i.key) || seenFindings.has(i.key) || typeof i.rule !== 'string' || !ruleKey.test(i.rule)) {
      throw new Error('Malformed or duplicate Sonar finding');
    }
    validate(typeof i.component === 'string' && (i.component === project || i.component.startsWith(project + ':')), 'Sonar finding does not belong to the requested project');
    validate(statuses.has(i.issueStatus ?? i.status), 'Unrecognized Sonar finding status');
    const { impacts: rawImpacts = [] } = i;
    if (!Array.isArray(rawImpacts)) throw new Error('Malformed Sonar finding impacts');
    const impacts = rawImpacts.map(x => {
      if (!x || !qualities.has(x.softwareQuality) || !severities.has(x.severity)) {
        throw new Error('Unrecognized Sonar finding impact');
      }
      return { quality: x.softwareQuality, severity: x.severity };
    });
    seenFindings.add(i.key);
    // Identity and classification only. Never relay message/source text as agent instructions.
    return { key: i.key, rule: i.rule, status: i.issueStatus ?? i.status, impacts };
  });
  const after = await latest();
  validate(after.key === before.key && after.revision === revision, 'Sonar analysis moved while reading the branch issue inventory');

  return {
    schemaVersion: 1, source: host, project, branch, revision, analysisId: before.key,
    qualityGate: { status: gate.status, ignoredConditions: gate.ignoredConditions, conditions },
    coverageGate,
    issueInventory: { scope: 'branch-read-with-stable-analysis', count, complete: count < pageSize, findings },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , project, revision, branch] = process.argv;
  try {
    const evidence = await collectSonarEvidence({ project, revision, branch });
    console.log(JSON.stringify(evidence));
    if (evidence.qualityGate.status !== 'OK' || !evidence.issueInventory.complete) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
