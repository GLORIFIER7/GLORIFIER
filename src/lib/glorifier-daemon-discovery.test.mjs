import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Existing cases below exercise every stage on every cycle; the cadence case sets its own interval.
process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = '0';
const observed = [];
const calls = [];
const discoveryModes = [];
const probeModes = [];
let probeBarrier;
let discoveryBarrier;
let providerFailure = false;
let integrationFailure = false;
let discoveryStageFailure = false;
const failingStages = new Set();
const stageCalls = { reconcileIntegrationControlPlane: 0, runAutonomousAuthenticationVerification: 0 };
const modules = {
  './ai/provider-discovery': 'discoverGlobalProviders getGlobalProviderDiscoverySnapshot',
  './integration-control-plane': 'reconcileIntegrationControlPlane getIntegrationControlSnapshot getIntegrationControlAvailability',
  './autonomous-auth-verification': 'runAutonomousAuthenticationVerification getAutonomousAuthenticationVerificationSnapshot',
  './ai-factory-operations': 'getAIFactoryOperationsSnapshot getAIFactoryOperationsPolicy',
  './agent-miner': 'runAgentMinerCycle',
  './internet-discovery-fabric': 'runInternetDiscoveryFabricCycle',
  './model-network': 'runModelNetworkDiscovery',
  './ai-web-network': 'synchronizeAIWebNetwork',
  './autopilot-mission-control': 'getAutopilotMissionControlStatus getAutopilotMissionStore recoverAutopilotMissionsIfAvailable',
  './autopilot-observation-intake': 'createAutopilotObservationMission',
  './autopilot-orchestrator': 'getAutopilotOrchestrationStatus processNextAutopilotMission',
};
globalThis.__discoveryRegression = (name, args) => {
  calls.push(name);
  if (failingStages.has(name) || (discoveryStageFailure && ['runAgentMinerCycle', 'runInternetDiscoveryFabricCycle', 'runModelNetworkDiscovery', 'synchronizeAIWebNetwork'].includes(name))) {
    throw new Error('offline discovery fixture failure');
  }
  if (Object.hasOwn(stageCalls, name)) stageCalls[name] += 1;
  if (name === 'reconcileIntegrationControlPlane' && integrationFailure) throw new Error('offline integration fixture failure');
  if (name === 'discoverGlobalProviders') {
    observed.push(args[0]);
    probeModes.push(args[1]?.telemetry);
    if (probeBarrier) {
      const current = probeBarrier;
      probeBarrier = undefined;
      current.entered.resolve();
      return current.release.promise;
    }
    if (providerFailure) throw new Error('offline provider fixture failure');
  }
  if (name === 'runInternetDiscoveryFabricCycle') {
    discoveryModes.push(args[1]?.captureMode);
    const barrier = discoveryBarrier;
    if (barrier) {
      discoveryBarrier = undefined;
      barrier.entered.resolve();
      return barrier.release.promise;
    }
  }
  if (name === 'getIntegrationControlSnapshot') throw new Error('background snapshot must not read the database');
  if (name === 'getIntegrationControlAvailability') return { available: false };
  return name === 'getAutopilotMissionStore' ? undefined : {};
};
const allowed = /\/src\/lib\/(?:glorifier-daemon|global-verification-fabric)\.ts$/;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (!allowed.test(context.parentURL ?? '')) return next(specifier, context);
    if (specifier === './global-verification-fabric') return next(specifier + '.ts', context);
    return Object.hasOwn(modules, specifier)
      ? { url: 'fixture:' + specifier, shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith('fixture:')) return next(url, context);
    const source = modules[url.slice(8)].split(' ').map(name =>
      `export const ${name} = (...args) => globalThis.__discoveryRegression('${name}', args);`).join('\n');
    return { format: 'module', source, shortCircuit: true };
  },
});
const { runGlorifierDaemonCycle } = await import('./glorifier-daemon.ts');
const { getGlobalVerificationFabricSnapshot, runGlobalVerificationFabricNow, startGlobalVerificationFabric, stopGlobalVerificationFabric } = await import('./global-verification-fabric.ts');
hook.deregister();

test('one daemon cycle probes once, using the nested global verification writer', async () => {
  observed.length = 0;
  const result = await runGlorifierDaemonCycle('scheduled');
  assert.deepEqual(observed, ['autonomous-global-verification']);
  const component = result.components.find(c => c.name === 'global-verification');
  assert.ok(component, 'daemon reports global verification');
  assert.equal(component.lastError, null);
});

test('one daemon cycle reconciles integrations and verifies authentication once', async () => {
  stageCalls.reconcileIntegrationControlPlane = 0;
  stageCalls.runAutonomousAuthenticationVerification = 0;
  await runGlorifierDaemonCycle('scheduled');
  assert.deepEqual(stageCalls, { reconcileIntegrationControlPlane: 1, runAutonomousAuthenticationVerification: 1 });
});

test('integration failure inside the fabric still degrades the daemon', async () => {
  integrationFailure = true;
  try {
    const result = await runGlorifierDaemonCycle('scheduled');
    assert.equal(result.state, 'DEGRADED');
    const component = result.components.find(c => c.name === 'global-verification');
    assert.match(component?.lastError ?? '', /integration-control: offline integration fixture failure/);
  } finally {
    integrationFailure = false;
  }
});

