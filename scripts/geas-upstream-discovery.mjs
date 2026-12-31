#!/usr/bin/env node
/**
 * GEAS read-only upstream discovery.
 * No repository clone, package install, source copy, execution, credential write,
 * production deployment, license clearance, or permission to spend is performed.
 *
 * Usage:
 *   node scripts/geas-upstream-discovery.mjs --list   (offline)
 *   node scripts/geas-upstream-discovery.mjs --org-page aws 1
 *   node scripts/geas-upstream-discovery.mjs --org-review-page IBM 1
 *   node scripts/geas-upstream-discovery.mjs --public-page 0
 *   node scripts/geas-upstream-discovery.mjs --org openai
 *   node scripts/geas-upstream-discovery.mjs --all   (refuses after 100 requests)
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { checkedKnowledgeSourceByteLength } from '../digital-me/src/knowledge-compute.mjs';
import {
  listWorldKnowledgeSources, prepareRegisteredKnowledgeBatch, WORLD_KNOWLEDGE_BATCH_LIMITS,
} from '../digital-me/src/world-knowledge.mjs';

const registry = JSON.parse(await readFile(
  new URL('../docs/architecture/geas-upstream-ecosystem-sources.json', import.meta.url),
  'utf8',
));
for (const source of registry.source_organizations) Object.freeze(source);
for (const candidate of registry.candidates) {
  Object.freeze(candidate.upstream_observation);
  Object.freeze(candidate.study);
  Object.freeze(candidate);
}
const safeSlug = /^[A-Za-z0-9_.-]+$/;
const API_ORIGIN = 'https://api.github.com';
export const SOURCE_ORGANIZATIONS = Object.freeze(registry.source_organizations);
export const REVIEW_CANDIDATES = Object.freeze(registry.candidates);

export function findRegisteredOwner(owner, organizations = SOURCE_ORGANIZATIONS) {
  if (typeof owner !== 'string' || !safeSlug.test(owner)) return null;
  return organizations.find((source) => source.owner.toLowerCase() === owner.toLowerCase()) || null;
}

/** Metadata discovery is not an approval function. Always fail closed. */
export function evaluateAdoptionGate(_candidate) {
  return {
    approved: false,
    status: 'REVIEW_REQUIRED',
    reasons: [
      'Upstream provenance, commit and file-specific license review required',
      'Dependency and supply-chain security review required',
      'GEAS authorization, tests, cost controls and human approval required',
    ],
  };
}

const PAGE_BYTES = 2 * 1024 * 1024;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const reportedLicense = record => {
  const id = record.license?.spdx_id;
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/.test(id) &&
    !['NOASSERTION', 'NONE'].includes(id.toUpperCase()) ? id : 'NOT_VERIFIED';
};

// Some historic GitHub logins in the public directory contain underscores.
const DIRECTORY_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;

function publicIdentity(record, pattern = REPOSITORY) {
  const name = record?.full_name;
  if (typeof name !== 'string' || !pattern.test(name) || ['.', '..'].includes(name.split('/')[1]) ||
      record.html_url !== 'https://github.com/' + name ||
      (record.owner !== undefined && record.owner?.login !== name.split('/')[0])) {
    throw new Error('GitHub repository owner or URL mismatch');
  }
  if (!Number.isSafeInteger(record.id) || record.id < 1 || record.private !== false ||
      (Object.hasOwn(record, 'visibility') && record.visibility !== 'public')) {
    throw new Error('Invalid or non-public GitHub repository');
  }
  return { id: record.id, repository: name, url: record.html_url };
}

function checkedOrganization(owner) {
  const source = findRegisteredOwner(owner);
  if (!source) throw new Error('Unknown or unapproved upstream GitHub owner');
  if (source.source !== 'github_org' || source.allow_read_only_discovery !== true) {
    throw new Error('Owner not authorized for organization discovery');
  }
  return source;
}

// Truncate display text on a meaningful boundary without splitting a code point.
// Descriptions remain untrusted data and are never used as memory notes.
function boundedDescription(value) {
  if (typeof value !== 'string') return '';
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= 2048) return value;
  let end = 2048;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  const prefix = bytes.subarray(0, end).toString('utf8');
  for (const separator of ['\n', ' ']) {
    const cut = prefix.lastIndexOf(separator);
    if (cut > prefix.length / 2) return prefix.slice(0, cut);
  }
  return prefix;
}

