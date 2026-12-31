/**
 * Offline GitHub license metadata screen. It authenticates the supplied SPDX
 * reference bytes against a review-only pin; it never clears a repository,
 * executes upstream code, makes a network request, or persists knowledge.
 */
import { createHash } from 'node:crypto';
import { types } from 'node:util';

export const SPDX_LICENSE_LIST_PIN = Object.freeze({
  repository: 'spdx/license-list-data',
  revision: '31ba1a50e5397e00a304dbadc76531740e89ee48',
  path: 'json/licenses.json',
  blob: '79ca1b1f6792d599d4fc680782e1f81f5923b636',
  sha256: '47d1cc681abe31166b342b6cc4aab13a6ba8ea5c48794697fe3bf8b1dbaf509a',
  version: '3.29.0',
  entries: 740,
});

export const LICENSE_SCREEN_LIMITS = Object.freeze({
  listBytes: 512 * 1024,
  catalogBytes: 8 * 1024 * 1024,
  catalogRows: 20_000,
  lineBytes: 8192,
  licenseEntries: 2000,
});

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/;
const REPOSITORY = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const UNRESOLVED = new Set(['NOT_VERIFIED', 'NOASSERTION', 'NONE']);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function decodeBounded(bytes, limit, label) {
  if (types.isProxy(bytes) || !Buffer.isBuffer(bytes) ||
      Object.getPrototypeOf(bytes) !== Buffer.prototype ||
      ['length', 'byteLength', 'byteOffset', 'buffer'].some(key => Object.hasOwn(bytes, key)) ||
      types.isSharedArrayBuffer(bytes.buffer) || bytes.byteLength > limit) {
    throw new Error('Invalid or oversized ' + label + ' buffer');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('Invalid UTF-8 in ' + label);
  }
}

function parseObject(text, label) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('Invalid JSON in ' + label); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid object in ' + label);
  }
  return value;
}

/**
 * Structural parsing only. A returned index alone is not evidence that the
 * input is an authentic SPDX release. Use screenGitHubMetadataLicenses for
 * the pinned reference check.
 */
export function parseSpdxMetadata(bytes) {
  const data = parseObject(decodeBounded(bytes, LICENSE_SCREEN_LIMITS.listBytes, 'SPDX list'), 'SPDX list');
  if (typeof data.licenseListVersion !== 'string' ||
      !/^[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(data.licenseListVersion) ||
      !Array.isArray(data.licenses) || data.licenses.length === 0 ||
      data.licenses.length > LICENSE_SCREEN_LIMITS.licenseEntries) {
    throw new Error('Invalid SPDX list metadata');
  }
  const index = new Map();
  const names = new Set();
  for (const entry of data.licenses) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry) ||
        typeof entry.licenseId !== 'string' || !IDENTIFIER.test(entry.licenseId) ||
        typeof entry.isOsiApproved !== 'boolean' || typeof entry.isDeprecatedLicenseId !== 'boolean') {
      throw new Error('Invalid SPDX identifier or classification');
    }
    const key = entry.licenseId.toLowerCase();
    if (names.has(key)) throw new Error('Duplicate SPDX identifier');
    names.add(key);
    index.set(entry.licenseId, Object.freeze({
      osiApproved: entry.isOsiApproved, deprecated: entry.isDeprecatedLicenseId,
    }));
  }
  return { version: data.licenseListVersion, index };
}

/**
 * Parse a bounded newline-delimited catalog of already-deduplicated public
 * repository metadata. Do not trust or propagate any caller-provided
 * classification, description, or claimed authorization fields.
 */
