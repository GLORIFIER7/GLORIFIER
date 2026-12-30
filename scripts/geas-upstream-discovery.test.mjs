import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  discoverOrganization,
  findRegisteredOwner,
  normalizeGitHubRepository,
  evaluateAdoptionGate,
} from './geas-upstream-discovery.mjs';

const config = JSON.parse(await readFile(new URL('../docs/architecture/geas-upstream-ecosystem-sources.json', import.meta.url), 'utf8'));
const entry = (name, override = {}) => ({
  full_name: 'openai/' + name,
  html_url: 'https://github.com/openai/' + name,
  description: 'A public repository',
  archived: false,
  fork: false,
  default_branch: 'main',
  license: { spdx_id: 'MIT' },
  ...override,
});
const response = (items, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => items,
});

test('registry is curated, uniquely keyed, and cannot approve external execution', () => {
  assert.ok(config.source_organizations.length >= 15);
  assert.ok(config.candidates.length >= 30);
  const owners = new Set(config.source_organizations.map((x) => x.owner.toLowerCase()));
  assert.equal(owners.size, config.source_organizations.length);
  for (const candidate of config.candidates) {
    assert.ok(owners.has(candidate.repository.split('/')[0].toLowerCase()));
    assert.equal(candidate.adoption_status, 'REVIEW_ONLY');
    assert.equal(candidate.source_code_imported, false);
    assert.equal(candidate.license_cleared, false);
    assert.equal(candidate.runtime_verified, false);
  }
  assert.equal(config.adoption_rules.deny_automatic_import, true);
  assert.equal(config.adoption_rules.deny_unapproved_spending, true);
});

test('case-insensitive selection stays inside the allowlisted organizations', () => {
  assert.equal(findRegisteredOwner('OPENAI', config.source_organizations).owner, 'openai');
  assert.equal(findRegisteredOwner('unknown-org', config.source_organizations), null);
  assert.equal(findRegisteredOwner('../openai', config.source_organizations), null);
});

test('normalizes metadata with an unverified license and no source import', () => {
  assert.deepEqual(normalizeGitHubRepository(entry('codex', {license: {spdx_id: 'Apache-2.0'}}), 'openai'), {
    repository: 'openai/codex',
    url: 'https://github.com/openai/codex',
    description: 'A public repository',
    archived: false,
    fork: false,
    default_branch: 'main',
    reported_spdx: 'Apache-2.0',
    license_review: 'NOT_VERIFIED',
    source_copied: false,
  });
});

test('rejects cross-organization and unsafe GitHub URL records', () => {
  assert.throws(() => normalizeGitHubRepository(entry('x', {full_name: 'evil/x'}), 'openai'), /owner|URL/);
  assert.throws(() => normalizeGitHubRepository(entry('x', {html_url: 'https://evil.example/x'}), 'openai'), /owner|URL/);
  assert.throws(() => normalizeGitHubRepository(entry('x', {html_url: 'https://github.com/openai/x/y'}), 'openai'), /owner|URL/);
});

test('discovers every page, deduplicates, and preserves archive metadata', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return response(new URL(url).searchParams.get('page') === '1' ? [entry('z'), entry('a')] :
      new URL(url).searchParams.get('page') === '2' ? [entry('a'), entry('b', {archived: true})] : []);
  };
  const inventory = await discoverOrganization('openai', {fetchImpl, perPage: 2, maxPages: 3, token: ''});
  assert.equal(inventory.complete, true);
  assert.equal(inventory.repository_count, 3);
  assert.deepEqual(inventory.repositories.map((x) => x.repository), ['openai/a', 'openai/b', 'openai/z']);
  assert.equal(inventory.repositories[1].archived, true);
  assert.equal(urls.length, 3);
  assert.ok(urls.every((url) => url.startsWith('https://api.github.com/orgs/openai/repos?')));
});

test('fails closed for HTTP errors, bad payloads, or page limit', async () => {
  await assert.rejects(discoverOrganization('openai', {fetchImpl: async () => response({}, 403)}), /HTTP 403/);
  await assert.rejects(discoverOrganization('openai', {fetchImpl: async () => response({repositories: []})}), /Invalid GitHub/);
  await assert.rejects(discoverOrganization('openai', {fetchImpl: async () => response([entry('a')]), perPage: 1, maxPages: 1}), /incomplete/);
});