export function normalizeGitHubRepository(record, owner) {
  const source = checkedOrganization(owner);
  const identity = publicIdentity(record);
  if (identity.repository.split('/')[0].toLowerCase() !== source.owner.toLowerCase() ||
      record.visibility !== 'public' || typeof record.archived !== 'boolean' || typeof record.fork !== 'boolean') {
    throw new Error('Invalid GitHub owner or public repository metadata');
  }
  return {
    ...identity,
    description: boundedDescription(record.description),
    archived: record.archived,
    fork: record.fork,
    default_branch: typeof record.default_branch === 'string' ? record.default_branch : '',
    reported_spdx: reportedLicense(record),
    license_review: 'NOT_VERIFIED',
    source_copied: false,
  };
}

async function readBounded(stream, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > limit) throw new Error('Input exceeds byte limit');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function parsePage(bytes, limit) {
  let rows;
  try {
    rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid GitHub UTF-8 JSON');
  }
  if (!Array.isArray(rows) || rows.length > limit) throw new Error('Invalid GitHub repository response');
  return rows;
}

// The only request failure whose own message is shown. It never holds response data.
class RequestBudgetError extends Error {}

async function getPage(url, fetchImpl, token, limit) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (typeof token === 'string' && token !== '') headers.Authorization = 'Bearer ' + token;
  let response;
  try {
    response = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    if (error instanceof RequestBudgetError) throw error;
    throw new Error('GitHub request failed, inventory incomplete');
  }
  if (response.status !== 200 || !response.body || response.redirected) {
    throw new Error('GitHub API HTTP ' + response.status + ', inventory incomplete');
  }
  let bytes;
  try {
    bytes = await readBounded(response.body, PAGE_BYTES);
  } catch {
    throw new Error('GitHub page interrupted or exceeds 2 MiB');
  }
  return {
    rows: parsePage(bytes, limit), link: response.headers.get('link'),
    response_sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

// Prevent name reassignment, changes to review metadata, and endlessly replayed pages.
function addRecords(byId, byName, items) {
  const before = byId.size;
  for (const item of items) {
    const key = item.repository.toLowerCase();
    const prior = byId.get(item.id);
    if ((byName.has(key) && byName.get(key) !== item.id) ||
        (prior && JSON.stringify(prior) !== JSON.stringify(item))) {
      throw new Error('Repository identity or metadata conflict, inventory incomplete');
    }
    byName.set(key, item.id);
    byId.set(item.id, item);
  }
  if (items.length && byId.size === before) throw new Error('Pagination stalled, inventory incomplete');
}

// Accept only the simple Link relations used by the GitHub REST API. We
// validate the cursor, then construct the next request from local constants.
function paginationLinks(header) {
  const links = new Map();
  if (header === null) return links;
  if (header.length > 16_384) throw new Error('Oversized pagination cursor');
  for (const item of header.split(',')) {
    const match = /^<([^<>\s]+)>\s*;\s*rel\s*=\s*(?:"(next|prev|first|last)"|(next|prev|first|last))$/i.exec(item.trim());
    if (!match) throw new Error('Malformed pagination cursor');
    const relation = (match[2] ?? match[3]).toLowerCase();
    if (links.has(relation)) throw new Error('Ambiguous pagination cursor');
    links.set(relation, match[1]);
  }
  return links;
}

// GitHub can rewrite organization links to an immutable numeric ID, and
// parameter ordering is not significant. Never follow the returned URL.
// An empty page names no owner. Unless the caller already knows the ID, only
// the shape of a numeric path can be checked there.
function organizationCursor(value, expectedURL, ownerId, emptyPage) {
  let actual;
  try { actual = new URL(value); } catch { throw new Error('Invalid organization pagination cursor'); }
  const expected = new URL(expectedURL);
  const ownPath = actual.pathname === expected.pathname || (ownerId === null
    ? emptyPage && /^\/organizations\/[1-9][0-9]{0,15}\/repos$/.test(actual.pathname)
    : actual.pathname === '/organizations/' + ownerId + '/repos');
  const page = actual.searchParams.get('page');
  const names = [...actual.searchParams.keys()];
  if (actual.origin !== API_ORIGIN || actual.username || actual.password || actual.hash ||
      !ownPath ||
      names.length !== expected.searchParams.size || new Set(names).size !== names.length ||
      !/^[1-9][0-9]{0,5}$/.test(page ?? '') ||
      [...expected.searchParams].some(([key, val]) => key !== 'page' && actual.searchParams.get(key) !== val)) {
    throw new Error('Unexpected organization pagination cursor');
  }
  return Number(page);
}

function consistentOwnerIdentity(rows) {
  let ownerId = null;
  let missing = false;
  for (const row of rows) {
    const id = row?.owner?.id;
    if (id === undefined) { missing = true; continue; }
    if (!Number.isSafeInteger(id) || id < 1 || (ownerId !== null && id !== ownerId)) {
      throw new Error('Conflicting organization owner identity');
    }
    ownerId = id;
  }
  if (missing && ownerId !== null) throw new Error('Incomplete organization owner identity');
  return ownerId;
}

export async function discoverOrganizationPage(owner, page, {
  fetchImpl = globalThis.fetch, token = '', perPage = 100, review = false, knownOwnerId = null,
} = {}) {
  const source = checkedOrganization(owner);
  if (review) checkedKnowledgeScope(source);
  if (!Number.isSafeInteger(page) || page < 1 || page > 100 ||
      !Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100) {
    throw new Error('Invalid pagination bounds');
  }
  const url = API_ORIGIN + '/orgs/' + encodeURIComponent(source.owner) +
    '/repos?type=public&sort=created&direction=asc&per_page=' + perPage + '&page=' + page;
  const { rows, link, response_sha256 } = await getPage(url, fetchImpl, token, perPage);
  const ownerId = consistentOwnerIdentity(rows);
  const byId = new Map();
  addRecords(byId, new Map(), rows.map(raw => normalizeGitHubRepository(raw, source.owner)));
  const links = paginationLinks(link);
  const emptyPage = rows.length === 0;
  const cursor = relation => links.has(relation)
    ? organizationCursor(links.get(relation), url, ownerId ?? (emptyPage ? knownOwnerId : null), emptyPage) : null;
  const next = cursor('next');
  const last = cursor('last');
  if (next !== null && next !== page + 1) throw new Error('Unexpected organization pagination cursor');
  // After a full final page the scan asks for one more. GitHub answers with no
  // rows and a last link that points back, so only a page with rows contradicts it.
  if (last !== null && ((last < page && !emptyPage) || (next === null && last > page) ||
      (next !== null && last < next))) throw new Error('Inconsistent organization pagination cursor');
  const more = rows.length === perPage || next !== null;
  if (more && (page === 100 || emptyPage)) throw new Error('Inventory incomplete at page limit or empty page');
  return {
    schema: 'glorifier.geas.organization-page.v1', organization: source.owner, page, per_page: perPage,
    next_page: more ? page + 1 : null, complete: false, adoption_approved: false,
    owner_id: ownerId, response_sha256,
    repositories: [...byId.values()],
    ...(review ? { review: reviewRecords(source, new Date().toISOString(), rows.length, byId) } : {}),
  };
}

export async function discoverOrganization(owner, options = {}) {
  const selected = checkedOrganization(owner);
  const { maxPages = 100 } = options;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new Error('Invalid pagination bounds');
  const byId = new Map(), byName = new Map();
  let ownerId = null;
  let observedOwner = false;
  let complete = false;
  for (let page = 1; page <= maxPages && !complete; page++) {
    const batch = await discoverOrganizationPage(selected.owner, page, { ...options, knownOwnerId: ownerId });
    if (batch.repositories.length && observedOwner && batch.owner_id !== ownerId) {
      throw new Error('Organization owner identity changed, inventory incomplete');
    }
    if (batch.repositories.length) { ownerId = batch.owner_id; observedOwner = true; }
    addRecords(byId, byName, batch.repositories);
    complete = batch.next_page === null;
  }
  if (!complete) throw new Error('Inventory incomplete: maximum page count reached for ' + selected.owner);
  const sorted = [...byId.values()].sort((a, b) => a.repository.localeCompare(b.repository));
  return {
    organization: selected.owner, ecosystem: selected.ecosystem, complete: true, owner_id: ownerId,
    repository_count: sorted.length, repositories: sorted,
  };
}

// One explicit anonymous request. This public directory contains unregistered
// owners and no license assurance. Never follow a response URL or register an owner.
export async function discoverPublicPage(since, { fetchImpl = globalThis.fetch } = {}) {
  if (!Number.isSafeInteger(since) || since < 0) throw new Error('Invalid public directory cursor');
  const base = API_ORIGIN + '/repositories?since=';
  const { rows, link, response_sha256 } = await getPage(base + since, fetchImpl, '', 100);
  let last = since;
  const repositories = rows.map(raw => {
    const item = publicIdentity(raw, DIRECTORY_NAME);
    if (item.id <= last) throw new Error('Non-advancing public directory cursor');
    last = item.id;
    return { ...item, reported_spdx: reportedLicense(raw), license_review: 'NOT_VERIFIED', source_copied: false };
  });
  addRecords(new Map(), new Map(), repositories);
  const next = paginationLinks(link).get('next') ?? null;
  if (rows.length ? next !== base + last : next !== null) throw new Error('Invalid or missing public directory cursor');
  return {
    schema: 'glorifier.geas.public-directory-page.v1', since, next_since: next === null ? null : last,
    complete: false, adoption_approved: false, owners_registered: false, response_sha256, repositories,
  };
}

const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_CANDIDATES = 5000;
const REVISION = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;

// The page is pre-acquired public metadata. Exclude descriptions and branch names
// from both the generated note and its fingerprint. No raw record enters memory.
export function prepareMetadataPage(owner, observedAt, bytes) {
  const source = checkedOrganization(owner);
  if (types.isProxy(bytes) || !Buffer.isBuffer(bytes) || Object.getPrototypeOf(bytes) !== Buffer.prototype ||
      Object.hasOwn(bytes, 'byteLength') || Object.hasOwn(bytes, 'buffer') || types.isSharedArrayBuffer(bytes.buffer) ||
      bytes.byteLength > PAGE_BYTES) throw new Error('Invalid or oversized GitHub page buffer');
  const rows = parsePage(bytes, 100);
  consistentOwnerIdentity(rows);
  const byId = new Map();
  addRecords(byId, new Map(), rows.map(raw => normalizeGitHubRepository(raw, source.owner)));
  return reviewRecords(source, observedAt, rows.length, byId);
}

function checkedKnowledgeScope(source) {
  const sourceId = 'github-' + source.owner.toLowerCase();
  if (!listWorldKnowledgeSources().some(x => x.id === sourceId && x.scope === 'https://github.com/' + source.owner + '/')) {
    throw new Error('Unregistered GitHub knowledge scope');
  }
  return sourceId;
}

function reviewRecords(source, observedAt, inputCount, byId) {
  if (typeof observedAt !== 'string' || observedAt.length !== 24 || !Number.isFinite(Date.parse(observedAt)) ||
      new Date(observedAt).toISOString() !== observedAt) throw new Error('Invalid observation time');
  const sourceId = checkedKnowledgeScope(source);
  const observations = [];
  for (const row of byId.values()) {
    if (row.reported_spdx === 'NOT_VERIFIED') continue;
    const projection = {
      id: row.id, repository: row.repository, reported_spdx: row.reported_spdx, archived: row.archived, fork: row.fork,
    };
    observations.push({
      sourceId, sourceUrl: row.url, observedAt, sourceBytes: Buffer.from(JSON.stringify(projection)),
      note: 'GitHub metadata only for ' + row.repository + '. Reported license identifier ' + row.reported_spdx +
        '. Archive flag ' + row.archived + '. Fork flag ' + row.fork + '. Review at a pinned revision before reuse.',
    });
  }
  const batches = [];
  const size = WORLD_KNOWLEDGE_BATCH_LIMITS.maxObservations;
  for (let i = 0; i < observations.length; i += size) {
    batches.push(prepareRegisteredKnowledgeBatch(observations.slice(i, i + size)));
  }
  return {
    schema: 'glorifier.geas.metadata-review.v1', organization: source.owner, input_count: inputCount,
    duplicates: inputCount - byId.size, held_for_license_review: byId.size - observations.length,
    candidate_count: observations.length, fingerprint_scope: 'normalized-public-metadata',
    adoption_approved: false, batches,
  };
}

// Exact, pre-acquired bytes only. Never include third-party text in the output.
// These are observations about upstream designs, not permission to execute them.
export function preparePinnedStudy(repository, observedAt, sourceBytes, licenseBytes) {
  const row = REVIEW_CANDIDATES.find(item => item.repository === repository);
  const pin = row?.upstream_observation;
  if (!pin || !row.study || !REVISION.test(pin.revision) || row.adoption_status !== 'REVIEW_ONLY' ||
      row.source_code_imported !== false || row.license_cleared !== false || row.runtime_verified !== false) {
    throw new Error('No pinned review-only study');
  }
  for (const [bytes, digest] of [[sourceBytes, row.study.sha256], [licenseBytes, pin.license_sha256]]) {
    checkedKnowledgeSourceByteLength(bytes);
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Pinned study digest mismatch');
  }
  const source = checkedOrganization(repository.split('/')[0]);
  const base = 'https://github.com/' + repository + '/blob/' + pin.revision + '/';
  const batch = prepareRegisteredKnowledgeBatch([{
    sourceId: 'github-' + source.owner.toLowerCase(),
    sourceUrl: base + row.study.path, observedAt, sourceBytes, note: row.study.note,
  }]);
  return {
    schema: 'glorifier.geas.pinned-study.v1', repository, revision: pin.revision,
    source_url: base + row.study.path + '#' + row.study.lines, license_url: base + pin.license_path,
    license_sha256: pin.license_sha256, reported_spdx: pin.reported_spdx,
    adoption_approved: false, batch,
  };
}

async function studyFromStdin(repo, observedAt) {
  const bytes = await readBounded(process.stdin, 1024 * 1024);
  let payload;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid study JSON');
  }
  const decode = value => {
    if (typeof value !== 'string') throw new Error('Missing study bytes');
    const decoded = Buffer.from(value, 'base64');
    if (decoded.toString('base64') !== value) throw new Error('Invalid study encoding');
    return decoded;
  };
  return preparePinnedStudy(repo, observedAt, decode(payload?.source), decode(payload?.license));
}

