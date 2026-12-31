import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasEvidenceForDeclaredTargetEnvironment,
  hasEvidenceForEveryDeclaredTargetEnvironment,
  isEvidenceTimestampFresh,
  LIVE_EVIDENCE_MAX_AGE_MS,
} from './interoperability-evidence-policy.mjs';

const now = Date.parse('2026-10-28T12:00:00.000Z');

test('live evidence within 24 hours is fresh', () => {
  assert.equal(isEvidenceTimestampFresh('2026-10-28T11:00:00.000Z', { live: true, now }), true);
});

test('live evidence older than 24 hours is stale', () => {
  assert.equal(isEvidenceTimestampFresh(new Date(now - LIVE_EVIDENCE_MAX_AGE_MS - 1).toISOString(), { live: true, now }), false);
});

test('old non-live CI evidence remains valid as historical evidence', () => {
  assert.equal(isEvidenceTimestampFresh('2020-01-01T00:00:00.000Z', { live: false, now }), true);
});

test('timestamps too far in the future are rejected', () => {
  assert.equal(isEvidenceTimestampFresh('2026-10-28T12:10:00.000Z', { live: true, now }), false);
});

test('missing and malformed timestamps are rejected', () => {
  assert.equal(isEvidenceTimestampFresh(null, { live: true, now }), false);
  assert.equal(isEvidenceTimestampFresh('not-a-date', { live: true, now }), false);
});

test('VERIFIED evidence must match a declared operating environment, not merely share a runtime version', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub Actions Windows Server 2022 x86_64; Go 1.26.9; exact CI run',
      [
        'GitHub-hosted Ubuntu 24.04 x86_64 with Go 1.26.9 on main',
        'Go 1.26.x / macOS 15 ARM64',
      ],
    ),
    false,
    'Windows evidence must not substantiate a capability declared for Ubuntu or macOS',
  );
});

test('VERIFIED evidence accepts a matching platform, architecture, and runtime family/version', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub Actions Ubuntu 24.04 x86_64; Go 1.26.9; exact CI run',
      [
        'GitHub-hosted Ubuntu 24.04 x86_64 with Go 1.26.9 on main',
        'Go 1.26.x / Windows Server 2022 x86_64',
      ],
    ),
    true,
  );
});

test('VERIFIED evidence matches a declared platform even when evidence adds run metadata', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'Ubuntu 22.04 x86_64; exact main commit a40dbe2',
      ['GitHub-hosted ubuntu-22.04 x86_64', 'GitHub-hosted ubuntu-24.04 x86_64'],
    ),
    true,
  );
});

test('VERIFIED environment matching treats an omitted .NET patch component as the same major runtime', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      '.NET 8 / Ubuntu 24.04 x86_64; exact CI run',
      ['GitHub-hosted Ubuntu 24.04 x86_64; .NET 8.0'],
    ),
    true,
  );
});

test('VERIFIED Linux targets reject Windows evidence even when the Linux distribution is unspecified', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'Windows Server 2022 x86_64; Go 1.26.9',
      ['Linux x86_64; Go 1.26.x'],
    ),
    false,
  );
});

test('VERIFIED Linux distribution targets reject evidence from a different distribution', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'Alpine Linux 3.20 x86_64; Python 3.12',
      ['Debian 12 x86_64; Python 3.12'],
    ),
    false,
  );
});

test('generic Linux targets accept supported Linux distribution evidence', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'Ubuntu 24.04 x86_64; Python 3.12',
      ['Linux x86_64; Python 3.12'],
    ),
    true,
  );
});

test('VERIFIED capabilities require timestamped evidence for every declared target environment', () => {
  const targets = [
    'Python 3.12 / Windows Server 2022 x86_64',
    'Python 3.12 / macOS 15 ARM64',
  ];
  const windowsEvidence = {
    kind: 'ci-run',
    reference: 'https://example.invalid/windows-run',
    targetEnvironment: 'Python 3.12 / Windows Server 2022 x86_64',
    observedAt: '2026-11-10T07:00:00.000Z',
  };
  const macEvidence = {
    kind: 'ci-run',
    reference: 'https://example.invalid/macos-run',
    targetEnvironment: 'Python 3.12 / macOS 15 ARM64',
    observedAt: '2026-11-10T07:00:00.000Z',
  };

  assert.equal(
    hasEvidenceForEveryDeclaredTargetEnvironment([windowsEvidence], targets, {
      now: Date.parse('2026-11-10T07:30:00.000Z'),
    }),
    false,
    'one successful platform must not verify the other declared platform',
  );
  assert.equal(
    hasEvidenceForEveryDeclaredTargetEnvironment([windowsEvidence, macEvidence], targets, {
      now: Date.parse('2026-11-10T07:30:00.000Z'),
    }),
    true,
  );
});

