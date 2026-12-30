import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  createSkillFingerprint,
  diffSkillFiles,
  evaluateSkillPromotion,
  evaluateSkillVersionRelease,
  normalizeSkillEntryPath,
  validateSkillCandidate
} from './skillhub-registry.js';

const skillMd = `---
name: meeting-action-extractor
description: Extract decisions and action items from meeting notes.
---

# Meeting Action Extractor

Produce a concise, evidence-linked action list from supplied meeting notes.
`;

function packageFile(path: string, content = 'reviewed content', extra: Record<string, unknown> = {}) {
  return {
    path,
    sizeBytes: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'),
    contentBytes: Buffer.from(content),
    ...extra
  };
}

function validCandidate(overrides: Record<string, unknown> = {}) {
  return {
    name: 'meeting-action-extractor',
    version: '1.0.0',
    description: 'Extract decisions and action items from meeting notes.',
    sourceUrl: 'https://github.com/example/meeting-action-extractor',
    sourceRevision: 'a'.repeat(40),
    license: 'Apache-2.0',
    dependencies: [],
    permissions: ['filesystem:read'],
    networkHosts: [],
    skillMdContent: skillMd,
    files: [packageFile('SKILL.md', skillMd)],
    ...overrides
  };
}

test('accepts a valid, pinned skill package without granting runtime authority', () => {
  const result = validateSkillCandidate(validCandidate());
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.canonicalFilePaths[0], 'SKILL.md');
});

test('accepts only skill names that the Agent Skills format allows', () => {
  const nameErrors = (name: string) => validateSkillCandidate(validCandidate({ name })).errors.filter((error) => error.includes('skill slug'));
  for (const name of ['a', 'pdf', 'pdf-processing', 'a1-b2-c3', 'x'.repeat(64)]) assert.deepEqual(nameErrors(name), [], name);
  for (const name of ['pdf--processing', 'a---b', '-pdf', 'pdf-', '-', 'PDF', 'pdf_tools', 'x'.repeat(65)]) assert.equal(nameErrors(name).length, 1, name);
});

test('rejects non-string root file digests without throwing', () => {
  const result = validateSkillCandidate(validCandidate({
    files: [packageFile('SKILL.md', skillMd, { sha256: 42 })]
  }));
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /SHA-256 digest/i);
});

test('normalizes Windows separators and rejects path traversal, absolute and drive paths', () => {
  assert.equal(normalizeSkillEntryPath('references\\guide.md'), 'references/guide.md');
  for (const path of ['../secrets.txt', 'references/../../secret', '/etc/passwd', 'C:\\windows\\win.ini', 'a//b.md', 'a/./b.md']) {
    assert.throws(() => normalizeSkillEntryPath(path));
  }
});

test('rejects duplicate case-folded paths and symbolic links', () => {
  const duplicate = validCandidate({
    files: [packageFile('SKILL.md', skillMd), packageFile('references/Guide.md'), packageFile('references/guide.md')]
  });
  assert.match(validateSkillCandidate(duplicate).errors.join(' '), /duplicate/i);

  const symlink = validCandidate({
    files: [packageFile('SKILL.md', skillMd), packageFile('references/link.md', 'link', { isSymlink: true })]
  });
  assert.match(validateSkillCandidate(symlink).errors.join(' '), /symbolic link/i);
});

test('enforces package file allowlist and size/count limits', () => {
  const unsupported = validCandidate({
    files: [packageFile('SKILL.md', skillMd), packageFile('payload.exe')]
  });
  assert.match(validateSkillCandidate(unsupported).errors.join(' '), /extension/i);

  const oversizedContent = 'x'.repeat(10 * 1024 * 1024 + 1);
  const oversized = validCandidate({
    files: [packageFile('SKILL.md', skillMd), packageFile('large.md', oversizedContent)]
  });
  assert.match(validateSkillCandidate(oversized).errors.join(' '), /file size/i);

  const tooMany = Array.from({ length: 501 }, (_, index) => packageFile(index === 0 ? 'SKILL.md' : 'docs/file-' + index + '.md', index === 0 ? skillMd : 'x'));
  assert.match(validateSkillCandidate(validCandidate({ files: tooMany })).errors.join(' '), /file count/i);
});

