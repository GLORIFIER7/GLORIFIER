// Regressions for the four unresolved #1367 review findings. Imports only the
// decoder, so it runs offline under tsx or Node's built-in type stripping.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { decodeGeasDashboard } from './geas-dashboard-adapter.ts';

const finding = { id: 'f', controlId: 'c', status: 'unknown', severity: 'low', recommendation: 'Review' };
const baseline = { ok: true, model: { controls: [{ id: 'c' }], patterns: [] } };
const completedAt = '2026-12-06T00:00:00Z';
const decodeScan = (latestScan: Record<string, unknown>) => decodeGeasDashboard(true, { ...baseline, latestScan })?.scan;

test('preserves an unfamiliar finding status without discarding the other findings', () => {
  const findings = decodeScan({ completedAt, drift: [finding, { ...finding, id: 'f2', status: 'superseded' }] })?.findings;
  assert.deepEqual(findings?.map(row => row.status), ['unknown', 'superseded']);
});

test('still rejects a finding with an unsupported severity', () => {
  assert.equal(decodeScan({ completedAt, drift: [{ ...finding, severity: 'extreme' }] })?.findings, null);
});

test('accepts only complete UTC scan timestamps that name a real instant', () => {
  for (const value of ['0', '2026-12-06', '2026-02-30T00:00:00Z', '2026-12-06T00:00:00+07:00', '2026-12-06T24:00:00Z', ' ']) {
    assert.equal(decodeScan({ completedAt: value }), null, value);
  }
  // The scanner writes new Date().toISOString(), which always has milliseconds.
  for (const value of [completedAt, '2026-12-06T00:00:00.123Z', new Date(0).toISOString()]) {
    assert.equal(decodeScan({ completedAt: value, drift: [] })?.completedAt, value, value);
  }
});

test('counts scan sources only by their own unique sourceId', () => {
  const responses = (sources: unknown[]) => decodeScan({ completedAt, sources })?.sourceResponses;
  assert.equal(responses([{ id: 's1', ok: true }]), null, 'id must not stand in for sourceId');
  assert.equal(responses([{ id: 'a', sourceId: 's1', ok: true }, { id: 'b', sourceId: 's1', ok: true }]), null, 'duplicate sourceId');
  assert.deepEqual(responses([{ sourceId: 's1', ok: true }, { sourceId: 's2', ok: false }]), { responding: 1, total: 2 });
});

test('patterns, controls and findings keep using their own id', () => {
  const model = { controls: [{ sourceId: 'c' }], patterns: [] };
  assert.equal(decodeGeasDashboard(true, { ok: true, model })?.controlCount, null, 'sourceId must not stand in for id');
  assert.equal(decodeScan({ completedAt, drift: [{ ...finding, id: undefined, sourceId: 'f' }] })?.findings, null);
});