function indexReviewCandidates(snapshot) {
  if (snapshot?.schema !== registry.schema || !Array.isArray(snapshot.candidates) ||
      snapshot.candidates.length > MAX_CANDIDATES) {
    throw new Error('Invalid or oversized source-registry snapshot');
  }
  const index = new Map();
  for (const row of snapshot.candidates) {
    const repository = row?.repository;
    if (typeof repository !== 'string' || !REPOSITORY.test(repository) ||
        ['.', '..'].includes(repository.split('/')[1]) || row.adoption_status !== 'REVIEW_ONLY' ||
        row.source_code_imported !== false || row.license_cleared !== false || row.runtime_verified !== false) {
      throw new Error('Invalid review-only candidate');
    }
    const observation = row.upstream_observation;
    if (observation !== undefined && (!observation || typeof observation.revision !== 'string' ||
        !REVISION.test(observation.revision) || typeof observation.license_sha256 !== 'string' ||
        !SHA256.test(observation.license_sha256) || typeof observation.archived !== 'boolean')) {
      throw new Error('Invalid candidate provenance');
    }
    const key = repository.toLowerCase();
    if (index.has(key)) throw new Error('Duplicate repository candidate');
    index.set(key, observation === undefined ? null : {
      revision: observation.revision,
      license_sha256: observation.license_sha256,
      archived: observation.archived,
    });
  }
  return index;
}