test('requires root SKILL.md with bounded, matching frontmatter', () => {
  const nested = validCandidate({
    files: [packageFile('nested/SKILL.md', skillMd)]
  });
  assert.match(validateSkillCandidate(nested).errors.join(' '), /root.*SKILL\.md/i);

  const mismatched = skillMd.replace('name: meeting-action-extractor', 'name: other-skill');
  const result = validateSkillCandidate(validCandidate({
    skillMdContent: mismatched,
    files: [packageFile('SKILL.md', mismatched)]
  }));
  assert.match(result.errors.join(' '), /name.*does not match/i);
});

test('rejects floating or insecure source references and unpinned dependencies', () => {
  const floating = validateSkillCandidate(validCandidate({ sourceRevision: 'main' }));
  assert.match(floating.errors.join(' '), /immutable source revision/i);

  const insecure = validateSkillCandidate(validCandidate({ sourceUrl: 'http://example.com/skill' }));
  assert.match(insecure.errors.join(' '), /https/i);

  const unpinned = validateSkillCandidate(validCandidate({
    dependencies: [{ name: 'example-lib', version: '^2.1.0' }]
  }));
  assert.match(unpinned.errors.join(' '), /pinned/i);
});


test('rejects IP literals and local-only network hosts', () => {
  for (const host of ['127.0.0.1', '127.1', '2130706433', '0x7f000001', 'api.localhost', 'api.local', 'api.internal']) {
    const result = validateSkillCandidate(validCandidate({ networkHosts: [host] }));
    assert.match(result.errors.join(' '), /exact public DNS hostnames/i, host);
  }
});

test('rejects a supplied digest that does not match the actual file bytes', () => {
  const result = validateSkillCandidate(validCandidate({
    files: [packageFile('SKILL.md', skillMd, { sha256: '0'.repeat(64) })]
  }));
  assert.match(result.errors.join(' '), /does not match its SHA-256 digest/i);
});

test('requires actual bytes instead of accepting digest-only metadata', () => {
  const result = validateSkillCandidate(validCandidate({
    files: [packageFile('SKILL.md', skillMd, { contentBytes: undefined })]
  }));
  assert.match(result.errors.join(' '), /actual file content bytes are required/i);
});

test('flags executable scripts and network access for explicit review', () => {
  const result = validateSkillCandidate(validCandidate({
    files: [packageFile('SKILL.md', skillMd), packageFile('scripts/run.sh', '#!/bin/sh', { executable: true })],
    networkHosts: ['api.example.com'],
    permissions: ['filesystem:read', 'network:connect']
  }));
  assert.equal(result.valid, true);
  assert.ok(result.warnings.some((warning) => /script|executable/i.test(warning)));
  assert.ok(result.warnings.some((warning) => /network/i.test(warning)));
});

test('computes order-independent package fingerprints and reports version diffs', () => {
  const first = [packageFile('SKILL.md', skillMd), packageFile('references/a.md', 'A')];
  const reversed = [...first].reverse();
  const changed = [packageFile('SKILL.md', skillMd), packageFile('references/a.md', 'B')];
  assert.equal(createSkillFingerprint(first), createSkillFingerprint(reversed));
  assert.notEqual(createSkillFingerprint(first), createSkillFingerprint(changed));

  const localeSensitive = [
    packageFile('references/a_b.md', 'underscore'),
    packageFile('references/aB.md', 'uppercase'),
    packageFile('references/a-b.md', 'hyphen')
  ];
  const canonical = localeSensitive
    .map((file) => ({ path: normalizeSkillEntryPath(file.path), digest: file.sha256 }))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
    .map((entry) => entry.path + ':' + entry.digest + '\n')
    .join('');
  const expectedFingerprint = 'sha256:' + createHash('sha256').update(canonical, 'utf8').digest('hex');
  assert.equal(createSkillFingerprint(localeSensitive), expectedFingerprint);

  assert.deepEqual(
    diffSkillFiles(undefined, {
      'SKILL.md': first[0].sha256,
      'references/a.md': first[1].sha256
    }),
    ['SKILL.md', 'references/a.md']
  );
  assert.deepEqual(
    diffSkillFiles(
      { 'SKILL.md': first[0].sha256, 'references/a.md': first[1].sha256 },
      { 'SKILL.md': first[0].sha256, 'references/b.md': packageFile('references/b.md', 'B').sha256 }
    ),
    ['references/a.md', 'references/b.md']
  );
});

