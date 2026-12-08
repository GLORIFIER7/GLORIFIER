import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const fixtures = {
  './db/postgres': 'getPostgresPool',
  './connection-registry': 'listConnections',
  './agent-registry': 'listRegisteredAgents',
  './ai/registry': 'listProviders',
  './compute/registry': 'listComputeResources',
};
const failures = new Map();
let poolAccesses = 0;
const fakeKey = Symbol.for('integration-registry-diagnostic-fixtures');
globalThis[fakeKey] = async (name) => {
  if (name === 'getPostgresPool') {
    poolAccesses++;
    throw new Error('unexpected access to snapshot persistence');
  }
  if (failures.has(name)) throw failures.get(name);
  return [];
};
const fixturePrefix = 'test-registry-diagnostic:';
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/integration-control-plane.ts') && Object.hasOwn(fixtures, specifier)) {
      return { url: fixturePrefix + specifier, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith(fixturePrefix)) return next(url, context);
    const name = fixtures[url.slice(fixturePrefix.length)];
    return {
      format: 'module',
      source: `export const ${name} = () => globalThis[Symbol.for('integration-registry-diagnostic-fixtures')]('${name}');`,
      shortCircuit: true,
    };
  },
});
const { getIntegrationControlAvailability, reconcileIntegrationControlPlane } = await import('./integration-control-plane.ts');
hook.deregister();

for (const [reader, reason, expected] of [
  ['listConnections', Object.assign(new Error('postgres://secret@private.example'), {code: '28P01'}), 'connection registry: database authentication failed'],
  ['listRegisteredAgents', Object.assign(new Error('private query'), {code: 'ENOTFOUND'}), 'agent registry: database hostname could not be resolved'],
  ['listConnections', new Error('DATABASE_URL is not configured'), 'connection registry: database is not configured'],
  ['listRegisteredAgents', {code: 'token=fixture-secret', detail: 'private query'}, 'agent registry: unclassified registry read error'],
  ['listRegisteredAgents', new Proxy({}, {getOwnPropertyDescriptor() { throw new Error('fixture-secret'); }}), 'agent registry: unclassified registry read error'],
]) {
  test(expected, async () => {
    failures.set(reader, reason);
    try {
      await assert.rejects(reconcileIntegrationControlPlane(), error => {
        assert.equal(error.message, `Integration registry observation unavailable (${expected})`);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(error.stack, /fixture-secret|private\.example|private query/);
        return true;
      });
      assert.deepEqual(getIntegrationControlAvailability(), {available: false});
      assert.equal(poolAccesses, 0, 'an incomplete read never touches snapshot persistence');
    } finally {
      failures.delete(reader);
    }
  });
}
