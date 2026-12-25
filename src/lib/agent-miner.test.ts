import { getPassiveBackgroundIntervalMs } from './background-cadence';
import { getAgentMinerSnapshot, runAgentMinerCycle, setAgentMinerRunning, setComputeWorkerAuthorization, startAgentMinerDaemon } from './agent-miner';
import { initializeAgentMinerState } from './agent-miner-state';
import { postgresFixture } from './db/postgres.fixture';
import { getPostgresPool } from './db/postgres';
import { strict as assert } from 'node:assert';
import { after, test, type TestContext } from 'node:test';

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

test('the miner cannot be marked RUNNING without a daemon timer', async () => {
  const result = await setAgentMinerRunning(true, 'intelligence');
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

test('revoking compute authorization disables the compute worker', async (t) => {
  postgresFixture(t); await initializeAgentMinerState();
  const granted = await setComputeWorkerAuthorization(true);
  const grantedWorker = granted.providers.find(p => p.id === 'compute-worker');
  assert.ok(grantedWorker, 'compute-worker provider must exist');
  assert.equal(grantedWorker.enabled, true, 'granting authorization enables the worker');
  assert.equal(granted.mode, 'authorized-compute');

  const revoked = await setComputeWorkerAuthorization(false);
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


// Set by the next test, whose daemon stays configured for the rest of this file.
let minerTick: () => Promise<void> = async () => {};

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
    minerTick = scheduler.mock.calls[0].arguments[0] as () => Promise<void>;
  } finally {
    if (previousEnabled === undefined) delete process.env.AGENT_MINER_DAEMON;
    else process.env.AGENT_MINER_DAEMON = previousEnabled;
    if (previousInterval === undefined) delete process.env.AGENT_MINER_INTERVAL_MS;
    else process.env.AGENT_MINER_INTERVAL_MS = previousInterval;
  }
});

/** Provider health follows the configured credentials; a miner cycle calls no provider. */
const noProviders = { OPENAI_API_KEY: undefined, GEMINI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, OPENROUTER_API_KEY: undefined };

function useEnvironment(t: TestContext, values: Record<string, string | undefined>) {
  const apply = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) apply(name, value);
  t.after(() => { for (const [name, value] of previous) apply(name, value); });
}

test('the miner timer keeps checking without providers and recovers when one is available', async (t) => {
  postgresFixture(t); await initializeAgentMinerState();
  useEnvironment(t, noProviders);
  await setAgentMinerRunning(true);
  await minerTick();
  const degraded = getAgentMinerSnapshot();
  assert.equal(degraded.status, 'DEGRADED');
  await minerTick();
  assert.equal(getAgentMinerSnapshot().cyclesCompleted, degraded.cyclesCompleted + 1, 'a degraded miner is still checked');

  process.env.ANTHROPIC_API_KEY = 'fixture-key';
  await minerTick();
  assert.equal(getAgentMinerSnapshot().status, 'RUNNING');
});

test('an observation cycle never overrides a human pause', async (t) => {
  postgresFixture(t); await initializeAgentMinerState();
  useEnvironment(t, noProviders);
  const paused = await setAgentMinerRunning(false);
  await minerTick();
  assert.equal(getAgentMinerSnapshot().cyclesCompleted, paused.cyclesCompleted, 'the timer skips a paused miner');
  await runAgentMinerCycle();
  assert.equal(getAgentMinerSnapshot().status, 'PAUSED', 'the GLORIFIER daemon also runs cycles; without providers');
  process.env.ANTHROPIC_API_KEY = 'fixture-key';
  await runAgentMinerCycle();
  assert.equal(getAgentMinerSnapshot().status, 'PAUSED', 'with a provider');
});

let processes = 0;