test('promotion requires every review gate and never authorizes execution', () => {
  const approved = evaluateSkillPromotion({
    sourceRevisionPinned: true,
    licenseReviewed: true,
    dependenciesReviewed: true,
    permissionsReviewed: true,
    securityScan: 'passed',
    contractTests: 'passed',
    leastPrivilegeReviewed: true,
    humanApproved: true,
    humanReviewer: 'reviewer@example.com',
    auditReference: 'GEAS-REVIEW-001'
  });
  assert.equal(approved.eligible, true);
  assert.equal(approved.runtimeExecutionAuthorized, false);

  const blocked = evaluateSkillPromotion({
    sourceRevisionPinned: true,
    licenseReviewed: true,
    dependenciesReviewed: true,
    permissionsReviewed: true,
    securityScan: 'failed',
    contractTests: 'not-run',
    leastPrivilegeReviewed: false,
    humanApproved: false,
    humanReviewer: '',
    auditReference: ''
  });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.blockers.length, 6);
  assert.equal(blocked.runtimeExecutionAuthorized, false);
});

test('a skill version is releasable only when its own evaluation passed on saved inputs, and keeps a rollback target', () => {
  const fp = (label: string) => 'sha256:' + createHash('sha256').update(label).digest('hex');
  const input = (label: string) => createHash('sha256').update(label).digest('hex');
  const cases = ['a', 'b', 'c'].map((id) => ({ caseId: id, inputSha256: input(id), passed: true }));
  const base = {
    candidateFingerprint: fp('v2'),
    candidatePermissions: ['read.repository'],
    previousApproved: { fingerprint: fp('v1'), permissions: ['read.repository', 'analyze.code'] },
    evaluation: { skillFingerprint: fp('v2'), cases, evaluatedAt: '2026-12-16T08:00:00.000Z', evidenceRef: 'EVAL-2026-12-16-001' }
  };

  const released = evaluateSkillVersionRelease(base);
  assert.equal(released.releasable, true);
  assert.deepEqual(released.blockers, []);
  assert.equal(released.rollbackFingerprint, fp('v1'));
  assert.deepEqual(released.permissionExpansion, []);
  assert.equal(released.installationAuthorized, false);
  assert.equal(released.runtimeExecutionAuthorized, false);

  // Evidence for a different version does not count.
  const wrongVersion = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, skillFingerprint: fp('v1') } });
  assert.equal(wrongVersion.releasable, false);
  assert.ok(wrongVersion.blockers.some((blocker) => /does not match/.test(blocker)));

  // A failing, missing or duplicated case blocks release.
  const failing = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, cases: [...cases.slice(0, 2), { ...cases[2], passed: false }] } });
  assert.ok(failing.blockers.some((blocker) => /failed/.test(blocker)));
  const tooFew = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, cases: cases.slice(0, 2) } });
  assert.ok(tooFew.blockers.some((blocker) => /at least 3/.test(blocker)));
  const duplicate = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, cases: [cases[0], cases[0], cases[1]] } });
  assert.ok(duplicate.blockers.some((blocker) => /unique/.test(blocker)));
  const badInput = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, cases: [...cases.slice(0, 2), { ...cases[2], inputSha256: 'abc' }] } });
  assert.ok(badInput.blockers.some((blocker) => /input digest/.test(blocker)));
  const noEvidence = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, evidenceRef: ' ', evaluatedAt: 'yesterday' } });
  assert.ok(noEvidence.blockers.some((blocker) => /evidence reference/.test(blocker)));
  assert.ok(noEvidence.blockers.some((blocker) => /timestamp/.test(blocker)));

  // New permissions are never granted automatically by a passing evaluation.
  const expanded = evaluateSkillVersionRelease({ ...base, candidatePermissions: ['read.repository', 'write.repository'] });
  assert.equal(expanded.releasable, false);
  assert.deepEqual(expanded.permissionExpansion, ['write.repository']);
  assert.ok(expanded.blockers.some((blocker) => /permission review/.test(blocker)));

  // A first version has no rollback target and every permission it declares needs review.
  const first = evaluateSkillVersionRelease({ ...base, previousApproved: undefined });
  assert.equal(first.rollbackFingerprint, null);
  assert.deepEqual(first.permissionExpansion, ['read.repository']);
  assert.equal(first.releasable, false);
  const firstReviewed = evaluateSkillVersionRelease({ ...base, previousApproved: undefined, permissionReviewReference: 'GEAS-PERM-007' });
  assert.equal(firstReviewed.releasable, true);
  assert.equal(firstReviewed.installationAuthorized, false);
  const badCandidate = evaluateSkillVersionRelease({ ...base, candidateFingerprint: 'v2' });
  assert.ok(badCandidate.blockers.some((blocker) => /fingerprint/.test(blocker)));

  // The three-case floor cannot be lowered by the caller.
  for (const minimumCases of [0, -1, Number.NaN, 2]) {
    const lowered = evaluateSkillVersionRelease({ ...base, minimumCases, evaluation: { ...base.evaluation, cases: cases.slice(0, 1) } });
    assert.ok(lowered.blockers.some((blocker) => /at least 3/.test(blocker)), String(minimumCases));
  }
  // Three cases that replay one saved input are one input.
  const replayed = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, cases: cases.map((entry) => ({ ...entry, inputSha256: cases[0].inputSha256 })) } });
  assert.ok(replayed.blockers.some((blocker) => /distinct saved inputs/.test(blocker)));
  // Malformed evidence fails closed instead of throwing.
  const malformed = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, cases: [null, ...cases] as never } });
  assert.equal(malformed.releasable, false);
  assert.ok(malformed.blockers.some((blocker) => /must be an object/.test(blocker)));
  const missingEvaluation = evaluateSkillVersionRelease({ ...base, evaluation: undefined as never });
  assert.equal(missingEvaluation.releasable, false);
  const impossibleDate = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, evaluatedAt: '2026-02-30T08:00:00.000Z' } });
  assert.ok(impossibleDate.blockers.some((blocker) => /timestamp/.test(blocker)));
  const earlyYear = evaluateSkillVersionRelease({ ...base, evaluation: { ...base.evaluation, evaluatedAt: '0050-01-01T00:00:00.000Z' } });
  assert.equal(earlyYear.blockers.some((blocker) => /timestamp/.test(blocker)), false);
  const malformedEvidenceRef = evaluateSkillVersionRelease({
    ...base, previousApproved: undefined, permissionReviewReference: 'GEAS-PERM-007',
    evaluation: { ...base.evaluation, evidenceRef: 42 as never },
  });
  assert.equal(malformedEvidenceRef.releasable, false);
  assert.ok(malformedEvidenceRef.blockers.some((blocker) => /evidence reference/.test(blocker)));
  // The permission review cannot reuse the automated evaluation evidence.
  const reusedReview = evaluateSkillVersionRelease({ ...base, previousApproved: undefined, permissionReviewReference: base.evaluation.evidenceRef });
  assert.ok(reusedReview.blockers.some((blocker) => /separate from the evaluation evidence/.test(blocker)));
  // Re-releasing the approved version leaves no rollback target.
  const same = evaluateSkillVersionRelease({ ...base, previousApproved: { fingerprint: fp('v2'), permissions: ['read.repository'] } });
  assert.ok(same.blockers.some((blocker) => /already the approved version/.test(blocker)));
  // An invalid previous fingerprint means no rollback target and no release.
  const noRollback = evaluateSkillVersionRelease({ ...base, previousApproved: { fingerprint: 'v1', permissions: ['read.repository'] } });
  assert.equal(noRollback.rollbackFingerprint, null);
  assert.ok(noRollback.blockers.some((blocker) => /rollback target unavailable/.test(blocker)));
});

