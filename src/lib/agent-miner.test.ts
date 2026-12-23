import { getPassiveBackgroundIntervalMs } from './background-cadence';
import { getAgentMinerSnapshot, runAgentMinerCycle, setAgentMinerRunning, setComputeWorkerAuthorization, startAgentMinerDaemon } from './agent-miner';
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';

// Unit test only: these calls persist miner state through DATABASE_URL, so clear it to
// keep the test from writing compute authorization to a real database. Persistence reads
// the variable synchronously when each call starts, so restoring it afterwards is safe.
const previousDatabaseUrl = process.env.DATABASE_URL;
delete process.env.DATABASE_URL;
after(() => {
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
});

// No AGENT_MINER_DAEMON timer is started in this process, so the miner must report that
// truthfully instead of claiming continuous 24x7 operation.

test('without a daemon timer the cadence is reported as not configured', () => {
  const snapshot = getAgentMinerSnapshot();
  assert.match(snapshot.cadence, /^NOT CONFIGURED/);
  assert.doesNotMatch(snapshot.cadence, /24x7/i, 'no continuous-operation claim without a timer');
});

test('the miner cannot be marked RUNNING without a daemon timer', () => {
  const result = setAgentMinerRunning(true, 'intelligence');
  assert.equal(result.status, 'PAUSED');
  const actionError = 'actionError' in result ? result.actionError : undefined;
  assert.match(String(actionError), /daemon is not configured or running/);
  assert.equal(getAgentMinerSnapshot().status, 'PAUSED');
});

test('safety guarantees stay fixed', () => {
  const { safety } = getAgentMinerSnapshot();
  assert.equal(safety.automaticFundMovement, false);
  assert.equal(safety.humanAuthorizationRequiredForCompute, true);
  assert.equal(safety.custody, 'none');
  assert.equal(safety.guaranteedReturns, false);
});

test('a cycle completes without claiming work, proof-of-work or revenue', async () => {
  const before = getAgentMinerSnapshot().cyclesCompleted;
  const cycle = await runAgentMinerCycle();
  assert.ok(cycle.id && cycle.completedAt, 'cycle completed');
  assert.equal(cycle.workQueued, 0);
  assert.equal(cycle.estimatedRevenueUsd, null);
  assert.equal(cycle.verifiedRevenueUsd, null);
  assert.deepEqual(cycle.providersUsed, [], 'no provider or compute worker is invoked');
  assert.ok(cycle.evidence.some(line => /no proof-of-work was executed/.test(line)), 'evidence states no proof-of-work ran');
  const workOrRevenueLines = cycle.evidence.filter(line => /proof-of-work|revenue/i.test(line));
  assert.ok(workOrRevenueLines.every(line => /\bno\b/i.test(line)), 'evidence never claims work or revenue');
  assert.equal(getAgentMinerSnapshot().cyclesCompleted, before + 1);
});

test('revoking compute authorization disables the compute worker', () => {
  const granted = setComputeWorkerAuthorization(true);
  const grantedWorker = granted.providers.find(p => p.id === 'compute-worker');
  assert.ok(grantedWorker, 'compute-worker provider must exist');
  assert.equal(grantedWorker.enabled, true, 'granting authorization enables the worker');
  assert.equal(granted.mode, 'authorized-compute');

  const revoked = setComputeWorkerAuthorization(false);
  const worker = revoked.providers.find(p => p.id === 'compute-worker');
  assert.ok(worker, 'compute-worker provider must exist');
  assert.equal(worker.enabled, false, 'revoking authorization disables the worker');
  assert.equal(revoked.mode, 'intelligence');
});


test('passive miner timer resolver does not turn invalid or overflowing durations into tight polling', () => {
  assert.equal(getPassiveBackgroundIntervalMs(undefined), 1_800_000);
  assert.equal(getPassiveBackgroundIntervalMs('300000'), 300000);
  assert.equal(getPassiveBackgroundIntervalMs('1'), 60000);
  for (const raw of ['NaN', 'Infinity', '2147483648', '0', '-1', '']) {
    assert.equal(getPassiveBackgroundIntervalMs(raw), 1_800_000, raw);
  }
});


test('the optional miner schedules the passive default without enabling a real timer', (t) => {
  const previousEnabled = process.env.AGENT_MINER_DAEMON;
  const previousInterval = process.env.AGENT_MINER_INTERVAL_MS;
  try {
    process.env.AGENT_MINER_DAEMON = 'true';
    delete process.env.AGENT_MINER_INTERVAL_MS;
    const scheduler = t.mock.method(globalThis, 'setInterval', () => ({}));
    startAgentMinerDaemon();
    assert.equal(scheduler.mock.callCount(), 1);
    assert.equal(scheduler.mock.calls[0].arguments[1], 1_800_000);
  } finally {
    if (previousEnabled === undefined) delete process.env.AGENT_MINER_DAEMON;
    else process.env.AGENT_MINER_DAEMON = previousEnabled;
    if (previousInterval === undefined) delete process.env.AGENT_MINER_INTERVAL_MS;
    else process.env.AGENT_MINER_INTERVAL_MS = previousInterval;
  }
});