/** Server processes on one database: each start loads a new copy of the module. No real timer runs. */
async function minerServer(t: TestContext) {
  const database = postgresFixture(t);
  await initializeAgentMinerState();
  useEnvironment(t, { ...noProviders, ANTHROPIC_API_KEY: 'fixture-key', AGENT_MINER_DAEMON: 'true' });
  const ticks = new Map<object, () => Promise<void>>();
  const callbacks: Array<() => Promise<void>> = [];
  t.mock.method(globalThis, 'setInterval', (callback: () => Promise<void>) => { callbacks.push(callback); return {}; });
  const load = (): Promise<typeof import('./agent-miner')> => import(new URL(`./agent-miner.ts?process=${++processes}`, import.meta.url).href);
  const start = async () => {
    const miner = await load();
    await miner.restoreAgentMinerState();
    await miner.startAgentMinerDaemon();
    ticks.set(miner, callbacks.at(-1)!);
    return miner;
  };
  return { database, load, start, tick: (miner: object) => ticks.get(miner)!() };
}

test('a restored miner is not reported as active before its timer runs', async (t) => {
  const { database, load } = await minerServer(t);
  for (const status of ['RUNNING', 'DEGRADED', 'PAUSED']) {
    database.exec(`UPDATE agent_miner_state SET status='${status}'`);
    assert.equal((await (await load()).restoreAgentMinerState()).status, 'PAUSED', status);
  }
});

test('after a restart the miner runs again, unless the owner paused it', async (t) => {
  const { start, database } = await minerServer(t);
  database.exec("UPDATE agent_miner_state SET status='RUNNING'");
  const first = await start();
  assert.equal(first.getAgentMinerSnapshot().status, 'RUNNING');
  await first.setAgentMinerRunning(false);

  const second = await start();
  assert.deepEqual([second.getAgentMinerSnapshot().status, second.getAgentMinerSnapshot().cyclesCompleted], ['PAUSED', 0]);
  // The GLORIFIER daemon also runs cycles, and each of them saves the state again.
  await second.runAgentMinerCycle();

  const third = await start();
  assert.equal(third.getAgentMinerSnapshot().status, 'PAUSED');
  assert.equal((await third.setAgentMinerRunning(true)).status, 'RUNNING', 'the owner can resume it');
  assert.equal((await start()).getAgentMinerSnapshot().status, 'RUNNING');
});

test('a restore after a slow database start keeps a running miner and the latest decision of the owner', async (t) => {
  const { database, load, start } = await minerServer(t);
  const startWithoutDatabase = async () => {
    const miner = await load();
    miner.startAgentMinerDaemon();
    return miner;
  };
  database.exec("UPDATE agent_miner_state SET status='RUNNING'");
  const running = await startWithoutDatabase();
  assert.equal(running.getAgentMinerSnapshot().status, 'PAUSED', 'unknown stored state is not permission');
  assert.equal((await running.restoreAgentMinerState()).status, 'RUNNING');
  await running.setAgentMinerRunning(false);

  const paused = await startWithoutDatabase();
  assert.equal((await paused.restoreAgentMinerState()).status, 'PAUSED', 'the stored pause of the owner is applied late');

  database.rejects = () => true;
  await assert.rejects(paused.setAgentMinerRunning(true), /not persisted/);
  database.rejects = () => false;
  assert.equal((await paused.restoreAgentMinerState()).status, 'PAUSED', 'failed start remains paused');
  await paused.runAgentMinerCycle();
  assert.equal((await start()).getAgentMinerSnapshot().status, 'PAUSED', 'a cycle cannot overwrite stored pause');
  assert.equal((await paused.setAgentMinerRunning(true)).status, 'RUNNING');
  assert.equal((await start()).getAgentMinerSnapshot().status, 'RUNNING');
});

test('a delayed scheduled control read cannot overwrite a more recent owner pause', async (t) => {
  postgresFixture(t); await initializeAgentMinerState();
  useEnvironment(t, noProviders);
  await setAgentMinerRunning(true);
  const query = getPostgresPool().query as (...args: any[]) => Promise<any>;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(getPostgresPool(), 'query', async (...args: any[]) => {
    const result = await query(...args);
    if (String(args[0]).startsWith('SELECT status, mode, compute_authorized')) {
      entered(); await gate;
    }
    return result;
  });
  const scheduled = minerTick();
  await started;
  const paused = await setAgentMinerRunning(false);
  release();
  await scheduled;
  assert.equal(getAgentMinerSnapshot().status, 'PAUSED');
  await minerTick();
  assert.equal(getAgentMinerSnapshot().cyclesCompleted, paused.cyclesCompleted);
});