test('one evidence record covering an OS matrix must contain every declared platform version', () => {
  const target = 'GitHub-hosted Ubuntu 22.04 and Ubuntu 24.04 x86_64';
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub-hosted Ubuntu 22.04 x86_64; exact workflow run',
      [target],
    ),
    false,
    'Ubuntu 22.04 evidence alone must not verify the Ubuntu 24.04 matrix target',
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub-hosted Ubuntu 22.04 and Ubuntu 24.04 x86_64; exact workflow run',
      [target],
    ),
    true,
  );
});

test('runtime version shorthand covers every listed version in a CI matrix', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub-hosted Ubuntu 24.04 x86_64; Python 3.10/3.11/3.12',
      ['GitHub-hosted Ubuntu 24.04 x86_64 with Python 3.12'],
    ),
    true,
    'Python 3.12 is included in the explicitly listed Python version matrix',
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub-hosted Ubuntu 24.04 x86_64; Go 1.26.x/1.27.x',
      ['GitHub-hosted Ubuntu 24.04 x86_64 with Go 1.27.3'],
    ),
    true,
    'Go 1.27.x is included in the explicitly listed Go version matrix',
  );
});

test('unversioned operating-system targets match only their declared platform family', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment('Ubuntu 24.04 x86_64', ['GitHub-hosted ubuntu-latest x86_64']),
    true,
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment('Windows Server 2022 x86_64', ['Windows Server x86_64']),
    true,
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment('macOS 15 ARM64', ['macOS ARM64']),
    true,
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment('Darwin arm64', ['Darwin ARM64']),
    true,
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment('Debian 12 x86_64', ['Unix x86_64']),
    true,
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment('Windows Server 2022 x86_64', ['Unix x86_64']),
    false,
  );
});

test('Rust stable is a runtime channel and must be present in the evidence', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub-hosted Ubuntu 24.04 x86_64; Rust 1.82.0',
      ['GitHub-hosted Ubuntu 24.04 x86_64; Rust stable'],
    ),
    false,
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub-hosted Ubuntu 24.04 x86_64; Rust stable',
      ['GitHub-hosted Ubuntu 24.04 x86_64; Rust stable'],
    ),
    true,
  );
});

test('Swift minimum-version declarations accept newer evidence but reject older toolchains', () => {
  const target = ['Swift 5.9+ / macOS 15 ARM64'];
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment('Swift 5.10 / macOS 15 ARM64', target),
    true,
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment('Swift 5.8.9 / macOS 15 ARM64', target),
    false,
  );
});

test('an unversioned OS observation cannot substantiate a versioned target', () => {
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub Actions Ubuntu x86_64; Python 3.12; exact workflow run',
      ['GitHub-hosted Ubuntu 24.04 x86_64; Python 3.12'],
    ),
    false,
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'Windows Server x86_64; Node.js 24',
      ['Windows Server 2022 x86_64; Node.js 24'],
    ),
    false,
  );
  assert.equal(
    hasEvidenceForDeclaredTargetEnvironment(
      'GitHub Actions Ubuntu x86_64; Python 3.12',
      ['Ubuntu x86_64; Python 3.12'],
    ),
    true,
    'an unversioned target still accepts matching family evidence',
  );
});

test('unversioned evidence does not fill an explicitly versioned OS matrix', () => {
  assert.equal(
    hasEvidenceForEveryDeclaredTargetEnvironment(
      [
        {
          kind: 'ci-run',
          reference: 'https://example.invalid/qualified-run',
          targetEnvironment: 'Ubuntu 22.04 x86_64; Node.js 24',
          observedAt: '2026-10-28T11:00:00.000Z',
        },
        {
          kind: 'ci-run',
          reference: 'https://example.invalid/unversioned-run',
          targetEnvironment: 'Ubuntu x86_64; Node.js 24',
          observedAt: '2026-10-28T11:00:00.000Z',
        },
      ],
      ['Ubuntu 22.04 x86_64; Node.js 24', 'Ubuntu 24.04 x86_64; Node.js 24'],
      { now },
    ),
    false,
  );
});

