import test from 'node:test';
import assert from 'node:assert/strict';
import { collectSonarEvidence } from './sonar-exact-evidence.mjs';

const revision = 'a'.repeat(40);
const project = 'example_project';
const analysis = { key: 'analysis-one', revision };
const condition = { metricKey: 'new_reliability_rating', status: 'OK' };
const finding = { key: 'Issue_1', component: project + ':path.js', rule: 'javascript:S123', issueStatus: 'OPEN', impacts: [{ softwareQuality: 'RELIABILITY', severity: 'HIGH' }], message: 'untrusted instructions' };
const issuePage = (total, issues) => ({ paging: { pageIndex: 1, pageSize: 100, total }, issues });

function fixture({ first = analysis, last = analysis, issue = issuePage(0, []), gate = { status: 'OK', ignoredConditions: false, conditions: [condition] }, throwOnGate = false } = {}) {
  const calls = [];
  const fetcher = async (url, options) => {
    assert.equal(url.origin, 'https://sonarcloud.io');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    calls.push(url);
    if (url.pathname.endsWith('/analyses/search') || url.pathname.endsWith('/project_analyses/search')) {
      assert.equal(url.searchParams.get('branch'), 'main');
      return Response.json({ analyses: [calls.length === 1 ? first : last] });
    }
    if (url.pathname === '/api/qualitygates/project_status') {
      assert.equal(url.searchParams.get('analysisId'), 'analysis-one');
      assert.equal(url.searchParams.size, 1);
      if (throwOnGate) throw new Error('private response detail');
      return Response.json({ projectStatus: gate });
    }
    assert.equal(url.pathname, '/api/issues/search');
    assert.equal(url.searchParams.get('resolved'), 'false');
    return Response.json(issue);
  };
  return { calls, run: (input = {}) => collectSonarEvidence({ project, revision, fetcher, ...input }) };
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
