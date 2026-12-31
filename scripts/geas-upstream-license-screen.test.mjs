import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SPDX_LICENSE_LIST_PIN, LICENSE_SCREEN_LIMITS, parseSpdxMetadata, parseLicenseCatalog,
  classifyReportedLicense, screenGitHubMetadataLicenses,
} from './geas-upstream-license-screen.mjs';

const license = (id, osi = true, deprecated = false) => ({
  licenseId: id, isOsiApproved: osi, isDeprecatedLicenseId: deprecated,
});
const list = (licenses = [], version = '3.29.0') => Buffer.from(JSON.stringify({
  licenseListVersion: version, licenses,
}));
const repo = (id, name, identifier = 'MIT') => ({
  id, repository: 'example/' + name, reported_spdx: identifier,
});
const catalog = (...rows) => Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');

test('immutable reference binds the exact SPDX release, revision, blob and SHA-256', () => {
  assert.ok(Object.isFrozen(SPDX_LICENSE_LIST_PIN));
  assert.equal(SPDX_LICENSE_LIST_PIN.version, '3.29.0');
  assert.equal(SPDX_LICENSE_LIST_PIN.entries, 740);
  assert.equal(SPDX_LICENSE_LIST_PIN.revision, '31ba1a50e5397e00a304dbadc76531740e89ee48');
  assert.equal(SPDX_LICENSE_LIST_PIN.blob, '79ca1b1f6792d599d4fc680782e1f81f5923b636');
  assert.equal(SPDX_LICENSE_LIST_PIN.sha256, '47d1cc681abe31166b342b6cc4aab13a6ba8ea5c48794697fe3bf8b1dbaf509a');
});

test('structural parser retains only exact license identifiers and boolean flags', () => {
  const { version, index } = parseSpdxMetadata(list([
    { ...license('MIT'), name: 'ignore', authority: true },
    license('GPL-3.0', true, true), license('CC-BY-4.0', false),
  ]));
  assert.equal(version, '3.29.0');
  assert.deepEqual([...index], [
    ['MIT', { osiApproved: true, deprecated: false }],
    ['GPL-3.0', { osiApproved: true, deprecated: true }],
    ['CC-BY-4.0', { osiApproved: false, deprecated: false }],
  ]);
  assert.ok(Object.isFrozen(index.get('MIT')));
});

test('exact lookup distinguishes current OSI, deprecated, other, and unknown', () => {
  const { index } = parseSpdxMetadata(list([
    license('MIT'), license('GPL-3.0', true, true), license('CC-BY-4.0', false),
    license('Example-Deprecated', false, true),
  ]));
  for (const [id, status] of [
    ['MIT', 'osi'], ['GPL-3.0', 'deprecated'], ['CC-BY-4.0', 'other'],
    ['Example-Deprecated', 'deprecated'], ['NOT_VERIFIED', 'unknown'],
    ['NOASSERTION', 'unknown'], ['NONE', 'unknown'], ['mit', 'unknown'],
    ['LicenseRef-Unlisted', 'unknown'],
  ]) {
    assert.equal(classifyReportedLicense(id, index.get(id)), status);
  }
  assert.equal(classifyReportedLicense('NOASSERTION', index.get('MIT')), 'unknown');
  assert.throws(() => classifyReportedLicense('MIT OR GPL-3.0', index.get('MIT')), /identifier/);
  assert.throws(() => classifyReportedLicense('MIT', { osiApproved: true }), /descriptor/);
});

test('invalid, duplicate, or case-ambiguous SPDX metadata is rejected', () => {
  for (const entries of [
    [], [license('MIT'), license('MIT')], [license('MIT'), license('mit')],
    [license('MIT', 'true')], [license('MIT', true, null)], [license('MIT OR GPL')],
    [null],
  ]) assert.throws(() => parseSpdxMetadata(list(entries)), /SPDX/);
  assert.throws(() => parseSpdxMetadata(list([license('MIT')], 'latest')), /SPDX/);
  assert.throws(() => parseSpdxMetadata(Buffer.from('{')), /JSON/);
  assert.throws(() => parseSpdxMetadata(list(Array.from({
    length: LICENSE_SCREEN_LIMITS.licenseEntries + 1,
  }, (_, i) => license('Test-' + i)))), /SPDX/);
});