test('no authorization header is sent without an explicit token', async () => {
  let headers;
  await discoverOrganization('openai', {
    token: '',
    fetchImpl: async (_url, options) => {headers = options.headers; return response([]);},
  });
  assert.equal(Object.hasOwn(headers, 'Authorization'), false);
  assert.equal(evaluateAdoptionGate({license_review: 'NOT_VERIFIED'}).approved, false);
  assert.equal(evaluateAdoptionGate({license_review: 'VERIFIED'}).approved, false);
});

test('pin delta separates unchanged exact observations from legacy and changed candidates', async () => {
  const { diffUpstreamCandidatePins } = await import('./geas-upstream-discovery.mjs');
  const row = (repository, observation) => ({
    repository, adoption_status: 'REVIEW_ONLY', source_code_imported: false,
    license_cleared: false, runtime_verified: false,
    ...(observation === undefined ? {} : { upstream_observation: observation }),
  });
  const snapshot = (...candidates) => ({ schema: config.schema, candidates });
  const pin = (value, archived = false) => ({ revision: value.repeat(40), license_sha256: 'c'.repeat(64), archived });
  const prior = snapshot(row('OpenAI/source', pin('a')), row('openai/legacy'), row('openai/remove'),
    row('openai/archive', pin('b')), row('openai/unchanged', pin('a')), row('openai/terms', pin('a')));
  const current = snapshot(row('openai/source', pin('b')), row('openai/LEGACY'), row('openai/add', pin('a')),
    row('openai/archive', pin('b', true)), row('OPENAI/unchanged', pin('a')),
    row('openai/terms', { ...pin('a'), license_sha256: 'd'.repeat(64) }));
  const result = diffUpstreamCandidatePins(prior, current);
  assert.deepEqual(result.added.map(x => x.repository), ['openai/add']);
  assert.deepEqual(result.removed.map(x => x.repository), ['openai/remove']);
  assert.deepEqual(result.changed.map(x => x.repository), ['openai/archive', 'openai/source', 'openai/terms']);
  assert.equal(result.unchanged_pins, 1);
  assert.equal(result.unpinned_in_both, 1);
  assert.equal(result.adoption_approved, false);
  assert.throws(() => diffUpstreamCandidatePins(snapshot(row('a/b'), row('A/B')), current), /Duplicate/);
  assert.throws(() => diffUpstreamCandidatePins(snapshot(row('a/..')), current), /Invalid/);
  assert.throws(() => diffUpstreamCandidatePins(snapshot(row('a/b', pin('z'))), current), /Invalid candidate provenance/);
  assert.throws(() => diffUpstreamCandidatePins(snapshot({ ...row('a/b'), license_cleared: true }), current), /Invalid review-only/);
  const pinnedInRegistry = config.candidates.filter((candidate) => candidate.upstream_observation).length;
  assert.deepEqual(
    config.candidates
      .filter((candidate) => candidate.upstream_observation?.observed_on === '2026-12-17')
      .map((candidate) => candidate.repository.toLowerCase())
      .sort(),
    [
      'json-schema-org/json-schema-spec',
      'open-telemetry/opentelemetry-specification',
      'spdx/spdx-spec',
      'sqlite/sqlite',
    ],
    'the four 2026-12-17 observations must stay pinned',
  );
  assert.equal(diffUpstreamCandidatePins(config, config).unchanged_pins, pinnedInRegistry);
  assert.equal(config.observed_on, '2026-11-21', 'new pins must not refresh the legacy baseline');
});

