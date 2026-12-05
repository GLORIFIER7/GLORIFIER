import test from 'node:test';
import assert from 'node:assert/strict';
import { REA, assessReaDiscovery } from '../src/rea-capability.mjs';

const ready = { enabled: true, isolationVerified: true, integrityVerified: true,
  zeroCostVerified: true, networkDisabled: true, credentialsAbsent: true,
  packageVersion: '7.0.0', sourceSha: 'aad8b47f7eea3c2208eeac4baf8d0dff9d3374f4' };
const tools = { tools: [{ name: 'analyze_javascript_application' }] };
test('pinned capability is disabled by default and never authorizes execution', () => {
  assert.equal(REA.enabledByDefault, false);
  assert.equal(assessReaDiscovery(undefined, tools).status, 'DISABLED');
  assert.equal(assessReaDiscovery(ready, tools).executionAuthorized, false);
});
test('every missing or invalid prerequisite fails closed', () => {
  for (const key of Object.keys(ready)) {
    const incomplete = { ...ready }; delete incomplete[key];
    assert.equal(assessReaDiscovery(incomplete, tools).status, 'DISABLED', key);
    assert.equal(assessReaDiscovery({ ...ready, [key]: null }, tools).status, 'DISABLED', key);
  }
  assert.equal(assessReaDiscovery(Object.create(ready), tools).status, 'DISABLED');
  assert.equal(assessReaDiscovery({ ...ready, packageVersion: 'latest' }, tools).status, 'DISABLED');
});
test('discovery cannot become proof of invocation or a grant', () => {
  const r = assessReaDiscovery(ready, tools);
  assert.equal(r.status, 'CATALOG_OBSERVED');
  assert.equal(r.evidence, 'NOT VERIFIED');
  assert.equal(r.executionAuthorized, false);
  assert.equal(r.writeAuthorized, false);
  assert.equal(r.paidInferenceAuthorized, false);
});
test('rejects missing, ambiguous, oversized or inherited tool metadata', () => {
  for (const catalog of [null, {}, {tools: []}, {tools: [{name: 'other'}]},
    {tools: [...tools.tools, ...tools.tools]}, {tools: Array(1025).fill(tools.tools[0])},
    {tools: [Object.create(tools.tools[0])]}, Object.create(tools)]) {
    assert.equal(assessReaDiscovery(ready, catalog).status, 'CATALOG_UNVERIFIED');
  }
});

test('one expected tool cannot validate an otherwise malformed catalog', () => {
  const expected = tools.tools[0];
  for (const malformed of [null, undefined, 'other', {}, [], { name: 42 }, { name: '' },
    { name: '   ' }, Object.create({ name: 'other' })]) {
    assert.equal(assessReaDiscovery(ready, { tools: [expected, malformed] }).status,
      'CATALOG_UNVERIFIED');
  }
  const sparse = [expected];
  sparse.length = 2;
  assert.equal(assessReaDiscovery(ready, { tools: sparse }).status, 'CATALOG_UNVERIFIED');
  const valid = assessReaDiscovery(ready, { tools: [{ name: 'other' }, expected] });
  assert.equal(valid.status, 'CATALOG_OBSERVED');
  assert.equal(valid.executionAuthorized, false);
});