test('a degraded cycle names the failing components in its log line, without their messages', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  integrationFailure = true;
  try {
    await runGlorifierDaemonCycle('scheduled');
  } finally {
    integrationFailure = false;
  }
  const cycle = warn.mock.calls.map(call => call.arguments).find(([message]) => message === '[GLORIFIERDaemon] cycle complete');
  assert.ok(cycle, 'a degraded cycle is logged as a warning');
  assert.deepEqual(cycle[1].failedComponents, ['global-verification']);
  assert.doesNotMatch(JSON.stringify(cycle), /offline integration fixture failure/);
});

test('manual global verification still performs its own fresh pass', async () => {
  observed.length = 0;
  await runGlobalVerificationFabricNow('authorized-request');
  assert.deepEqual(observed, ['autonomous-global-verification']);
});

test('nested provider failure is reported as daemon degradation without a second probe', async () => {
  observed.length = 0;
  providerFailure = true;
  try {
    const result = await runGlorifierDaemonCycle('scheduled');
    assert.deepEqual(observed, ['autonomous-global-verification']);
    assert.equal(result.state, 'DEGRADED');
    const component = result.components.find(c => c.name === 'global-verification');
    assert.ok(component, 'daemon reports global verification');
    assert.match(component.lastError ?? '', /provider-discovery: offline provider fixture failure/);
  } finally {
    providerFailure = false;
  }
});

test('cold global status is synchronous and does not open a registry read', () => {
  assert.deepEqual(getGlobalVerificationFabricSnapshot().integrationControl, { available: false });
});

test('only automatic daemon cycles may reuse configured endpoint evidence', async () => {
  discoveryModes.length = 0;
  probeModes.length = 0;
  await runGlorifierDaemonCycle('startup');
  await runGlorifierDaemonCycle('scheduled');
  await runGlorifierDaemonCycle('authorized-request');
  assert.deepEqual(discoveryModes, ['automatic', 'automatic', 'full']);
  assert.deepEqual(probeModes, ['automatic', 'automatic', 'full']);
});

test('authorized capture is not swallowed by an in-flight automatic cycle', async () => {
  discoveryModes.length = 0;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  discoveryBarrier = { entered, release };
  const automatic = runGlorifierDaemonCycle('scheduled');
  await entered.promise;
  const manual = runGlorifierDaemonCycle('authorized-request');
  release.resolve();
  await Promise.all([automatic, manual]);
  assert.deepEqual(discoveryModes, ['automatic', 'full']);
});

test('authorized verification receives full capture even during an automatic probe', async () => {
  probeModes.length = 0;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  probeBarrier = { entered, release };
  const automatic = runGlobalVerificationFabricNow('glorifier-daemon', 'automatic');
  await entered.promise;
  const manual = runGlobalVerificationFabricNow('authorized-request');
  release.resolve();
  await Promise.all([automatic, manual]);
  assert.deepEqual(probeModes, ['automatic', 'full']);
});

test('while the fabric timer runs, daemon cycles reuse a fresh fabric pass but authorized captures do not', async () => {
  startGlobalVerificationFabric();
  try {
    // Let the fabric's own startup cycle finish.
    await runGlobalVerificationFabricNow('glorifier-daemon', 'automatic');
    observed.length = 0;
    stageCalls.reconcileIntegrationControlPlane = 0;
    stageCalls.runAutonomousAuthenticationVerification = 0;
    const result = await runGlorifierDaemonCycle('scheduled');
    assert.deepEqual(observed, []);
    assert.deepEqual(stageCalls, { reconcileIntegrationControlPlane: 0, runAutonomousAuthenticationVerification: 0 });
    assert.equal(result.components.find(c => c.name === 'global-verification')?.lastError, null);
    await runGlobalVerificationFabricNow('authorized-request');
    assert.deepEqual(observed, ['autonomous-global-verification']);
  } finally {
    stopGlobalVerificationFabric();
  }
});

test('automatic cycles re-index registries at most once per discovery interval; governed stages still run', async () => {
  const discoveryStages = ['runAgentMinerCycle', 'runInternetDiscoveryFabricCycle', 'runModelNetworkDiscovery', 'synchronizeAIWebNetwork'];
  const governedStages = ['recoverAutopilotMissionsIfAvailable', 'processNextAutopilotMission'];
  const count = names => names.map(name => calls.filter(call => call === name).length);
  const previous = process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
  try {
    process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = '0';
    await runGlorifierDaemonCycle('scheduled'); // records a discovery pass now
    delete process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS; // default: 30 minutes
    calls.length = 0;
    const skipped = await runGlorifierDaemonCycle('scheduled');
    assert.deepEqual(count(discoveryStages), [0, 0, 0, 0]);
    assert.deepEqual(count(governedStages), [1, 1]);
    assert.equal(skipped.discoveryCadenceMs, 30 * 60 * 1000);
    assert.ok(skipped.lastDiscoveryRunAt);

    calls.length = 0;
    await runGlorifierDaemonCycle('authorized-request');
    assert.deepEqual(count(discoveryStages), [1, 1, 1, 1], 'explicit requests always re-index');
    assert.deepEqual(count(governedStages), [1, 1]);

    process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = 'not-a-number';
    calls.length = 0;
    await runGlorifierDaemonCycle('scheduled');
    assert.deepEqual(count(discoveryStages), [0, 0, 0, 0], 'invalid values fall back to the default cadence');
  } finally {
    if (previous === undefined) delete process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
    else process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = previous;
  }
});

