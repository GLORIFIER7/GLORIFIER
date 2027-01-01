import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const events = [];
const registrations = [];
let rejectInsert = false;
globalThis.__providerTelemetryFixture = {
  registerConnection: (entry) => registrations.push(entry),
  recordConnectionEvent: async (...entry) => {
    await Promise.resolve();
    if (rejectInsert && entry[0] === 'provider-meta') {
      rejectInsert = false;
      throw new Error('local insert failure');
    }
    events.push(entry);
  },
  registerConnectionWithEventAtomically: async () => true,
  withdrawConnectionAuthorizationOutsideGeneration: async () => 'unchanged',
};
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/provider-discovery.ts')) {
      if (specifier === '../linear-string.js') return next('../linear-string.ts', context);
      if (specifier === '../connection-registry.ts') return { url: 'fixture:provider-telemetry', shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url !== 'fixture:provider-telemetry') return next(url, context);
    return { format: 'module', source: 'export const { registerConnection, recordConnectionEvent, registerConnectionWithEventAtomically, withdrawConnectionAuthorizationOutsideGeneration } = globalThis.__providerTelemetryFixture;', shortCircuit: true };
  },
});
const { discoverGlobalProviders } = await import('./provider-discovery.ts');
hook.deregister();

test('automatic discovery bounds unchanged events but preserves health, recovery, manual evidence and retry', async (t) => {
  let status = 200;
  let diagnostic = 'request-1';
  let models = ['example-model'];
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    ...(status >= 400 ? { error: { message: diagnostic } } : { data: models.map((id) => ({ id })) }),
  }), { status: status }));
  const previousKey = process.env.META_API_KEY;
  const previousURL = process.env.META_BASE_URL;
  process.env.META_API_KEY = 'mock-meta';
  process.env.META_BASE_URL = 'https://meta.example.test/v1';
  t.after(() => {
    if (previousKey === undefined) delete process.env.META_API_KEY;
    else process.env.META_API_KEY = previousKey;
    if (previousURL === undefined) delete process.env.META_BASE_URL;
    else process.env.META_BASE_URL = previousURL;
  });
  let tick = 0;
  t.mock.method(performance, 'now', () => tick);
  const automatic = () => discoverGlobalProviders('scheduled-provider-discovery', { telemetry: 'automatic' });
  const metaEvents = () => events.filter(([id]) => id === 'provider-meta');
  const first = await automatic();
  const initialRegistrations = registrations.length;
  await Promise.all([automatic(), automatic()]);
  const probed = first.filter(entry => entry.id !== 'mimo');
  assert.equal(probed.length, first.length - 1);
  assert.equal(registrations.some(entry => entry.id === 'provider-mimo'), false);
  assert.equal(events.some(([id]) => id === 'provider-mimo'), false);
  assert.deepEqual(events.map(([id]) => id).sort(), probed.map(entry => 'provider-' + entry.id).sort());
  assert.equal(registrations.length, initialRegistrations * 3, 'registry freshness still updates');
  status = 503;
  await automatic();
  status = 200;
  rejectInsert = true;
  await assert.rejects(automatic(), /local insert failure/);
  await automatic();
  assert.deepEqual(metaEvents().map((entry) => entry[3].availability), ['available', 'unreachable', 'available']);
  await discoverGlobalProviders('authorized-manual-refresh');
  assert.equal(metaEvents().at(-1)[2], 'authorized-manual-refresh');
  tick = 60 * 60 * 1000;
  await automatic();
  assert.equal(metaEvents().at(-1)[2], 'scheduled-provider-discovery');
  assert.equal(metaEvents().length, 5);

  await t.test('automatic recovery follows a manually captured outage', async () => {
    status = 503;
    await discoverGlobalProviders('authorized-manual-refresh');
    status = 200;
    await automatic();
    assert.deepEqual(metaEvents().slice(-2).map((entry) => entry[3].availability), ['unreachable', 'available']);
  });

  await t.test('request-specific diagnostics stay out of automatic event identity', async () => {
    status = 404;
    await automatic();
    const before = metaEvents().length;
    const earlierReason = registrations.findLast((entry) => entry.id === 'provider-meta').metadata.reason;
    diagnostic = 'request-2';
    await automatic();
    assert.notEqual(registrations.findLast((entry) => entry.id === 'provider-meta').metadata.reason, earlierReason);
    assert.equal(metaEvents().length, before);
  });

  await t.test('automatic events compare exact model membership, not order or duplicates', async () => {
    status = 200;
    models = ['model-b', 'model-é'];
    await automatic();
    const before = metaEvents().length;
    models = ['model-é', 'model-b', 'model-é'];
    await automatic();
    assert.equal(metaEvents().length, before);

    // Canonically equivalent Unicode spellings are still distinct model IDs.
    models = ['model-b', 'model-e\u0301'];
    await automatic();
    assert.equal(metaEvents().length, before + 1);
    assert.deepEqual(metaEvents().at(-1)[3].models, models);

    models = ['model-b'];
    await automatic();
    assert.equal(metaEvents().length, before + 2);
    assert.deepEqual(metaEvents().at(-1)[3].models, models);
  });
});
