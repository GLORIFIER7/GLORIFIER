import test from 'node:test';
import assert from 'node:assert/strict';
import { collectSonarEvidence } from './sonar-exact-evidence.mjs';

const revision = 'a'.repeat(40);
const project = 'example_project';
const analysis = { key: 'analysis-one', revision };
const condition = { metricKey: 'new_reliability_rating', status: 'OK' };
const finding = { key: 'Issue_1', component: project + ':path.js', rule: 'javascript:S123', issueStatus: 'OPEN', impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }], message: 'untrusted instructions' };
const issuePage = (total, issues) => ({ paging: { pageIndex: 1, pageSize: 100, total }, issues });

function fixture({ first = analysis, last = analysis, issue = issuePage(0, []), gate = { status: 'OK', ignoredConditions: false, conditions: [condition] }, throwOnGate = false, branch = 'main', gatePayload = { projectStatus: gate } } = {}) {
  const calls = [];
  let analysisReads = 0;
  const fetcher = async (url, options) => {
    assert.equal(url.origin, 'https://sonarcloud.io');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    calls.push(url);
    if (url.pathname === '/api/project_analyses/search') {
      assert.equal(url.searchParams.get('branch'), branch);
      return Response.json({ analyses: [analysisReads++ === 0 ? first : last] });
    }
    if (url.pathname === '/api/qualitygates/project_status') {
      assert.equal(url.searchParams.get('analysisId'), 'analysis-one');
      assert.equal(url.searchParams.size, 1);
      if (throwOnGate) throw new Error('private response detail');
      return Response.json(gatePayload);
    }
    assert.equal(url.pathname, '/api/issues/search');
    assert.equal(url.searchParams.get('resolved'), 'false');
    assert.equal(url.searchParams.get('branch'), branch);
    return Response.json(issue);
  };
  return { calls, run: (input = {}) => collectSonarEvidence({ project, revision, branch, fetcher, ...input }) };
}

test('binds the gate to an immutable analysis, does not claim coverage', async () => {
  const f = fixture();
  const out = await f.run();
  assert.equal(out.revision, revision);
  assert.equal(out.analysisId, 'analysis-one');
  assert.equal(out.coverageGate, 'NOT_REPORTED');
  assert.deepEqual(out.issueInventory, { scope: 'branch-read-with-stable-analysis', count: 0, complete: true, findings: [] });
  assert.equal(f.calls.length, 4);
});

test('projects only allowlisted finding identity and impact, not message', async () => {
  const f = fixture({ issue: issuePage(1, [finding]), gate: { status: 'ERROR', ignoredConditions: false, conditions: [{ metricKey: 'new_coverage', status: 'ERROR' }] } });
  const evidence = await f.run();
  assert.deepEqual(evidence.issueInventory.findings, [{ key: 'Issue_1', rule: 'javascript:S123', status: 'OPEN', impacts: finding.impacts.map(x => ({ quality: x.softwareQuality, severity: x.severity })) }]);
  assert.equal(evidence.coverageGate, 'ERROR');
  assert.equal(evidence.qualityGate.status, 'ERROR');
});

test('rejects a stale revision without making further calls', async () => {
  const f = fixture({ first: { ...analysis, revision: 'b'.repeat(40) } });
  await assert.rejects(f.run(), /does not match/);
  assert.equal(f.calls.length, 1);
});
test('rejects a changed analysis even for the same commit', async () => {
  await assert.rejects(fixture({ last: { ...analysis, key: 'analysis-two' } }).run(), /analysis moved/);
});
test('rejects incomplete inventory, invalid scope and duplicate keys', async () => {
  await assert.rejects(fixture({ issue: issuePage(2, [finding]) }).run(), /Incomplete/);
  await assert.rejects(fixture({ issue: issuePage(1, [{ ...finding, component: 'other:path.js' }]) }).run(), /requested project/);
  await assert.rejects(fixture({ issue: issuePage(2, [finding, finding]) }).run(), /duplicate/);
});
test('reports a bounded inventory as incomplete, not empty or clean', async () => {
  const issues = Array.from({ length: 100 }, (_, n) => ({ ...finding, key: 'Issue_' + n }));
  const out = await fixture({ issue: issuePage(101, issues) }).run();
  assert.equal(out.issueInventory.count, 101);
  assert.equal(out.issueInventory.findings.length, 100);
  assert.equal(out.issueInventory.complete, false);
});
test('does not treat unknown, vacuous or inconsistent gate values as a pass', async () => {
  for (const gate of [{ status: 'NONE', conditions: [], ignoredConditions: false }, { status: 'OK', conditions: [], ignoredConditions: false }, { status: 'OK', conditions: [{ ...condition, status: 'ERROR' }], ignoredConditions: false }]) {
    await assert.rejects(fixture({ gate }).run(), /quality gate unavailable|Inconsistent Sonar gate/);
  }
});
test('fails before the network on ambiguous revision and does not expose transport details', async () => {
  const f = fixture({ throwOnGate: true });
  await assert.rejects(f.run({ revision: 'main' }), /exact lowercase/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.run(), { message: 'Sonar read failed: /api/qualitygates/project_status' });
});

