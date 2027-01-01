import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import test from 'node:test';

const canonicalNodes = [
  { id: 'railway', name: 'Railway', url: 'https://railway.example/', category: 'production' },
  { id: 'changed', name: 'Changed', url: 'https://current.example/', category: 'repository' },
  { id: 'absent', name: 'No capture yet', url: 'https://absent.example/', category: 'ecosystem' }
];
const source = 'GLORIFIER Canonical Ecosystem Registry';
const earlier = '2026-12-01T00:00:00.000Z';
const later = '2026-12-02T00:00:00.000Z';

function row(id, subject_id, evidence = {}) {
  return {
    id, subject_id, subject_type: 'endpoint', name: id,
    source, endpoint: 'https://railway.example/', observed_at: earlier,
    lifecycle: 'IDENTIFIED', authorization: 'configured', availability: 'configured',
    capabilities: [], evidence_refs: [], metadata: { lastPingAt: null },
    observation_hash: 'digest-' + id, ...evidence
  };
}

const recapturedAt = '2026-12-03T00:00:00.000Z';
const records = [
  row('retained', 'endpoint:railway'),
  row('current-before-change', 'endpoint:changed', { endpoint: canonicalNodes[1].url, observed_at: '2026-11-30T00:00:00.000Z' }),
  row('old-config', 'endpoint:changed', { endpoint: 'https://retired.example/' }),
  row('conflicting-source', 'endpoint:changed', { endpoint: canonicalNodes[1].url, source: 'noncanonical' }),
  row('conflicting-type', 'endpoint:changed', { endpoint: canonicalNodes[1].url, subject_type: 'agent' }),
  row('decommissioned', 'endpoint:retired'),
  ...Array.from({ length: 120 }, (_, i) => row('new-' + i, 'provider:' + i, {
    subject_type: 'provider', observed_at: later
  }))
];
const recentFirst = (a, b) => b.observed_at.localeCompare(a.observed_at) || b.id.localeCompare(a.id);
let nextQuery;
let providerFixtures = [];

const deps = {
  './db/postgres': 'getPostgresPool',
  './ai/provider-discovery': 'getGlobalProviderDiscoverySnapshot',
  './agent-registry': 'listRegisteredAgents',
  './global-sync': 'canonicalInternetNodes getLatestGlobalSyncManifest'
};
globalThis.__canonicalStatusFixture = {
  canonicalInternetNodes: canonicalNodes,
  getPostgresPool: () => ({ query: (...args) => nextQuery(...args) }),
  getGlobalProviderDiscoverySnapshot: () => providerFixtures,
  listRegisteredAgents: async () => [],
  getLatestGlobalSyncManifest: () => null
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/internet-discovery-fabric.ts') && specifier === './db/schema-setup') {
      return next(new URL('./db/schema-setup.ts', context.parentURL).href, context);
    }
    if (!context.parentURL?.endsWith('/internet-discovery-fabric.ts') || !Object.hasOwn(deps, specifier)) {
      return next(specifier, context);
    }
    return { url: 'fixture:' + specifier, shortCircuit: true };
  },
  load(url, context, next) {
    if (!url.startsWith('fixture:')) return next(url, context);
    const names = deps[url.slice(8)].split(' ');
    return { format: 'module', shortCircuit: true,
      source: names.map(name => 'export const ' + name + ' = globalThis.__canonicalStatusFixture.' + name + ';').join('\n') };
  }
});
const discovery = await import('./internet-discovery-fabric.ts');
hooks.deregister();
delete globalThis.__canonicalStatusFixture;

function mockStatement(sql, args) {
  if (sql.includes('CREATE TABLE IF NOT EXISTS')) return { rows: [] };
  if (sql.includes('CROSS JOIN LATERAL')) {
    assert.match(sql, /subject_id = canonical\.subject_id AND subject_type = 'endpoint'/);
    assert.match(sql, /source = 'GLORIFIER Canonical Ecosystem Registry'\s+ORDER BY observed_at DESC, id DESC LIMIT 1\s+\) AS latest\s+WHERE latest\.endpoint = canonical\.endpoint/);
    assert.deepEqual(args, [canonicalNodes.map(n => 'endpoint:' + n.id), canonicalNodes.map(n => n.url)]);
    const rows = args[0].flatMap((subjectId, i) => records
      .filter(r => r.subject_id === subjectId && r.subject_type === 'endpoint' && r.source === source)
      .sort(recentFirst).slice(0, 1).filter(r => r.endpoint === args[1][i]));
    return { rows };
  }
  assert.match(sql, /ORDER BY observed_at DESC(?:, id DESC)? LIMIT \$1/);
  return { rows: records.slice().sort(recentFirst).slice(0, args[0]) };
}