test('T3 Code is revision pinned, source-review-only and cannot authorize import or execution', () => {
  const owner = findRegisteredOwner('pingdotgg', config.source_organizations);
  assert.equal(owner.allow_read_only_discovery, true);
  assert.equal(owner.authorization_to_import, false);
  const row = config.candidates.find((candidate) => candidate.repository === 'pingdotgg/t3code');
  assert.equal(row.adoption_status, 'REVIEW_ONLY');
  assert.equal(row.upstream_observation.revision, '60863d9108824a9a56626b591b4bbc59942e35cd');
  assert.equal(row.upstream_observation.license_sha256, '935d8f2af0c703f9c39517ee57cc4930b19d02d533be930b63f0e82f93614b43');
  assert.equal(row.upstream_observation.reported_spdx, 'MIT');
  assert.equal(row.source_code_imported, false);
  assert.equal(row.license_cleared, false);
  assert.equal(row.runtime_verified, false);
  assert.equal(evaluateAdoptionGate(row).approved, false);
});

test('Blood is a pinned design reference and provides no runtime authority', () => {
  const owner = findRegisteredOwner('anomalyco', config.source_organizations);
  assert.ok(owner, 'Anomaly review-only discovery owner must exist');
  assert.equal(owner.allow_read_only_discovery, true);
  assert.equal(owner.authorization_to_import, false);
  const row = config.candidates.find((candidate) => candidate.repository === 'anomalyco/blood');
  assert.ok(row, 'Blood review-only candidate must exist');
  assert.ok(row.upstream_observation, 'Blood pin provenance must exist');
  assert.equal(row.adoption_status, 'REVIEW_ONLY');
  assert.equal(row.source_code_imported, false);
  assert.equal(row.license_cleared, false);
  assert.equal(row.runtime_verified, false);
  assert.equal(row.upstream_observation.revision, 'f3fc22cb0beab5bef698feaf274a7d472deb61af');
  assert.equal(row.upstream_observation.license_sha256, 'b1fe69afe2f6fe0884efc8936dab69bbdf3a319b3828a965ee1304fbd6a60021');
  assert.equal(row.upstream_observation.reported_spdx, 'MIT');
  assert.equal(row.upstream_observation.dependency_review, 'NOT_VERIFIED');
  assert.equal(row.upstream_observation.security_review, 'NOT_VERIFIED');
  assert.equal(evaluateAdoptionGate(row).approved, false);
});

test('DeepSeek and Qwen source pins remain review-only', () => {
  for (const [repository, revision, digest] of [
    ['deepseek-ai/deepseek-harness', 'c66d0951286d8351e85186dc50d660ae2703ba4c', 'ebb4f09972aee8608be255debaf78451a68e95c290f55c240dec2ecfa16ea6be'],
    ['QwenLM/qwen-code', 'fc03a26a981804b78ee78ddcb12071f3290e30f2', '55367b61ccd2a016a0159ad886bd66a3ee6cb5e873d0c75c803c897dd245b075'],
    ['QwenLM/Qwen-Agent', '31a4d36d123688581a9e9744427272b33ce940e0', 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'],
  ]) {
    const entry = config.candidates.find((candidate) => candidate.repository === repository);
    assert.ok(entry);
    assert.equal(entry.upstream_observation.revision, revision);
    assert.equal(entry.upstream_observation.license_sha256, digest);
    assert.equal(entry.runtime_verified, false);
    assert.equal(entry.source_code_imported, false);
    assert.equal(evaluateAdoptionGate(entry).approved, false);
  }
});


test('Dial is a pinned repository-only reference, not permission to enumerate a personal account', async () => {
  const owner = findRegisteredOwner('KiidxAtlas', config.source_organizations);
  assert.equal(owner.source, 'github_repository');
  assert.equal(owner.allow_read_only_discovery, false);
  const row = config.candidates.find(candidate => candidate.repository === 'KiidxAtlas/dial');
  assert.equal(row.upstream_observation.revision, '2d45d2c0d7092a0ce99f85581820c1986af4c0fd');
  assert.equal(row.upstream_observation.license_sha256, 'dfdc5ff4d8440806b348a34fe66851f3baef544b476f75677f77f7e11aacaccd');
  assert.equal(row.upstream_observation.reported_spdx, 'MIT');
  assert.equal(evaluateAdoptionGate(row).approved, false);
  let requests = 0;
  await assert.rejects(discoverOrganization('KiidxAtlas', { fetchImpl: async () => { requests++; return response([]); } }), /organization discovery/);
  assert.equal(requests, 0);
});