/** Local delta of observed pins, not a crawl, legal clearance, or review result. */
export function diffUpstreamCandidatePins(previous, current = registry) {
  const before = indexReviewCandidates(previous);
  const after = indexReviewCandidates(current);
  const added = [], removed = [], changed = [];
  let unchanged = 0;
  let unpinnedInBoth = 0;
  const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort(byCodeUnit)) {
    const oldPin = before.get(key);
    const newPin = after.get(key);
    if (!before.has(key)) added.push({ repository: key, observation: newPin });
    else if (!after.has(key)) removed.push({ repository: key, observation: oldPin });
    else if (oldPin === null && newPin === null) unpinnedInBoth++;
    else if (JSON.stringify(oldPin) !== JSON.stringify(newPin)) {
      changed.push({ repository: key, previous: oldPin, current: newPin });
    } else unchanged++;
  }
  return {
    schema: 'glorifier.geas.upstream-pin-delta.v1',
    adoption_approved: false,
    added, removed, changed, unchanged_pins: unchanged, unpinned_in_both: unpinnedInBoth,
  };
}

async function readPriorRegistry() {
  const bytes = await readBounded(process.stdin, MAX_REGISTRY_BYTES);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Prior registry is not valid UTF-8 JSON');
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 3 && ['--review-page', '--study'].includes(args[0])) {
    const result = args[0] === '--study'
      ? await studyFromStdin(args[1], args[2])
      : prepareMetadataPage(args[1], args[2], await readBounded(process.stdin, PAGE_BYTES));
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  if (args.length === 2 && args[0] === '--public-page' && /^(0|[1-9]\d*)$/.test(args[1])) {
    const result = await discoverPublicPage(Number(args[1]));
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  if (args.length === 3 && ['--org-page', '--org-review-page'].includes(args[0]) && /^[1-9]\d*$/.test(args[2])) {
    const result = await discoverOrganizationPage(args[1], Number(args[2]), {
      token: process.env.GITHUB_TOKEN || '', review: args[0] === '--org-review-page',
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  if (args.length === 1 && args[0] === '--pin-delta') {
    process.stdout.write(JSON.stringify(diffUpstreamCandidatePins(await readPriorRegistry()), null, 2) + '\n');
    return;
  }
  if (args.length === 1 && args[0] === '--list') {
    process.stdout.write(JSON.stringify({
      schema: registry.schema,
      observed_on: registry.observed_on,
      organizations: SOURCE_ORGANIZATIONS,
      candidates: REVIEW_CANDIDATES,
      adoption_approved: false,
    }, null, 2) + '\n');
    return;
  }
  if ((args.length !== 1 || args[0] !== '--all') &&
      (args.length !== 2 || args[0] !== '--org')) {
    throw new Error('Use --list, --pin-delta, --org, --all, --org-page, --public-page, --review-page, --org-review-page or --study');
  }
  const selected = args[0] === '--all'
    ? SOURCE_ORGANIZATIONS.filter(source => source.source === 'github_org' && source.allow_read_only_discovery === true)
    : [findRegisteredOwner(args[1])].filter(Boolean);
  if (!selected.length) throw new Error('Owner not in GEAS approved read-only source registry');
  const organizations = [];
  // Whole-command requests are bounded as well as individual pages. No
  // retry, parallel fanout, persistent scheduler or rate-limit circumvention.
  let requests = 0;
  const boundedFetch = (url, options) => {
    if (++requests > 100) throw new RequestBudgetError('Inventory request budget exhausted; use explicit page mode');
    return globalThis.fetch(url, options);
  };
  for (const source of selected) {
    organizations.push(await discoverOrganization(source.owner, {
      token: process.env.GITHUB_TOKEN || '', fetchImpl: boundedFetch,
    }));
  }
  const result = {
    schema: 'glorifier.geas.upstream-inventory.v1',
    observed_at: new Date().toISOString(),
    complete: true,
    public_github_organizations_covered: organizations.length,
    repository_count: organizations.reduce((sum, entry) => sum + entry.repository_count, 0),
    source_copied: false,
    licenses_approved: false,
    production_connected: false,
    caution: 'Read-only catalog of a bounded organization allowlist, not all repositories on the internet.',
    organizations,
  };
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Deliberately suppress external response bodies and secrets.
    process.stderr.write('GEAS upstream discovery failed: ' + error.message + '\n');
    process.exitCode = 1;
  });
}
