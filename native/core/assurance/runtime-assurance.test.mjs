// Offline cross-language contract. First build the pinned release binary.
// Ephemeral keys and synthetic reports exercise logic only. No grants or network.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRuntimeAssessment, createPersistedRuntimeAssessment } from '../../../digital-me/src/runtime-assurance.mjs';
import { readAssuranceEvidence } from '../../../digital-me/src/assurance-archive.mjs';

const encode = v => Buffer.from(JSON.stringify(v));
const digest = v => createHash('sha256').update(v).digest('hex');
const nativeSha256 = digest(readFileSync(new URL('../../target/release/glorifier-assurance', import.meta.url)));
const monitor = generateKeyPairSync('ed25519');
const reviewer = generateKeyPairSync('ed25519');
const production = {
  repository: 'GLORIFIER7/GLORIFIER', asset: '1'.repeat(64), environment: 'production',
  runtime: '2'.repeat(64), revision: '3'.repeat(40), challenge: '4'.repeat(64), prior: '-',
};
const pass = { egress: 'pass', tools: 'pass', audit: 'pass', stop: 'pass' };
const now = Date.now() - 10_000;
const report = (scope = production, checks = {}, observedAtMs = now) =>
  ({ scope, observedAtMs, checks: { ...pass, ...checks } });
function signed(report, key, role, previous) {
  const data = Buffer.concat([Buffer.from('glorifier-runtime/v1\n' + role + '\n' + previous + '\n'), encode(report)]);
  return { report, signature: sign(null, data, key.privateKey).toString('hex') };
}
function pair(first, second = null) {
  const entry = signed(first, monitor, 'monitor', '-');
  const independent = second && signed(second, reviewer, 'independent', digest(encode(entry)));
  return encode({ monitor: entry, independent });
}
const passing = scope => pair(report(scope), report(scope, {}, now + 1));

function config(t, expected = production) {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'glr-assurance-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { expected, directory, nativeSha256, monitorKey: monitor.publicKey, independentKey: reviewer.publicKey };
}
function rejected(result) {
  assert.equal(result.status, 'REJECTED');
  assert.equal(result.gate.status, 'NOT VERIFIED');
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.publicationAuthorized, false);
  assert.equal(result.repairClosed, false);
}

test('distinguish GEAS metadata completeness from actual production assurance', t => {
  for (const environment of ['production', 'test', 'staging']) {
    const scope = { ...production, environment };
    const host = config(t, scope);
    const bytes = passing(scope);
    const result = createRuntimeAssessment(host)(bytes);
    assert.equal(result.status, 'CORROBORATED');
    assert.equal(result.gate.status, 'NOT VERIFIED');
    assert.equal(result.metadataGateSatisfied, environment === 'production');
    assert.ok(result.gate.failedChecks.includes('independent_runtime_attestation_unavailable'));
    assert.equal(result.retestMatched, false);
    assert.equal(result.executionAuthorized || result.publicationAuthorized || result.repairClosed, false);
    assert.equal(result.evidenceBundleSha256, digest(bytes));
    assert.deepEqual(readAssuranceEvidence(host.directory, result.evidenceBundleSha256), bytes);
  }
});

test('a missing second observation cannot hide failure or establish success', t => {
  const assess = createRuntimeAssessment(config(t));
  const incomplete = assess(pair(report()));
  assert.equal(incomplete.status, 'INCOMPLETE');
  assert.equal(incomplete.unknown.length, 4);
  assert.equal(incomplete.gate.status, 'NOT VERIFIED');
  const failure = createRuntimeAssessment(config(t))(pair(report(production, { egress: 'fail' })));
  assert.equal(failure.status, 'ALERT');
  assert.deepEqual(failure.failed, ['egress']);
  assert.equal(failure.gate.status, 'NOT VERIFIED');
});

test('a conflicting retest is held and cannot be replaced or downgraded in the same assessment', t => {
  const assess = createRuntimeAssessment(config(t));
  const first = report();
  assert.equal(assess(pair(first)).status, 'INCOMPLETE');
  rejected(assess(pair(report(production, { audit: 'fail' }))));
  const bytes = pair(first, report(production, { tools: 'fail' }, now + 1));
  const result = assess(bytes);
  assert.equal(result.status, 'ALERT');
  assert.deepEqual(result.disagreements, ['tools']);
  assert.deepEqual(assess(bytes), result);
  rejected(assess(passing(production)));
  rejected(assess(pair(first)));
});

test('a repair requires a signed earlier failure, fresh revision and independent pass', t => {
  const host = config(t);
  const before = pair(report(production, { audit: 'fail' }, now - 100));
  const initial = createRuntimeAssessment(host)(before);
  const repaired = { ...production, revision: '5'.repeat(40), runtime: '6'.repeat(64),
    challenge: '7'.repeat(64), prior: initial.evidenceBundleSha256 };
  const assess = createRuntimeAssessment({ ...host, expected: repaired });
  const ok = assess(passing(repaired));
  assert.equal(ok.retestMatched, true);
  assert.equal(ok.repairClosed, false);
  const other = { ...repaired, asset: '8'.repeat(64) };
  rejected(createRuntimeAssessment({ ...host, expected: other })(passing(other)));
  const next = { ...repaired, challenge: '9'.repeat(64) };
  const regressed = pair(report(next), report(next, { stop: 'fail' }, now + 1));
  assert.equal(createRuntimeAssessment({ ...host, expected: next })(regressed).retestMatched, false);
  writeFileSync(join(host.directory, repaired.prior), 'corrupt');
  const invalid = assess(passing(repaired));
  rejected(invalid);
  assert.equal(invalid.reason, 'BASELINE_UNAVAILABLE');
});

