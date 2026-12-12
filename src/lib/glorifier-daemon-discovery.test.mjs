import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const observed = [];
const discoveryModes = [];
const probeModes = [];
let probeBarrier;
let discoveryBarrier;
let providerFailure = false;
let integrationFailure = false;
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
