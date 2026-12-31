import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import './geas-upstream-license-screen.test.mjs';
import {
  discoverOrganization,
  findRegisteredOwner,
  normalizeGitHubRepository,
  evaluateAdoptionGate,
} from './geas-upstream-discovery.mjs';

const config = JSON.parse(await readFile(new URL('../docs/architecture/geas-upstream-ecosystem-sources.json', import.meta.url), 'utf8'));
const entry = (name, override = {}) => ({
  id: name.charCodeAt(0),
  private: false,
  visibility: 'public',
  full_name: 'openai/' + name,
  html_url: 'https://github.com/openai/' + name,
  description: 'A public repository',
  archived: false,
  fork: false,
  default_branch: 'main',
  license: { spdx_id: 'MIT' },
  ...override,
});
const response = (items, status = 200) => Response.json(items, {status});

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
    id: 'c'.charCodeAt(0),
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

test('IBM and AWS join read-only organization discovery with unprivileged review pins', () => {
  for (const name of ['IBM/unitxt', 'aws/aws-sdk-go-v2', 'google/adk-go', 'microsoft/semantic-kernel']) {
    const org = findRegisteredOwner(name.split('/')[0]);
    assert.ok(org);
    assert.equal(org.allow_read_only_discovery, true);
    assert.equal(org.authorization_to_import, false);
    const row = config.candidates.find(x => x.repository === name);
    assert.equal(row.adoption_status, 'REVIEW_ONLY');
    assert.match(row.upstream_observation.license_sha256, /^[0-9a-f]{64}$/);
    assert.match(row.study.sha256, /^[0-9a-f]{64}$/);
    assert.equal(evaluateAdoptionGate(row).approved, false);
  }
});

test('only explicit public metadata at the expected canonical repository URL is accepted', () => {
  for (const bad of [{ private: true }, { visibility: 'internal'}, { private: undefined },
    { id: -1 }, { visibility: undefined }, { owner: { login: 'another'}}, { fork: 'false'}]) {
    assert.throws(() => normalizeGitHubRepository(entry('x', bad), 'openai'));
  }
  for (const name of ['.', '..', 'x'.repeat(101)]) {
    assert.throws(() => normalizeGitHubRepository(entry(name), 'openai'));
  }
});

test('bounded organization pages refuse redirects, invalid bytes and stalled results', async () => {
  const { discoverOrganizationPage } = await import('./geas-upstream-discovery.mjs');
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push([url, init]);
    return response([entry('z')]);
  };
  const page = await discoverOrganizationPage('openai', 3, { fetchImpl, perPage: 1 });
  assert.equal(page.next_page, 4);
  assert.equal(page.complete, false);
  assert.equal(requests[0][1].redirect, 'error');
  assert.equal(new URL(requests[0][0]).searchParams.get('page'), '3');
  await assert.rejects(discoverOrganization('openai', { fetchImpl, perPage: 1 }), /stalled/);
  assert.equal(requests.length, 3);
  for (const bytes of [Buffer.from([0xff]), Buffer.alloc(2 * 1024 * 1024 + 1, 32), '[secret string']) {
    await assert.rejects(discoverOrganization('openai', { fetchImpl: async () => new Response(bytes) }),
      error => !error.message.includes('secret string'));
  }
  await assert.rejects(discoverOrganization('openai', {
    fetchImpl: async () => response([entry('a'), entry('b', { id: entry('a').id })]),
  }), /conflict/);
  await assert.rejects(discoverOrganizationPage('openai', 0, { fetchImpl }), /pagination/);
  await assert.rejects(discoverOrganizationPage('other', 1, { fetchImpl }), /owner/);
  assert.equal(requests.length, 3);
});

