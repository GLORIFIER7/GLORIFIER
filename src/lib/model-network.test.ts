import { Pool } from 'pg';
import { getModelNetworkPolicy, listModelNetworkIdentities } from './model-network';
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