export function parseLicenseCatalog(bytes) {
  const text = decodeBounded(bytes, LICENSE_SCREEN_LIMITS.catalogBytes, 'repository catalog');
  if (!text) return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > LICENSE_SCREEN_LIMITS.catalogRows) throw new Error('Repository row limit exceeded');
  const ids = new Set(), names = new Set();
  const rows = [];
  for (const line of lines) {
    if (line.length === 0 || Buffer.byteLength(line, 'utf8') > LICENSE_SCREEN_LIMITS.lineBytes) {
      throw new Error('Empty or oversized repository record');
    }
    const row = parseObject(line, 'repository record');
    if (!Number.isSafeInteger(row.id) || row.id < 1 ||
        typeof row.repository !== 'string' || !REPOSITORY.test(row.repository) ||
        ['.', '..'].includes(row.repository.split('/')[1]) ||
        typeof row.reported_spdx !== 'string' ||
        (row.reported_spdx !== 'NOT_VERIFIED' && !IDENTIFIER.test(row.reported_spdx))) {
      throw new Error('Invalid repository identity or reported license metadata');
    }
    const name = row.repository.toLowerCase();
    if (ids.has(row.id) || names.has(name)) throw new Error('Duplicate repository identity');
    ids.add(row.id);
    names.add(name);
    rows.push({ id: row.id, repository: row.repository, reported_spdx: row.reported_spdx });
  }
  return rows;
}

/**
 * Pure metadata classification. Exact identifier match only: do not resolve
 * SPDX expressions, aliases, file-specific terms or model/dataset licenses.
 * The descriptor, if supplied, must come from the authenticated list for a
 * pinned screen; this helper itself grants no authority.
 */
export function classifyReportedLicense(identifier, descriptor) {
  if (typeof identifier !== 'string' ||
      (identifier !== 'NOT_VERIFIED' && !IDENTIFIER.test(identifier))) {
    throw new Error('Invalid reported license identifier');
  }
  if (UNRESOLVED.has(identifier.toUpperCase()) || descriptor === undefined) return 'unknown';
  if (typeof descriptor?.deprecated !== 'boolean' || typeof descriptor?.osiApproved !== 'boolean') {
    throw new Error('Invalid SPDX classification descriptor');
  }
  return descriptor.deprecated ? 'deprecated' : descriptor.osiApproved ? 'osi' : 'other';
}

/**
 * Stream-sized offline inputs, bounded by the public constants above.
 * No vendored license list and no assertion of legal clearance.
 */
export function screenGitHubMetadataLicenses(catalogBytes, spdxListBytes) {
  // The verified byte snapshot is synchronously decoded and hashed before
  // deriving any classification. Shared memory is refused by decodeBounded.
  const list = parseSpdxMetadata(spdxListBytes);
  if (sha256(spdxListBytes) !== SPDX_LICENSE_LIST_PIN.sha256 ||
      list.version !== SPDX_LICENSE_LIST_PIN.version || list.index.size !== SPDX_LICENSE_LIST_PIN.entries) {
    throw new Error('SPDX license list does not match the immutable reference pin');
  }
  const rows = parseLicenseCatalog(catalogBytes);
  const counts = { unknown: 0, osi: 0, deprecated: 0, other: 0 };
  const byIdentifier = new Map();
  for (const row of rows) {
    const identifier = row.reported_spdx;
    const entry = list.index.get(identifier);
    const status = classifyReportedLicense(identifier, entry);
    counts[status]++;
    if (!byIdentifier.has(identifier)) {
      byIdentifier.set(identifier, {
        identifier, repositoryCount: 0, status,
        osiApproved: status === 'unknown' ? null : entry.osiApproved,
        deprecated: status === 'unknown' ? null : entry.deprecated,
      });
    }
    byIdentifier.get(identifier).repositoryCount++;
  }
  return {
    schema: 'glorifier.geas.spdx-metadata-screen.v1',
    reference: SPDX_LICENSE_LIST_PIN,
    catalog_sha256: sha256(catalogBytes),
    repository_count: rows.length,
    counts,
    classifications: [...byIdentifier.values()].sort((a, b) => a.identifier.localeCompare(b.identifier, 'en')),
    evidence: 'METADATA_ONLY',
    license_cleared: false,
    adoption_approved: false,
    execution_authorized: false,
    publication_authorized: false,
    persistence_authorized: false,
  };
}