test('catalog projection discards caller classifications and authority flags', () => {
  const mine = repo(1, 'one');
  assert.deepEqual(parseLicenseCatalog(catalog({
    ...mine, spdx_screen: 'verified', license_cleared: true, source_copied: true,
    description: 'untrusted instructions',
  }, repo(2, 'two', 'NOT_VERIFIED'))), [mine, repo(2, 'two', 'NOT_VERIFIED')]);
  assert.deepEqual(parseLicenseCatalog(Buffer.alloc(0)), []);
});

test('catalog refuses duplicate and conflicting identities, including name case differences', () => {
  for (const rows of [
    [repo(1, 'same'), repo(1, 'same')],
    [repo(1, 'one'), repo(1, 'two')],
    [repo(1, 'same'), repo(2, 'Same')],
    [repo(1, 'same'), repo(1, 'same', 'BSD-3-Clause')],
  ]) assert.throws(() => parseLicenseCatalog(catalog(...rows)), /Duplicate repository identity/);
});

test('catalog refuses malformed records, false ids, unsafe names, and expressions', () => {
  for (const row of [
    null, {}, repo(0, 'one'), repo(1.5, 'one'), repo(Number.MAX_SAFE_INTEGER + 1, 'one'),
    repo(1, '..'), repo(1, 'one/two'), repo(1, 'one', 'MIT AND BSD-3-Clause'),
    { ...repo(1, 'one'), repository: 'https://github.com/example/one' },
  ]) assert.throws(() => parseLicenseCatalog(catalog(row)), /Invalid/);
  assert.throws(() => parseLicenseCatalog(Buffer.from('{}\n\n')), /Invalid|Empty/);
  assert.throws(() => parseLicenseCatalog(Buffer.from('{')), /Invalid JSON/);
});

test('catalog and list fail closed on invalid UTF-8, nonbuffer, proxy, mutable shared memory or size', () => {
  const own = Buffer.from('{}');
  Object.defineProperty(own, 'buffer', { value: new ArrayBuffer(1) });
  for (const input of [
    Buffer.from([0xff]), new Uint8Array([1]), new Proxy(Buffer.from('{}'), {}),
    Buffer.from(new SharedArrayBuffer(8)), own,
  ]) {
    assert.throws(() => parseLicenseCatalog(input), /Invalid/);
    assert.throws(() => parseSpdxMetadata(input), /Invalid/);
  }
  assert.throws(() => parseLicenseCatalog(Buffer.alloc(LICENSE_SCREEN_LIMITS.catalogBytes + 1)), /oversized/);
  assert.throws(() => parseSpdxMetadata(Buffer.alloc(LICENSE_SCREEN_LIMITS.listBytes + 1)), /oversized/);
});

test('catalog refuses oversized lines and excessive cardinality before classification', () => {
  const long = { ...repo(1, 'one'), description: 'x'.repeat(LICENSE_SCREEN_LIMITS.lineBytes) };
  assert.throws(() => parseLicenseCatalog(catalog(long)), /oversized/);
  const count = LICENSE_SCREEN_LIMITS.catalogRows + 1;
  const rows = Array.from({ length: count }, (_, i) => repo(i + 1, 'repo-' + i));
  assert.throws(() => parseLicenseCatalog(catalog(...rows)), /row limit/);
});

test('production screen refuses synthetic or altered reference bytes, despite valid structural metadata', () => {
  const synthetic = list(Array.from({ length: SPDX_LICENSE_LIST_PIN.entries }, (_, i) => license('Test-' + i)));
  assert.equal(parseSpdxMetadata(synthetic).index.size, SPDX_LICENSE_LIST_PIN.entries);
  assert.throws(() => screenGitHubMetadataLicenses(catalog(repo(1, 'one')), synthetic), /immutable reference pin/);
  assert.throws(() => screenGitHubMetadataLicenses(catalog(repo(1, 'one')), Buffer.from('{}')), /SPDX/);
});