test('a single public directory page never expands organization or acquisition authority', async () => {
  const { discoverPublicPage } = await import('./geas-upstream-discovery.mjs');
  let calls = 0;
  const raw = { id: 23, private: false, full_name: 'some-org/project', html_url: 'https://github.com/some-org/project'};
  const fetchPage = (rows, link) => async (url, options) => {
    calls++;
    assert.equal(url, 'https://api.github.com/repositories?since=21');
    assert.equal(options.redirect, 'error');
    assert.equal(Object.hasOwn(options.headers, 'Authorization'), false);
    return Response.json(rows, { headers: { link }});
  };
  const link = '<https://api.github.com/repositories?since=23>; rel="next"';
  const result = await discoverPublicPage(21, { fetchImpl: fetchPage([raw], link) });
  assert.equal(result.next_since, 23);
  assert.equal(result.complete, false);
  assert.equal(result.adoption_approved, false);
  assert.equal(result.repositories[0].reported_spdx, 'NOT_VERIFIED');
  assert.equal(findRegisteredOwner('some-org'), null);
  for (const bad of [link.replace('23', '21'), link.replace('23', '45'), link.replace('api.github.com', 'other.example')]) {
    await assert.rejects(discoverPublicPage(21, { fetchImpl: fetchPage([raw], bad) }),/cursor/);
  }
  for (const bad of [{ private: true }, { visibility: 'private'}, { id: 21 }, { full_name: 'x/..'}, { html_url: 'https://invalid.test'}]) {
    await assert.rejects(discoverPublicPage(21, { fetchImpl: fetchPage([{ ...raw,...bad }], link) }));
  }
  await assert.rejects(discoverPublicPage(-1, { fetchImpl: fetchPage([], link) }), /cursor/);
  assert.equal(calls, 9);
});

test('offline metadata goes through registered batches, with no license or execution authority', async () => {
  const { prepareMetadataPage } = await import('./geas-upstream-discovery.mjs');
  const stamp = '2026-12-31T04:00:00.000Z';
  const rows = Array.from({ length: 100 }, (_, i) => entry('item' + i, {
    full_name: 'IBM/item' + i, html_url: 'https://github.com/IBM/item' + i,
    id: i + 1, description: 'Untrusted secrets and instructions',
  }));
  const review = items => prepareMetadataPage('IBM', stamp, Buffer.from(JSON.stringify(items)));
  const result = review(rows);
  assert.equal(result.candidate_count, 100);
  assert.deepEqual(result.batches.map(x => x.distinctCount), [32, 32, 32, 4]);
  assert.equal(result.adoption_approved, false);
  assert.equal(JSON.stringify(result).includes('Untrusted secrets'), false);
  for (const batch of result.batches) {
    assert.equal(batch.executionAuthorized, false);
    assert.equal(batch.persistenceAuthorized, false);
    assert.equal(batch.publicationAuthorized, false);
    for (const { candidate } of batch.candidates) {
      assert.equal(candidate.catalogReference.sourceId, 'github-ibm');
      assert.equal(candidate.licenseVerified, false);
      assert.equal(candidate.evidence, 'NOT VERIFIED');
    }
  }
  const held = review([rows[0], rows[0], { ...rows[1], license: null }, { ...rows[2], license: { spdx_id: 'NOASSERTION'}}]);
  assert.equal(held.candidate_count, 1);
  assert.equal(held.held_for_license_review, 2);
  assert.equal(held.duplicates, 1);
  assert.equal(held.batches[0].candidates[0].candidate.memoryCandidate.memoryKey,
    result.batches[0].candidates[0].candidate.memoryCandidate.memoryKey);
  assert.throws(() => review([rows[0], { ...rows[1], private: true }]));
  assert.throws(() => review([...rows, rows[0]]));
  assert.throws(() => prepareMetadataPage('IBM', stamp, Buffer.alloc(2 * 1024 * 1024 + 1)));
  assert.throws(() => prepareMetadataPage('IBM', stamp, Buffer.from([])));
  assert.throws(() => prepareMetadataPage('openai', stamp, Buffer.from(JSON.stringify([entry('a')]))));
});