test('a declared openSUSE Leap release requires matching versioned Leap evidence', () => {
  const target = ['openSUSE Leap 15.6 x86_64'];
  for (const observed of ['openSUSE Leap x86_64', 'openSUSE Leap 15.5 x86_64',
    'openSUSE 15.6 x86_64', 'openSUSE Tumbleweed 15.6 x86_64']) {
    assert.equal(hasEvidenceForDeclaredTargetEnvironment(observed, target), false, observed);
  }
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('openSUSE-Leap-15.6 x86_64', target), true);
});

test('generic openSUSE and Linux targets still accept openSUSE edition evidence', () => {
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('openSUSE Leap 15.6 x86_64', ['openSUSE x86_64']), true);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('openSUSE Tumbleweed arm64', ['Linux arm64']), true);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('openSUSE Tumbleweed arm64', ['openSUSE Tumbleweed arm64']), true);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('openSUSE Leap arm64', ['openSUSE Tumbleweed arm64']), false);
});

test('identity-free target labels require an exact match, not a substring', () => {
  const targets = ['staging alpha', 'staging beta'];
  const probe = (targetEnvironment) => ({
    kind: 'live-probe', reference: 'fixture', targetEnvironment,
    observedAt: '2026-10-28T11:00:00.000Z',
  });
  assert.equal(hasEvidenceForEveryDeclaredTargetEnvironment([probe('staging')], targets, { live: true, now }), false);
  assert.equal(hasEvidenceForEveryDeclaredTargetEnvironment([probe('staging alpha'), probe('staging beta')], targets, { live: true, now }), true);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('staging alpha unrelated', ['staging alpha']), false);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('staging/alpha', ['staging-alpha']), false);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('   staging alpha  ', ['staging alpha']), true);
});

test('identity-free labels ignore case but not suffixes or punctuation', () => {
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('Staging Alpha', ['staging alpha']), true);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('  staging alpha  ', ['STAGING ALPHA']), true);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('STAGING', ['staging alpha']), false);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('Staging Alpha; run 42', ['staging alpha']), false);
  assert.equal(hasEvidenceForDeclaredTargetEnvironment('STAGING/ALPHA', ['staging-alpha']), false);
});

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { evaluateCloudAudits } from './cloud-audit-evidence.mjs';

const revision = '1'.repeat(40);
const audit = (provider, target) => ({
  schema: 'glorifier.cloud-audit.v1', provider, target,
  observed_at: new Date(now).toISOString(), source_revision: revision,
  repository_id: '1377237797', owner_id: '32674233', ref: 'refs/heads/main', protected_ref: true,
  identity_verified: true, capabilities: { scope_verified: true, read_verified: true },
  budget: { additional_usd: 0, limits_verified: true, entitled: true, paid_fallback_disabled: true },
  status: 'OBSERVED', error: null,
});
const samples = [audit('aws', 'audit-role'), audit('azure', 'audit-subscription'), audit('gcp', 'audit-project')];
const sha = text => createHash('sha256').update(text).digest('hex');
const assess = rows => evaluateCloudAudits(rows.map(row => JSON.stringify(row)), {
  revision, now, pins: Object.fromEntries(rows.map(row => [row.provider, sha(JSON.stringify(row))])),
});

test('three independently pinned audit receipts can only establish evidence completeness', () => {
  const result = assess(samples);
  assert.equal(result.complete, true);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.inferenceVerified, false);
  for (let i = 0; i < 3; i++) assert.equal(assess(samples.filter((_, j) => i !== j)).complete, false);
  assert.equal(assess([samples[0], samples[0], samples[2]]).complete, false);
});