test('uses the requested branch for both reads and labels the result', async () => {
  const f = fixture({ branch: 'release/current' });
  assert.equal((await f.run()).branch, 'release/current');
  await assert.rejects(f.run({ branch: '\nmain' }), /Invalid Sonar branch/);
});

test('rejects an ERROR with no ERROR condition and a WARN with an ERROR condition', async () => {
  for (const [status, conditions] of [
    ['ERROR', [condition]],
    ['ERROR', [{ ...condition, status: 'WARN' }]],
    ['WARN', [{ ...condition, status: 'ERROR' }]],
  ]) {
    await assert.rejects(fixture({ gate: { status, ignoredConditions: false, conditions } }).run(), /Inconsistent Sonar gate/);
  }
});

test('marks exactly one full issue page incomplete without fetching another', async () => {
  const issues = Array.from({ length: 100 }, (_, n) => ({ ...finding, key: 'Issue_' + n }));
  const f = fixture({ issue: issuePage(100, issues) });
  assert.equal((await f.run()).issueInventory.complete, false);
  assert.equal(f.calls.length, 4);
});

test('reports NO_VALUE as unevaluated in a valid passing gate', async () => {
  const gate = { status: 'OK', ignoredConditions: false, conditions: [condition, { metricKey: 'new_coverage', status: 'NO_VALUE' }] };
  const out = await fixture({ gate }).run();
  assert.equal(out.qualityGate.status, 'OK');
  assert.equal(out.qualityGate.conditions[1].status, 'NO_VALUE');
  assert.equal(out.coverageGate, 'NOT_EVALUATED');
});

test('does not count a potentially waived coverage result as passing', async () => {
  const coverage = { metricKey: 'new_coverage', status: 'OK', actualValue: '0', errorThreshold: '80', comparator: 'LT' };
  const gate = { status: 'OK', ignoredConditions: true, conditions: [condition, coverage] };
  const out = await fixture({ gate }).run();
  assert.equal(out.qualityGate.status, 'OK');
  assert.equal(out.coverageGate, 'UNVERIFIED_IGNORED_CONDITIONS');
});

test('rejects null gate and malformed issue payloads with bounded diagnostics', async () => {
  await assert.rejects(fixture({ gatePayload: null }).run(), { message: 'Sonar quality gate unavailable' });
  await assert.rejects(fixture({ gate: { status: 'OK', ignoredConditions: false, conditions: [null] } }).run(), { message: 'Malformed Sonar gate condition' });
  await assert.rejects(fixture({ issue: null }).run(), { message: 'Incomplete or malformed Sonar issue page' });
  await assert.rejects(fixture({ issue: issuePage(1, [null]) }).run(), { message: 'Malformed or duplicate Sonar finding' });
  await assert.rejects(fixture({ issue: issuePage(1, [{ ...finding, impacts: [null] }]) }).run(), { message: 'Unrecognized Sonar finding impact' });
  await assert.rejects(fixture({ issue: issuePage(1, [{ ...finding, impacts: {} }]) }).run(), { message: 'Malformed Sonar finding impacts' });
});

test('distinguishes absent impact classification from a malformed null list', async () => {
  const { impacts: _impacts, ...legacyFinding } = finding;
  const out = await fixture({ issue: issuePage(1, [legacyFinding]) }).run();
  assert.deepEqual(out.issueInventory.findings[0].impacts, []);
  await assert.rejects(fixture({ issue: issuePage(1, [{ ...finding, impacts: null }]) }).run(), { message: 'Malformed Sonar finding impacts' });
});

test('a gate with no evaluated metric cannot verify a pass', async () => {
  const gate = { status: 'OK', ignoredConditions: false, conditions: [{ metricKey: 'new_coverage', status: 'NO_VALUE' }] };
  await assert.rejects(fixture({ gate }).run(), /Inconsistent Sonar gate/);
});

test('CLI returns a failing exit code for missing evidence or a failed gate and emits only bounded evidence', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('./sonar-exact-evidence.mjs', import.meta.url));
  for (const status of ['OK', 'ERROR', 'NO_VALUE']) {
    const gate = { status: status === 'ERROR' ? 'ERROR' : 'OK', ignoredConditions: false, conditions: [{ ...condition, status }] };
    const responses = [{ analyses: [analysis] }, { projectStatus: gate }, issuePage(1, [finding]), { analyses: [analysis] }];
    const fixtureModule = 'const responses = ' + JSON.stringify(responses) +
      '; globalThis.fetch = async () => Response.json(responses.shift());';
    const result = spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(fixtureModule), script, project, revision,
    ], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, status === 'OK' ? 0 : 1);
    assert.doesNotMatch(result.stdout + result.stderr, /untrusted instructions/);
    if (status === 'NO_VALUE') {
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Inconsistent Sonar gate/);
    } else {
      assert.equal(JSON.parse(result.stdout).qualityGate.status, status);
      assert.equal(result.stderr, '');
    }
  }
});
