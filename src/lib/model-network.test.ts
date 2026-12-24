import { Pool } from 'pg';
import { discoverGlobalProviders } from './ai/provider-discovery';
import { getModelNetworkPolicy, listModelNetworkIdentities, runModelNetworkDiscovery } from './model-network';
import { strict as assert } from 'node:assert';
import { before, test } from 'node:test';

let assertionsCompleted = false;

before(async () => {
const policy = getModelNetworkPolicy();

if (policy.architecture !== 'GLORIFIER_MODEL_NETWORK') throw new Error('wrong model network architecture');
if (!policy.providerNeutral) throw new Error('provider neutrality missing');
if (!policy.identityRequired) throw new Error('identity requirement missing');
if (!policy.provenanceRequired) throw new Error('provenance requirement missing');
if (!policy.evidenceRequiredForVerification) throw new Error('evidence gate missing');
if (!policy.authorizationRequiredForExecution) throw new Error('authorization gate missing');
if (!policy.humanAuthorityRemainsHighest) throw new Error('human authority invariant missing');
if (policy.automaticFinancialTransfers) throw new Error('financial transfers must remain disabled');
if (policy.automaticCredentialRotation) throw new Error('credential rotation must remain disabled');
if (policy.universalInternetControlClaim) throw new Error('universal Internet control claim must remain disabled');

console.log('GLORIFIER Model Network policy invariants: PASS');
  assertionsCompleted = true;
});

test('existing assertions completed in setup hook', () => {
  assert.ok(assertionsCompleted, 'existing assertions completed before the test case');
});

test('the AI web index reads only the model columns it maps', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const originalQuery = Pool.prototype.query;
  const previousUrl = process.env.DATABASE_URL;
  // No connection is opened: every query on the pool is answered by this stub.
  process.env.DATABASE_URL ??= 'postgresql://offline-fixture.invalid/glorifier';
  (Pool.prototype as any).query = async function (sql: string, params: unknown[] = []) {
    queries.push({ sql, params });
    if (!/FROM glorifier_model_network_nodes ORDER BY/.test(sql)) return { rows: [] };
    return { rows: [{
      provider_id: 'openai', provider_name: 'OpenAI', model: 'fixture-model',
      capabilities: ['chat'], state: 'AVAILABLE', evidence_refs: ['provider-probe:openai:fixture'],
    }] };
  };
  try {
    const models = await listModelNetworkIdentities(5000);
    const read = queries.find(query => /FROM glorifier_model_network_nodes ORDER BY/.test(query.sql));
    assert.ok(read, 'model rows are read');
    assert.match(read.sql, /^\s*SELECT provider_id, provider_name, model, capabilities, state, evidence_refs\s+FROM/);
    assert.doesNotMatch(read.sql, /\*|metadata|observation_hash/);
    assert.deepEqual(read.params, [1000], 'the limit stays capped at 1000');
    assert.deepEqual(models, [{
      providerId: 'openai', providerName: 'OpenAI', model: 'fixture-model',
      capabilities: ['chat'], state: 'AVAILABLE', evidenceRefs: ['provider-probe:openai:fixture'],
    }]);
  } finally {
    (Pool.prototype as any).query = originalQuery;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  }
});

test('storing a provider catalog of 1,200 models takes a few statements, not one per model', async () => {
  const environment = { DATABASE_URL: 'postgresql://offline-fixture.invalid/glorifier', OPENROUTER_API_KEY: 'fixture-key', OPENROUTER_BASE_URL: '' };
  const previous = Object.keys(environment).map(key => [key, process.env[key]] as const);
  const originalFetch = globalThis.fetch;
  const originalQuery = Pool.prototype.query;
  const statements: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  Object.assign(process.env, environment);
  // Nothing leaves the machine: both the provider catalog and the database are stubs.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const { hostname } = new URL(input instanceof Request ? input.url : String(input));
    return hostname === 'openrouter.ai'
      ? Response.json({ data: Array.from({ length: 1200 }, (_, i) => ({ id: 'vendor/model-' + i })) })
      : Response.json({ error: { message: 'offline fixture' } }, { status: 503 });
  }) as typeof fetch;
  (Pool.prototype as any).query = async function (sql: string, params: unknown[] = []) {
    statements.push(sql);
    if (/INSERT INTO/.test(sql) && String(params[0]).startsWith('[')) {
      assert.ok(sql.includes('ORDER BY provider_id COLLATE "C", model COLLATE "C"'));
      assert.ok(sql.includes('WHERE glorifier_model_network_nodes.observed_at < EXCLUDED.observed_at'));
      const batch = JSON.parse(String(params[0]));
      assert.ok(batch.length <= 500);
      rows.push(...batch);
      return { rows: [], rowCount: batch.length };
    }
    return { rows: [], rowCount: 0 };
  };
  try {
    await discoverGlobalProviders('model-network-fixture', { persistConnections: false });
    const result = await runModelNetworkDiscovery('model-network-fixture');
    const discovered = result.nodes.filter(node => node.providerId === 'openrouter');
    assert.equal(discovered.length, 1200);
    assert.ok(statements.length < 10, `discovery sent ${statements.length} statements`);
    assert.equal(rows.length, result.nodeCount);
    assert.equal(result.acceptedNodeCount, result.nodeCount);
    const node = discovered.find(entry => entry.model === 'vendor/model-1199')!;
    assert.deepEqual(rows.find(row => row.id === node.id), {
      id: node.id, provider_id: 'openrouter', provider_name: 'OpenRouter', model: 'vendor/model-1199',
      capabilities: node.capabilities, state: node.state, observed_at: result.cycleAt, evidence_refs: node.evidenceRefs,
      metadata: node.metadata, observation_hash: node.observationHash,
    });
  } finally {
    globalThis.fetch = originalFetch;
    (Pool.prototype as any).query = originalQuery;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