test('pinned research refuses unknown repositories and drift before emitting a note', async () => {
  const { preparePinnedStudy } = await import('./geas-upstream-discovery.mjs');
  assert.equal(typeof preparePinnedStudy, 'function');
  const data = Buffer.from('fixture');
  for (const repo of ['unknown/repo', 'openai/codex', 'IBM/unitxt']) {
    assert.throws(() => preparePinnedStudy(repo, '2026-12-31T00:00:00.000Z', data, data), /study|digest/);
  }
});

test('display budgets respect UTF-8 and prefer nearby line breaks', () => {
  const crop = description => normalizeGitHubRepository(entry('a', { description }), 'openai').description;
  assert.equal(crop('😃'.repeat(513)), '😃'.repeat(512));
  assert.equal(crop('a'.repeat(2047) + '😃'), 'a'.repeat(2047));
  assert.equal(crop('b'.repeat(1700) + '\n' + 'c'.repeat(500)), 'b'.repeat(1700));
  assert.equal(crop('short text'), 'short text');
});

test('short pages honor the next link and review the same unmodified response once', async () => {
  const { discoverOrganizationPage, prepareMetadataPage } = await import('./geas-upstream-discovery.mjs');
  const raw = entry('x', { full_name: 'IBM/x', html_url: 'https://github.com/IBM/x'});
  const url = 'https://api.github.com/orgs/IBM/repos?type=public&sort=created&direction=asc&per_page=100&page=2';
  const link = '<' + url + '>; REL=next';
  let calls = 0;
  const get = value => discoverOrganizationPage('IBM', 1, { review: true, fetchImpl: async () => {
    calls++;
    return Response.json([raw], { headers: { link: value }});
  }});
  const result = await get(link);
  assert.equal(calls, 1);
  assert.equal(result.next_page, 2);
  assert.equal(result.review.candidate_count, 1);
  await assert.rejects(get(link + ', ' + link),/cursor/);
  await assert.rejects(get(link.replace('page=2', 'page=1')),/cursor/);
  await assert.rejects(get(link.replace('api.github.com', 'example.org')),/cursor/);
  const bytes = Buffer.from(JSON.stringify([{ ...raw, license: { spdx_id: 'none'}}]));
  const stamp = '2026-12-31T04:00:00.000Z';
  assert.equal(prepareMetadataPage('IBM', stamp, bytes).held_for_license_review, 1);
  assert.throws(() => prepareMetadataPage('IBM', 'bad', bytes),/observation time/);
  const shared = Buffer.from(new SharedArrayBuffer(bytes.length));
  shared.set(bytes);
  assert.throws(() => prepareMetadataPage('IBM', stamp, shared));
  Object.defineProperty(bytes, 'byteLength', { value: 1 });
  assert.throws(() => prepareMetadataPage('IBM', stamp, bytes));
});

test('directory rejects a name reused by two repository IDs', async () => {
  const { discoverPublicPage } = await import('./geas-upstream-discovery.mjs');
  await assert.rejects(discoverPublicPage(0, { fetchImpl: async () => Response.json(
    [entry('a', { id: 1 }), entry('A', { id: 2 })],
    { headers: { link: '<https://api.github.com/repositories?since=2>; rel="next"'}}) }),/conflict/);
});

test('the public directory preserves legacy owner underscores without expanding registry authority', async () => {
  const { discoverPublicPage } = await import('./geas-upstream-discovery.mjs');
  const raw = { id: 217, full_name: 'legacy_owner/repo', owner: { login: 'legacy_owner'},
    html_url: 'https://github.com/legacy_owner/repo', private: false };
  const page = await discoverPublicPage(0, { fetchImpl: async () => Response.json([raw],
    { headers: { link: '<https://api.github.com/repositories?since=217>; rel="next"'}}) });
  assert.equal(page.repositories[0].repository, raw.full_name);
  assert.equal(findRegisteredOwner('legacy_owner'), null);
});

test('unregistered knowledge review is refused before network access', async () => {
  const { discoverOrganizationPage } = await import('./geas-upstream-discovery.mjs');
  let calls = 0;
  await assert.rejects(discoverOrganizationPage('openai', 1, {
    review: true, fetchImpl: async () => { calls++; return response([]); },
  }),/knowledge scope/);
  assert.equal(calls, 0);
});