test('canonical endpoint identity and evidence remain visible after more than 100 newer events', async t => {
  const pgliteModule = process.env.WORLD_GRAPH_TEST_PGLITE;
  let insertRecord;
  if (pgliteModule) {
    const { PGlite } = await import(pgliteModule);
    const db = new PGlite();
    t.after(() => db.close());
    nextQuery = (sql, args) => args ? db.query(sql, args) : db.exec(sql);
    await discovery.initializeInternetDiscoveryFabric();
    insertRecord = (record) => db.query(`INSERT INTO glorifier_world_graph_observations
        (id, subject_id, subject_type, name, source, endpoint, observed_at, lifecycle, "authorization", availability, observation_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [record.id, record.subject_id, record.subject_type, record.name, record.source, record.endpoint,
        record.observed_at, record.lifecycle, record.authorization, record.availability, record.observation_hash]);
    for (const record of records) await insertRecord(record);
  } else {
    nextQuery = mockStatement;
    insertRecord = (record) => { records.push(record); };
  }

  const recent = await discovery.getInternetDiscoveryFabricSnapshot(100);
  assert.equal(recent.length, 100);
  assert.equal(recent.some(r => r.subjectId.startsWith('endpoint:')), false);
  const status = await discovery.getInternetDiscoveryFabricStatus(100);
  assert.deepEqual(status.observations, recent);
  assert.deepEqual(status.canonicalEndpoints.map(n => n.subjectId), ['endpoint:railway', 'endpoint:changed', 'endpoint:absent']);
  const retained = status.canonicalEndpoints[0].latestObservation;
  assert.equal(retained.id, 'retained');
  assert.equal(new Date(retained.observedAt).toISOString(), earlier);
  assert.equal(retained.observationHash, 'digest-retained');
  assert.equal(status.canonicalEndpoints[1].url, canonicalNodes[1].url);
  assert.equal(status.canonicalEndpoints[1].latestObservation, null, 'reverting to an earlier URL must not revive pre-change evidence');
  await insertRecord(row('current-recaptured', 'endpoint:changed', { endpoint: canonicalNodes[1].url, observed_at: recapturedAt }));
  await insertRecord(row('later-wrong-source', 'endpoint:changed', {
    endpoint: 'https://wrong-source.example/', source: 'noncanonical', observed_at: '2026-12-04T00:00:00.000Z'
  }));
  await insertRecord(row('later-wrong-type', 'endpoint:changed', {
    endpoint: 'https://wrong-type.example/', subject_type: 'agent', observed_at: '2026-12-05T00:00:00.000Z'
  }));
  const recaptured = (await discovery.getInternetDiscoveryFabricStatus(1)).canonicalEndpoints[1].latestObservation;
  assert.equal(recaptured.id, 'current-recaptured');
  assert.equal(new Date(recaptured.observedAt).toISOString(), recapturedAt);
  assert.equal(recaptured.observationHash, 'digest-current-recaptured');
  const historyIds = (await discovery.getInternetDiscoveryFabricSnapshot(500)).map(record => record.id);
  assert.ok(historyIds.includes('current-before-change') && historyIds.includes('old-config'), 'retain distinct historical captures');
  assert.equal(status.canonicalEndpoints[2].latestObservation, null, 'do not fabricate evidence for an unobserved endpoint');
  assert.equal((await discovery.getInternetDiscoveryFabricStatus(1)).observations.length, 1);
});

test('HTTP status handler exposes the composite result while retaining the 100-row recent limit', async () => {
  const server = await readFile(new URL('../../server.ts', import.meta.url), 'utf8');
  const route = server.slice(server.indexOf("app.get('/api/internet-discovery/status'"), server.indexOf("app.post('/api/internet-discovery/run'"));
  assert.match(route, /\.\.\.\(await getInternetDiscoveryFabricStatus\(100\)\)/);
});

test('provider observations separate configured credentials, authentication, and availability', async t => {
  const base = { name: 'Fixture', endpoint: 'https://provider.example/', configured: true,
    authenticated: true, authorization: 'configured', availability: 'available',
    capabilities: [], models: [], latencyMs: 1, reason: null, lastCheckedAt: earlier };
  providerFixtures = [
    { ...base, id: 'configured-only', authenticated: false },
    { ...base, id: 'pending', authorization: 'pending' },
    { ...base, id: 'verified' },
    { ...base, id: 'unreachable', authenticated: false, availability: 'unreachable' },
    { ...base, id: 'unconfigured', configured: false, authenticated: false,
      authorization: 'not-configured', availability: 'unconfigured' },
    { ...base, id: 'mimo', name: 'Xiaomi MiMo', configured: false, authenticated: false,
      authorization: 'not-configured', availability: 'unconfigured', lastCheckedAt: null },
    { ...base, id: 'missing-observation', lastCheckedAt: null },
    { ...base, id: 'invalid-observation', lastCheckedAt: 'not-a-time' },
    { ...base, id: 'future-observation', lastCheckedAt: '9999-01-01T00:00:00.000Z' }
  ];
  t.after(() => { providerFixtures = []; });
  const inserted = [];
  nextQuery = async (sql, args) => {
    if (sql.includes('CREATE TABLE IF NOT EXISTS')) return { rows: [] };
    assert.match(sql, /INSERT INTO glorifier_world_graph_observations/);
    inserted.push(args);
    return { rows: [] };
  };
  const cycle = await discovery.runInternetDiscoveryFabricCycle();
  const providers = cycle.observations.filter(item => item.subjectType === 'provider');
  const actual = providers.map(item => [item.subjectId, item.authorization, item.lifecycle]);
  assert.deepEqual(actual, [
    ['provider:configured-only', 'configured', 'AVAILABLE'],
    ['provider:pending', 'pending', 'AVAILABLE'],
    ['provider:verified', 'authorized', 'VERIFIED'],
    ['provider:unreachable', 'configured', 'DEGRADED'],
    ['provider:unconfigured', 'not-authorized', 'IDENTIFIED'],
    ['provider:missing-observation', 'configured', 'AVAILABLE'],
    ['provider:invalid-observation', 'configured', 'AVAILABLE'],
    ['provider:future-observation', 'configured', 'AVAILABLE']
  ]);
  assert.deepEqual(inserted.filter(args => args[2] === 'provider').map(args => [args[1], args[8], args[7]]), actual);
  for (const provider of providers.slice(-3)) assert.deepEqual(provider.evidenceRefs, []);
});