test('one worker observes another worker’s durable pause before its next cycle', async t => {
  const { start, tick, database } = await minerServer(t);
  database.exec("UPDATE agent_miner_state SET status='RUNNING'");
  const first = await start();
  const second = await start();
  const before = second.getAgentMinerSnapshot().cyclesCompleted;
  await first.setAgentMinerRunning(false);
  await second.setComputeWorkerAuthorization(false);
  assert.deepEqual(database.rows('SELECT status FROM agent_miner_state'), [{ status: 'PAUSED_BY_OWNER' }]);
  await tick(second);
  assert.equal(second.getAgentMinerSnapshot().status, 'PAUSED');
  assert.equal(second.getAgentMinerSnapshot().cyclesCompleted, before);
  await first.setAgentMinerRunning(true);
  await tick(second);
  assert.equal(second.getAgentMinerSnapshot().status, 'RUNNING');
  assert.equal(second.getAgentMinerSnapshot().cyclesCompleted, before + 1);
  database.rejects = sql => sql.startsWith('SELECT status, mode, compute_authorized');
  await tick(second);
  assert.equal(second.getAgentMinerSnapshot().status, 'PAUSED', 'unavailable durable state fails closed');
  assert.equal(second.getAgentMinerSnapshot().cyclesCompleted, before + 1);
});

test('legacy PAUSED survives restart; a failed durable pause requires retry before restart', async (t) => {
  const { database, start } = await minerServer(t);
  database.exec("UPDATE agent_miner_state SET status='PAUSED'");
  const miner = await start();
  assert.equal(miner.getAgentMinerSnapshot().status, 'PAUSED');
  assert.equal(miner.getAgentMinerSnapshot().cyclesCompleted, 0);
  await miner.setAgentMinerRunning(true);
  await miner.setComputeWorkerAuthorization(true);
  database.rejects = sql => sql.startsWith('UPDATE agent_miner_state');
  await assert.rejects(miner.setAgentMinerRunning(false), /not persisted/);
  const blocked = miner.getAgentMinerSnapshot();
  assert.equal(blocked.status, 'PAUSED', 'in-memory pause takes effect even if the API cannot confirm durability');
  assert.equal(blocked.mode, 'intelligence');
  assert.equal(blocked.providers.find(p => p.id === 'compute-worker')?.enabled, false);
  assert.deepEqual(database.rows('SELECT status FROM agent_miner_state'), [{ status: 'RUNNING' }]);
  // A failed write cannot promise protection across processes; retry and confirm the durable marker.
  database.rejects = () => false;
  await miner.setAgentMinerRunning(false);
  const restarted = await start();
  assert.equal(restarted.getAgentMinerSnapshot().status, 'PAUSED');
  assert.equal(restarted.getAgentMinerSnapshot().mode, 'intelligence');
  assert.equal(restarted.getAgentMinerSnapshot().providers.find(p => p.id === 'compute-worker')?.enabled, false);
});

test('concurrent owner controls serialize, and a pause waits for its durable write', async (t) => {
  const { database, start } = await minerServer(t);
  const miner = await start();
  const query = getPostgresPool().query as (...args: any[]) => Promise<any>;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const inWrite = new Promise<void>(resolve => { entered = resolve; });
  const written: string[] = [];
  t.mock.method(getPostgresPool(), 'query', async (sql: string, values: unknown[]) => {
    if (sql.startsWith('UPDATE agent_miner_state')) {
      written.push(String(values[1]));
      if (written.length === 1) { entered(); await gate; }
    }
    return query(sql, values);
  });
  const running = miner.setAgentMinerRunning(true);
  await inWrite;
  let pauseConfirmed = false;
  const pause = miner.setAgentMinerRunning(false).then(result => { pauseConfirmed = true; return result; });
  await Promise.resolve();
  assert.equal(pauseConfirmed, false);
  assert.deepEqual(written, ['RUNNING']);
  release();
  await running;
  assert.equal((await pause).status, 'PAUSED');
  assert.deepEqual(written, ['RUNNING', 'PAUSED_BY_OWNER']);
  assert.deepEqual(database.rows('SELECT status FROM agent_miner_state'), [{ status: 'PAUSED_BY_OWNER' }]);
  assert.equal((await start()).getAgentMinerSnapshot().status, 'PAUSED');
});