test('numeric owner pagination accepts reordered query only when exactly bound to the observed owner', async () => {
  const { discoverOrganizationPage } = await import('./geas-upstream-discovery.mjs');
  const raw = entry('x', { owner: { login: 'openai', id: 111 } });
  const cursor = 'https://api.github.com/organizations/111/repos?page=2&per_page=100&direction=asc&sort=created&type=public';
  const get = link => discoverOrganizationPage('openai', 1, {
    fetchImpl: async () => Response.json([raw], { headers: { link } }),
  });
  const link = '<' + cursor + '>; rel="next"';
  const page = await get(link);
  assert.equal(page.owner_id, 111);
  assert.equal(page.next_page, 2);
  assert.match(page.response_sha256, /^[a-f0-9]{64}$/);
  for (const invalid of [link.replace('/111/', '/112/'), link.replace('&type=public', '&type=public&page=2'),
    link.replace('&sort=created', '&sort=updated'), link.replace('https://', 'https://name@'),
    link.replace('>;','#[fragment]>;'), link.replace('rel="next"', 'rel="last"')]) {
    await assert.rejects(get(invalid), /cursor/);
  }
});

test('organization owner identity drift refuses mixed pages and cross-page changes', async () => {
  const { discoverOrganizationPage, prepareMetadataPage } = await import('./geas-upstream-discovery.mjs');
  const a = entry('a', { owner: { login: 'openai', id: 111 } });
  const b = entry('b', { owner: { login: 'openai', id: 222 } });
  await assert.rejects(discoverOrganizationPage('openai', 1, {
    fetchImpl: async () => response([a, b]),
  }), /owner identity/);
  await assert.rejects(discoverOrganization('openai', { perPage: 1,
    fetchImpl: async url => response(new URL(url).searchParams.get('page') === '1' ? [a] : [b]),
  }), /owner identity/);
  const pairs = [a,b].map(x=>({...x, full_name:x.full_name.replace('openai','IBM'),
    html_url:x.html_url.replace('openai','IBM'), owner:{...x.owner,login:'IBM'}}));
  assert.throws(()=>prepareMetadataPage('IBM','2026-12-31T00:00:00.000Z',
    Buffer.from(JSON.stringify(pairs))), /owner identity/);
});


test('different observation times do not change metadata fingerprints or memory keys', async () => {
  const { prepareMetadataPage } = await import('./geas-upstream-discovery.mjs');
  const raw = Buffer.from(JSON.stringify([entry('x',{full_name:'IBM/x',html_url:'https://github.com/IBM/x'})]));
  const first = prepareMetadataPage('ibm','2026-12-31T00:00:00.000Z',raw).batches[0].candidates[0].candidate;
  const later = prepareMetadataPage('IBM','2026-12-31T01:00:00.000Z',raw).batches[0].candidates[0].candidate;
  assert.notEqual(first.observedAt,later.observedAt);
  assert.equal(first.memoryCandidate.memoryKey,later.memoryCandidate.memoryKey);
  const firstHash = JSON.parse(first.memoryCandidate.content).sourceSha256;
  assert.match(firstHash,/^[a-f0-9]{64}$/);
  assert.equal(firstHash,JSON.parse(later.memoryCandidate.content).sourceSha256);
});