test('checked-in policy keeps the SkillHub connector disabled and fail-closed', async () => {
  const policyUrl = new URL('../../config/skillhub-registry-policy.json', import.meta.url);
  const policy = JSON.parse(await readFile(policyUrl, 'utf8'));
  assert.equal(policy.integration.mode, 'manual-candidate-intake');
  assert.equal(policy.integration.enabled, false);
  assert.equal(policy.trust.registryIsUntrustedInput, true);
  assert.equal(policy.trust.autoInstall, false);
  assert.equal(policy.trust.autoExecute, false);
  assert.equal(policy.trust.networkFetchDuringProductionRequests, false);
  assert.equal(policy.promotion.securityScanFailureBlocksPromotion, true);
  assert.equal(policy.trust.scannerFailureBlocksPromotion, true);
});

test('rejects paths that cannot be represented safely on supported Windows workspaces', () => {
  for (const path of ['notes/a?.md', 'notes/x|y.md', 'notes/a<b>.md', 'notes/"quoted".md',
    'notes/star*.md', 'notes/COM¹.txt', 'notes/LPT².md', 'CONOUT$.txt']) {
    assert.throws(() => normalizeSkillEntryPath(path), /unsafe|invalid/i, path);
  }
});

test('candidate validation and fingerprinting reject file-directory topology conflicts', () => {
  const topology = [
    ['references/Guide.md', 'references/guide.md/leaf.md'],
    ['references/guide.md/leaf.md', 'REFERENCES/GUIDE.md'],
    ['references/guide.md', 'References/other.md'],
  ];
  for (const paths of topology) {
    const files = [packageFile('SKILL.md', skillMd), ...paths.map(path => packageFile(path))];
    const result = validateSkillCandidate(validCandidate({ files }));
    assert.equal(result.valid, false, paths.join(' / '));
    assert.match(result.errors.join(' '), /conflict|alias/i);
    assert.throws(() => createSkillFingerprint(files), /conflict|alias/i);
    assert.throws(() => createSkillFingerprint([...files].reverse()), /conflict|alias/i);
  }
  const files = [packageFile('SKILL.md', skillMd), packageFile('refs/a.md'), packageFile('refs/b.md')];
  assert.equal(validateSkillCandidate(validCandidate({files})).valid, true);
  assert.equal(createSkillFingerprint(files), createSkillFingerprint([...files].reverse()));
});