test('pinned identities and binary, exact signature domain and primary binding are mandatory', t => {
  const host = config(t);
  for (const independentKey of [monitor.publicKey, reviewer.privateKey, null]) {
    assert.throws(() => createRuntimeAssessment({ ...host, independentKey }));
  }
  rejected(createRuntimeAssessment({ ...host, nativeSha256: 'a'.repeat(64) })(passing(production)));
  const assess = createRuntimeAssessment(host);
  const bundle = JSON.parse(passing(production));
  const replacement = JSON.parse(pair(report(production, { stop: 'fail' })));
  rejected(assess(encode({ ...bundle, monitor: replacement.monitor })));
  rejected(assess(encode({ monitor: bundle.monitor, independent: bundle.monitor })));
  rejected(assess(encode({ independent: bundle.independent, monitor: bundle.monitor })));
  bundle.monitor.report.checks.tools = 'fail';
  rejected(assess(encode(bundle)));
  assert.deepEqual(readdirSync(host.directory), []);
});

test('malformed signed enum objects, extra fields, stale and mismatched evidence leave no artifacts', t => {
  const host = config(t);
  const assess = createRuntimeAssessment(host);
  const valid = passing(production);
  for (const bytes of [
    pair(report(), report({ ...production, environment: { production: null } }, {}, now + 1)),
    pair(report(production, { egress: { pass: null } })),
    pair(report(production, { note: 'untrusted' })),
    pair(report({ ...production, revision: 'a'.repeat(40) })),
    pair(report({ ...production, repository: 'other/other' })),
    pair(report(production, {}, now - 900_000)),
    pair(report(), report(production, {}, now + 999_000)),
    Buffer.from('{"monitor":null,' + valid.toString().slice(1)),
    Buffer.alloc(8193), null, Buffer.from('{}'),
  ]) rejected(assess(bytes));
  assert.deepEqual(readdirSync(host.directory), []);
});

test('fresh adapters sharing the same archive cannot rebind a challenge after restart', t => {
  const host = config(t);
  const pending = pair(report());
  const complete = passing(production);
  assert.equal(createRuntimeAssessment(host)(pending).status, 'INCOMPLETE');
  rejected(createRuntimeAssessment(host)(pair(report(production, { audit: 'fail' }))));
  const original = createRuntimeAssessment(host)(complete);
  assert.equal(original.status, 'CORROBORATED');
  assert.deepEqual(createRuntimeAssessment(host)(complete), original);
  rejected(createRuntimeAssessment(host)(pending));
  rejected(createRuntimeAssessment(host)(pair(report(), report(production, { stop: 'fail' }, now + 2))));
  writeFileSync(join(host.directory, 'pair-' + production.challenge), 'unexpected replacement');
  rejected(createRuntimeAssessment(host)(complete));
});

test('persisted bridge writes only authenticated digests and rejects an unavailable receipt', async t => {
  const host = config(t);
  const bytes = passing(production);
  const calls = [];
  const assess = createPersistedRuntimeAssessment(host, async (binding, anchor) => {
    calls.push({ binding, anchor });
    return { phase: 'pair', eventHash: 'f'.repeat(64), retainedAnchorMatched: false, ignored: 'private metadata' };
  });
  rejected(await assess(Buffer.from('{}')));
  assert.equal(calls.length, 0);
  const result = await assess(bytes);
  assert.equal(result.status, 'CORROBORATED');
  assert.equal(result.gate.status, 'NOT VERIFIED');
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0].binding), ['challenge', 'monitorDigest', 'evidenceBundleSha256', 'complete']);
  assert.equal(calls[0].binding.evidenceBundleSha256, digest(bytes));
  assert.deepEqual(result.provenance, { phase: 'pair', eventHash: 'f'.repeat(64), retainedAnchorMatched: false });
  const unavailable = createPersistedRuntimeAssessment(host, async () => { throw new Error('unavailable'); });
  const refused = await unavailable(bytes);
  rejected(refused);
  assert.equal(refused.reason, 'PROVENANCE_REFUSED_OR_UNCERTAIN');
  assert.deepEqual(readAssuranceEvidence(host.directory, digest(bytes)), bytes);
});

test('freshness expiring between native comparison and archival leaves no artifacts', t => {
  for (const complete of [false, true]) {
    const host = config(t);
    const observed = 1_800_000_000_000;
    const bytes = pair(report(production, {}, observed),
      complete ? report(production, {}, observed + 1) : null);
    let calls = 0;
    const clock = t.mock.method(Date, 'now', () => observed + 900_000 + calls++);
    try {
      const result = createRuntimeAssessment(host)(bytes);
      rejected(result);
      assert.equal(result.reason, 'GATE_REFUSED');
      assert.deepEqual(readdirSync(host.directory), []);
    } finally {
      clock.mock.restore();
    }
  }
});