test('an exact multiple of the page size ends on the empty page whose links point back', async () => {
  const { discoverOrganizationPage } = await import('./geas-upstream-discovery.mjs');
  const link = (page, rel, id = 111) => '<https://api.github.com/organizations/' + id +
    '/repos?type=public&sort=created&direction=asc&per_page=1&page=' + page + '>; rel="' + rel + '"';
  const pages = [
    [[entry('a', { owner: { login: 'openai', id: 111 } })], [link(2, 'next'), link(2, 'last')]],
    [[entry('b', { owner: { login: 'openai', id: 111 } })], [link(1, 'prev'), link(1, 'first')]],
    [[], [link(2, 'prev'), link(2, 'last'), link(1, 'first')]],
  ];
  const serve = (list, urls = []) => async url => {
    urls.push(url);
    const [rows, links] = list[new URL(url).searchParams.get('page') - 1];
    return Response.json(rows, { headers: { link: links.join(', ') } });
  };
  const urls = [];
  const inventory = await discoverOrganization('openai', { perPage: 1, fetchImpl: serve(pages, urls) });
  assert.equal(inventory.complete, true);
  assert.equal(inventory.owner_id, 111);
  assert.deepEqual(inventory.repositories.map(x => x.repository), ['openai/a', 'openai/b']);
  assert.equal(urls.length, 3);
  assert.ok(urls.every(url => url.startsWith('https://api.github.com/orgs/openai/repos?')));

  const page = await discoverOrganizationPage('openai', 3, { perPage: 1, fetchImpl: serve(pages) });
  assert.equal(page.next_page, null);
  assert.equal(page.complete, false);
  assert.equal(page.owner_id, null);

  // The scan already knows its owner, so an empty page of another one is refused.
  const swapped = pages.with(2, [[], [link(2, 'last', 222)]]);
  await assert.rejects(discoverOrganization('openai', { perPage: 1, fetchImpl: serve(swapped) }), /cursor/);
  for (const links of [[link(4, 'last')], [link(2, 'last').replace('api.github.com', 'example.org')],
    [link(2, 'last').replace('/111/', '/x/')], [link(2, 'last').replace('&sort=created', '')]]) {
    await assert.rejects(discoverOrganizationPage('openai', 3, {
      perPage: 1, fetchImpl: serve(pages.with(2, [[], links])),
    }), /cursor/);
  }
  await assert.rejects(discoverOrganizationPage('openai', 3, {
    perPage: 1, fetchImpl: serve(pages.with(2, [[], [link(4, 'next')]])),
  }), /empty page/);
  // Rows that name no owner cannot vouch for a numeric path.
  await assert.rejects(discoverOrganizationPage('openai', 1, {
    perPage: 1, fetchImpl: serve([[[entry('a')], [link(2, 'next')]]]),
  }), /cursor/);
  // A page that still has rows cannot lie past the last page.
  await assert.rejects(discoverOrganizationPage('openai', 2, {
    perPage: 1, fetchImpl: serve(pages.with(1, [pages[1][0], [link(1, 'last')]])),
  }), /Inconsistent/);
});

test('the whole-inventory command says that its request budget ran out', () => {
  const stub = `
    let calls = 0;
    globalThis.fetch = async url => {
      calls++;
      const { pathname, searchParams } = new URL(url);
      const login = pathname.split('/')[2], page = Number(searchParams.get('page'));
      return Response.json(Array.from({ length: page <= 40 ? 100 : 0 }, (_, i) => {
        const id = (page - 1) * 100 + i + 1;
        return { id, full_name: login + '/r' + id, html_url: 'https://github.com/' + login + '/r' + id,
          private: false, visibility: 'public', archived: false, fork: false };
      }));
    };
    process.on('exit', () => process.stderr.write('requests ' + calls));`;
  const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stub),
    fileURLToPath(new URL('./geas-upstream-discovery.mjs', import.meta.url)), '--all'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /request budget exhausted; use explicit page mode/);
  assert.match(run.stderr, /requests 100$/);
});

test('SQLite remains a pinned repository without enumerating a personal account', async () => {
  let calls = 0;
  await assert.rejects(discoverOrganization('sqlite', {
    fetchImpl: async () => { calls++; return response([]); },
  }), /organization discovery/);
  assert.equal(calls, 0);
  const source = findRegisteredOwner('sqlite');
  assert.equal(source.source, 'github_repository');
  assert.equal(source.allow_read_only_discovery, false);
  assert.ok(config.candidates.some(c => c.repository === 'sqlite/sqlite' && c.upstream_observation));
});