test('over-count skill packages are refused before any member inspection', () => {
  const files = new Array(501);
  let reads = 0;
  Object.defineProperty(files, '0', { get() { reads++; throw new Error('unexpected inspection'); } });
  const result = validateSkillCandidate(validCandidate({ files }));
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /file count/i);
  assert.throws(() => createSkillFingerprint(files), /file count/i);
  assert.equal(reads, 0);
});

test('oversized actual bytes are rejected before digest inspection even when metadata claims a tiny file', () => {
  const file = packageFile('large.md', 'x', {
    contentBytes: Buffer.alloc(10 * 1024 * 1024 + 1),
    sha256: '0'.repeat(64)
  });
  const result = validateSkillCandidate(validCandidate({ files: [packageFile('SKILL.md', skillMd), file] }));
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /actual content bytes.*single-file limit/i);
  assert.doesNotMatch(result.errors.join(' '), /does not match its SHA-256 digest: large.md/i);
});

test('actual byte accounting is independent of overridable typed-array length and declared totals', () => {
  class MisleadingLength extends Uint8Array {
    get byteLength() { return 1; }
  }
  const data = new MisleadingLength(10 * 1024 * 1024 + 1);
  const one = packageFile('oversize.md', 'x', { contentBytes: data, sha256: '0'.repeat(64) });
  const oversized = validateSkillCandidate(validCandidate({files: [packageFile('SKILL.md', skillMd), one]}));
  assert.match(oversized.errors.join(' '), /actual content bytes.*single-file limit/i);

  // Reuse one read-only fixture buffer so total logical package bytes exceed
  // the limit without allocating more than a single 10 MiB fixture.
  const shared = Buffer.alloc(10 * 1024 * 1024);
  const sha256 = createHash('sha256').update(shared).digest('hex');
  const files = [packageFile('SKILL.md', skillMd)];
  for (let i = 0; i < 10; ++i) files.push(packageFile('refs/file-' + i + '.md', 'x', {
    contentBytes: shared, sizeBytes: shared.byteLength, sha256
  }));
  // Actual bytes exceed the package budget by SKILL.md's size. The last file
  // must be refused by the budget without inspecting its deliberately wrong digest.
  files[files.length - 1].sha256 = '0'.repeat(64);
  const result = validateSkillCandidate(validCandidate({files}));
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /total actual package bytes/i);
  assert.doesNotMatch(result.errors.join(' '), /does not match its SHA-256 digest: refs\/file-9.md/i);
});