test('a re-index pass whose discovery stages all failed is retried on the next automatic cycle', async () => {
  const count = () => calls.filter(call => call === 'runModelNetworkDiscovery').length;
  const previous = process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
  try {
    process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = '0';
    const recorded = (await runGlorifierDaemonCycle('scheduled')).lastDiscoveryRunAt;
    process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = '200';
    await new Promise(resolve => setTimeout(resolve, 250));

    // The interval has passed, so this cycle attempts the re-index; every stage fails.
    discoveryStageFailure = true;
    calls.length = 0;
    const failed = await runGlorifierDaemonCycle('scheduled');
    assert.equal(count(), 1, 'the due re-index was attempted');
    assert.equal(failed.state, 'DEGRADED');
    assert.equal(failed.lastDiscoveryRunAt, recorded, 'a failed pass is not recorded');
    discoveryStageFailure = false;

    // The very next automatic cycle retries instead of waiting another interval.
    calls.length = 0;
    const retried = await runGlorifierDaemonCycle('scheduled');
    assert.equal(count(), 1, 'the next automatic cycle retries the re-index');
    assert.notEqual(retried.lastDiscoveryRunAt, recorded, 'the successful retry is recorded');
  } finally {
    discoveryStageFailure = false;
    if (previous === undefined) delete process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
    else process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = previous;
  }
});

test('automatic re-indexing resumes once the discovery interval has elapsed', async () => {
  const discoveryStages = ['runAgentMinerCycle', 'runInternetDiscoveryFabricCycle', 'runModelNetworkDiscovery', 'synchronizeAIWebNetwork'];
  const count = () => discoveryStages.map(name => calls.filter(call => call === name).length);
  const previous = process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
  try {
    process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = '0';
    await runGlorifierDaemonCycle('scheduled');
    process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = '200';
    calls.length = 0;
    await runGlorifierDaemonCycle('scheduled');
    assert.deepEqual(count(), [0, 0, 0, 0], 'skipped inside the interval');
    await new Promise(resolve => setTimeout(resolve, 250));
    calls.length = 0;
    await runGlorifierDaemonCycle('scheduled');
    assert.deepEqual(count(), [1, 1, 1, 1], 'runs again once the interval has passed');
  } finally {
    if (previous === undefined) delete process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
    else process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = previous;
  }
});

test('an agent miner success alone does not count as a re-index pass', async () => {
  const count = () => calls.filter(call => call === 'runModelNetworkDiscovery').length;
  const previous = process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
  try {
    process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = '0';
    const recorded = (await runGlorifierDaemonCycle('scheduled')).lastDiscoveryRunAt;
    process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = '200';
    await new Promise(resolve => setTimeout(resolve, 250));
    // The miner resolves, but every database-backed re-index stage fails.
    ['runInternetDiscoveryFabricCycle', 'runModelNetworkDiscovery', 'synchronizeAIWebNetwork'].forEach(name => failingStages.add(name));
    const failed = await runGlorifierDaemonCycle('scheduled');
    assert.equal(failed.lastDiscoveryRunAt, recorded, 'the pass is not recorded');
    failingStages.clear();
    calls.length = 0;
    await runGlorifierDaemonCycle('scheduled');
    assert.equal(count(), 1, 'the next automatic cycle retries');
  } finally {
    failingStages.clear();
    if (previous === undefined) delete process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
    else process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = previous;
  }
});

test('a skipped cycle keeps a failed re-index stage visible until it succeeds again', async () => {
  const previous = process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
  try {
    process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = '0';
    failingStages.add('synchronizeAIWebNetwork');
    const failed = await runGlorifierDaemonCycle('scheduled'); // other stages succeed, pass recorded
    assert.equal(failed.state, 'DEGRADED');
    failingStages.clear();

    delete process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS; // default: 30 minutes
    calls.length = 0;
    const skipped = await runGlorifierDaemonCycle('scheduled');
    assert.equal(calls.filter(call => call === 'synchronizeAIWebNetwork').length, 0, 'not retried inside the interval');
    assert.equal(skipped.state, 'DEGRADED', 'still degraded while the failed stage waits');
    assert.equal(skipped.ok, false);

    const recovered = await runGlorifierDaemonCycle('authorized-request');
    assert.equal(recovered.components.find(c => c.name === 'ai-web-network-index')?.lastError, null);
    const after = await runGlorifierDaemonCycle('scheduled');
    assert.equal(after.state, 'RUNNING', 'healthy again once the stage has succeeded');
  } finally {
    failingStages.clear();
    if (previous === undefined) delete process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
    else process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS = previous;
  }
});
