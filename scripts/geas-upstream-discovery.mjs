#!/usr/bin/env node
/**
 * GEAS read-only upstream discovery.
 * No repository clone, package install, source copy, execution, credential write,
 * production deployment, license clearance, or permission to spend is performed.
 *
 * Usage:
 *   node scripts/geas-upstream-discovery.mjs --list   (offline)
 *   node scripts/geas-upstream-discovery.mjs --org openai
 *   node scripts/geas-upstream-discovery.mjs --all   (many GitHub API requests)
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const registry = JSON.parse(await readFile(
  new URL('../docs/architecture/geas-upstream-ecosystem-sources.json', import.meta.url),
  'utf8',
));
const safeSlug = /^[A-Za-z0-9_.-]+$/;
const API_ORIGIN = 'https://api.github.com';
export const SOURCE_ORGANIZATIONS = Object.freeze(registry.source_organizations);
export const REVIEW_CANDIDATES = Object.freeze(registry.candidates);

export function findRegisteredOwner(owner, organizations = SOURCE_ORGANIZATIONS) {
  if (typeof owner !== 'string' || !safeSlug.test(owner)) return null;
  return organizations.find((source) => source.owner.toLowerCase() === owner.toLowerCase()) || null;
}

export function normalizeGitHubRepository(record, owner) {
  const fullName = record?.full_name;
  if (!findRegisteredOwner(owner) || typeof fullName !== 'string' ||
      !fullName.includes('/') || fullName.split('/').length !== 2) {
    throw new Error('Unregistered repository owner or invalid repository name');
  }
  const [actualOwner, name] = fullName.split('/');
  const expectedURL = 'https://github.com/' + actualOwner + '/' + name;
  if (actualOwner.toLowerCase() !== owner.toLowerCase() || !safeSlug.test(name) ||
      typeof record.html_url !== 'string' || record.html_url.toLowerCase() !== expectedURL.toLowerCase()) {
    throw new Error('GitHub repository owner or URL mismatch');
  }
  const spdx = record.license?.spdx_id;
  return {
    repository: fullName,
    url: record.html_url,
    description: typeof record.description === 'string' ? record.description : '',
    archived: record.archived === true,
    fork: record.fork === true,
    default_branch: typeof record.default_branch === 'string' ? record.default_branch : '',
    reported_spdx: typeof spdx === 'string' && spdx !== 'NOASSERTION' ? spdx : 'NOT_VERIFIED',
    license_review: 'NOT_VERIFIED', // GitHub metadata is not legal review.
    source_copied: false,
  };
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

export async function discoverOrganization(owner, {
  fetchImpl = globalThis.fetch,
  token = '',
  perPage = 100,
  maxPages = 100,
} = {}) {
  const selected = findRegisteredOwner(owner);
  if (!selected) throw new Error('Unknown or unapproved upstream GitHub owner');
  if (selected.source !== 'github_org' || selected.allow_read_only_discovery !== true) {
    throw new Error('Owner not authorized for organization discovery');
  }
  if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100 ||
      !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) {
    throw new Error('Invalid pagination bounds');
  }
  const repositories = new Map();
  let complete = false;
  for (let page = 1; page <= maxPages; page++) {
    const url = API_ORIGIN + '/orgs/' + encodeURIComponent(selected.owner) +
      '/repos?type=public&per_page=' + perPage + '&page=' + page;
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (typeof token === 'string' && token !== '') headers.Authorization = 'Bearer ' + token;
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error('GitHub API HTTP ' + response.status + '; inventory incomplete');
    const records = await response.json();
    if (!Array.isArray(records)) throw new Error('Invalid GitHub repository response');
    for (const raw of records) {
      const item = normalizeGitHubRepository(raw, selected.owner);
      repositories.set(item.repository.toLowerCase(), item);
    }
    if (records.length < perPage) { complete = true; break; }
  }
  if (!complete) throw new Error('Inventory incomplete: maximum page count reached for ' + selected.owner);
  const sorted = [...repositories.values()].sort((a, b) => a.repository.localeCompare(b.repository));
  return {
    organization: selected.owner,
    ecosystem: selected.ecosystem,
    complete: true,
    repository_count: sorted.length,
    repositories: sorted,
  };
}

const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_CANDIDATES = 5000;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const REVISION = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;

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
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    // Count bytes even if a caller set a string encoding on stdin.
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    size += bytes.length;
    if (size > MAX_REGISTRY_BYTES) throw new Error('Prior registry exceeds 1 MiB');
    chunks.push(bytes);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Error('Prior registry is not valid UTF-8 JSON');
  }
}

async function main() {
  const args = process.argv.slice(2);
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
    throw new Error('Use --list, --pin-delta < prior-registry.json, --org <registered-owner>, or --all');
  }
  const selected = args[0] === '--all'
    ? SOURCE_ORGANIZATIONS.filter(source => source.source === 'github_org' && source.allow_read_only_discovery === true)
    : [findRegisteredOwner(args[1])].filter(Boolean);
  if (!selected.length) throw new Error('Owner not in GEAS approved read-only source registry');
  const organizations = [];
  for (const source of selected) {
    organizations.push(await discoverOrganization(source.owner, {
      token: process.env.GITHUB_TOKEN || '',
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