test('a fresh digest cannot rescue wrong identity, scope, authorization, time or entitlement', () => {
  const first = samples[0];
  for (const change of [
    { source_revision: '2'.repeat(40) }, { target: 'audit-project' }, { owner_id: '0' }, { repository_id: '0' },
    { status: 'BLOCKED', error: 'AUTH_DENIED' }, { protected_ref: false }, { ref: 'refs/heads/other' }, { identity_verified: false },
    { observed_at: '2026-10-01T00:00:00.000Z' }, { observed_at: '2026-10-28T12:10:00.000Z' },
    { observed_at: '2026-02-31' }, { capabilities: { scope_verified: true, read_verified: false } },
    { capabilities: { scope_verified: false, read_verified: true } }, { status: 'BLOCKED', error: 'PERMISSION_DENIED' },
    ...[{ additional_usd: null }, { additional_usd: 1 }, { additional_usd: '0' }, { entitled: false },
      { limits_verified: null }, { paid_fallback_disabled: false }].map(budget => ({ budget: { ...first.budget, ...budget } })),
    { secret: 'private-fixture' }, { error: 'private-fixture' }, { budget: { ...first.budget, extra: 'private-fixture' } },
  ]) {
    const result = assess([{ ...first, ...change }, ...samples.slice(1)]);
    assert.equal(result.complete, false, JSON.stringify(change));
    assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
  }
});

test('audit ingestion rejects a missing pin, altered bytes and ambiguous envelopes', () => {
  const rows = samples.map(row => JSON.stringify(row));
  const pins = Object.fromEntries(samples.map((row, i) => [row.provider, sha(rows[i])]));
  for (const raw of [null, '', '{', rows[0] + ' ', rows[0].replace('OBSERVED', 'BLOCKED'), 'x'.repeat(4097)]) {
    assert.equal(evaluateCloudAudits([raw, ...rows.slice(1)], { revision, now, pins }).complete, false);
  }
  assert.equal(evaluateCloudAudits(rows, { revision, now, pins: {} }).complete, false);
  assert.equal(evaluateCloudAudits(rows, { revision, now: NaN, pins }).complete, false);
});

test('AWS summary emitter binds a redacted receipt without claiming free capacity or inference', () => {
  const workflow = readFileSync(new URL('../.github/workflows/aws-oidc-audit.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(workflow, /uses:|contents:|schedule:/);
  assert.match(workflow, /github\.ref_protected/);
  assert.match(workflow, /env -i PATH=/);
  assert.match(workflow, /trap 'receipt "\$audit_error" >> "\$GITHUB_STEP_SUMMARY"' ERR/);
  assert.equal(workflow.match(/\$\(aws /g)?.length, 4);
  const emitter = workflow.split("node <<'RECEIPT'\n")[1]?.split('\n          RECEIPT')[0];
  assert.ok(emitter);
  for (const code of ['IDENTITY_UNVERIFIED', 'SCOPE_MISMATCH', 'READ_UNVERIFIED', 'BUDGET_UNKNOWN']) {
    const proc = spawnSync(process.execPath, ['-'], {
      input: emitter, encoding: 'utf8', timeout: 5000,
      env: { AUDIT_ERROR: code, AWS_ROLE_ARN: 'private-fixture', GITHUB_SHA: revision,
        GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'true', GITHUB_REPOSITORY_ID: '1377237797',
        GITHUB_REPOSITORY_OWNER_ID: '32674233' },
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.doesNotMatch(proc.stdout, /private-fixture/);
    const [raw, digest] = proc.stdout.trim().split('\n');
    assert.equal(digest, sha(raw));
    const row = JSON.parse(raw);
    assert.equal(row.budget.entitled, null);
    assert.equal(row.capabilities.read_verified, code === 'BUDGET_UNKNOWN');
    const result = evaluateCloudAudits([raw], { revision, pins: { aws: digest } });
    assert.equal(result.providers.aws, code);
    assert.equal(result.complete, false);
  }
});

test('offline audit CLI only accepts externally bound compact records and never prints untrusted input', async () => {
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('./cloud-audit-evidence.mjs', import.meta.url));
  const rows = samples.map(row => JSON.stringify({ ...row, observed_at: new Date().toISOString() }));
  const run = input => spawnSync(process.execPath, [cli, revision, ...rows.map(sha)], { input, encoding: 'utf8', timeout: 5000 });
  const good = run(rows.join('\n') + '\n');
  assert.equal(good.status, 0);
  assert.equal(JSON.parse(good.stdout).complete, true);
  for (const input of ['', rows[0], 'private-fixture'.repeat(1000), Buffer.from([255])]) {
    const bad = run(input);
    assert.equal(bad.status, 1);
    assert.doesNotMatch(bad.stdout + bad.stderr, /private-fixture/);
  }
});
