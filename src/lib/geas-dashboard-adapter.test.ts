import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeGeasDashboard } from './geas-dashboard-adapter.ts';

const finding = { id: 'f', controlId: 'c', status: 'unknown', severity: 'low', recommendation: 'Review' };
const baseline = { ok: true, model: { controls: [{ id: 'c' }], patterns: [], drift: [finding] } };
const completedAt = '2026-12-06T00:00:00Z';

test('does not treat unsuccessful HTTP or an unknown envelope as dashboard evidence', () => {
  for (const input of [null, {}, { ...baseline, ok: false }]) assert.equal(decodeGeasDashboard(true, input), null);
  assert.equal(decodeGeasDashboard(false, baseline), null);
});
test('never treats configured drift as observed or unavailability as zero', () => {
  assert.deepEqual(decodeGeasDashboard(true, baseline), { patterns: [], controlCount: 1, scan: null });
  assert.deepEqual(decodeGeasDashboard(true, { ok: true, model: {} }), {
    patterns: null, controlCount: null, scan: null,
  });
  assert.equal(decodeGeasDashboard(true, { ...baseline, latestScan: { completedAt: 'bad' } })?.scan, null);
});
test('preserves valid empty observations and uses strict booleans for counts', () => {
  const scan = { completedAt, sources: [{ sourceId: 's1', ok: true }, { sourceId: 's2', ok: false }], drift: [] };
  assert.deepEqual(decodeGeasDashboard(true, { ...baseline, latestScan: scan })?.scan, {
    completedAt, sourceResponses: { total: 2, responding: 1 }, findings: [],
  });
  assert.equal(decodeGeasDashboard(true, { ...baseline, latestScan: {
    ...scan, sources: [{ sourceId: 's1', ok: 'false' }], drift: [finding, finding],
  } })?.scan?.sourceResponses, null);
  assert.equal(decodeGeasDashboard(true, { ...baseline, latestScan: {
    ...scan, drift: [finding, finding],
  } })?.scan?.findings, null);
});
test('retains unknown findings and suppresses unsupported or credential-bearing evidence links', () => {
  const pattern = { id: 'p', domain: 'domain', title: 'Title', pattern: 'Text' };
  const urls = ['javascript:void(0)', 'https://user:pass@host.test/', 'https://host.test/'];
  const model = { ...baseline.model, patterns: urls.map((evidenceUrl, id) => ({ ...pattern, id: String(id), evidenceUrl })) };
  const result = decodeGeasDashboard(true, { ...baseline, model, latestScan: { completedAt, drift: [finding] } });
  assert.deepEqual(result?.patterns?.map(row => row.evidenceUrl), [null, null, urls[2]]);
  assert.equal(result?.scan?.findings?.[0].status, 'unknown');
});

test('accepts the protected GET route envelope and current GEAS scan statuses', () => {
  // Shape matches server.ts GET /api/governance/geas/architecture and
  // ArchitectureScanResult in src/lib/governance/geas-architecture-scientist.ts.
  const statuses = ['aligned', 'partial', 'drift', 'unknown'] as const;
  const severities = ['low', 'medium', 'high', 'critical'] as const;
  const latestScan = {
    scanId: 'geas-scan-fixture',
    startedAt: '2026-12-05T23:59:00Z',
    completedAt,
    sources: [{
      sourceId: 'source-fixture', ok: true, status: 200, contentHash: null,
      observedAt: completedAt, evidenceExcerpt: null, evidenceStatus: 'source-available',
    }],
    drift: statuses.map((status, i) => ({
      ...finding, id: 'finding-' + i, status, severity: severities[i],
      intended: 'Expected', observed: 'Fixture', evidenceRefs: [], createdAt: completedAt,
    })),
  };
  const decoded = decodeGeasDashboard(true, { ...baseline, latestScan });
  assert.equal(decoded?.scan?.completedAt, completedAt);
  assert.deepEqual(decoded?.scan?.sourceResponses, { responding: 1, total: 1 });
  assert.deepEqual(decoded?.scan?.findings?.map(row => row.status), statuses);
  assert.deepEqual(decoded?.scan?.findings?.map(row => row.severity), severities);
});
