import { createHash } from 'node:crypto';
import { runGlobalVerificationFabricNow } from './global-verification-fabric';
import { runAgentMinerCycle } from './agent-miner';
import { recoverInterruptedA2ATasks } from './a2a-runtime';
import { recoverInterruptedAgentTasks } from './agent-runtime';
import { runInternetDiscoveryFabricCycle } from './internet-discovery-fabric';
import { runModelNetworkDiscovery } from './model-network';
import { synchronizeAIWebNetwork } from './ai-web-network';
import { runAutonomousGrowthCycle } from './autonomous-growth';
import { importGumroadSales } from './revenue/gumroad';
import { getAutopilotMissionControlStatus, getAutopilotMissionStore, recoverAutopilotMissionsIfAvailable } from './autopilot-mission-control';
import { createAutopilotObservationMission } from './autopilot-observation-intake';
import { getAutopilotOrchestrationStatus, processNextAutopilotMission } from './autopilot-orchestrator';
import { redactCredentials } from './credential-redaction.ts';

type DaemonState = 'STOPPED' | 'RUNNING' | 'DEGRADED';
type ComponentStatus = { name: string; lastRunAt: string | null; lastSuccessAt: string | null; failures: number; lastError: string | null };
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
// Registry and network re-indexing reads and rewrites slowly changing rows. On
// the Neon free plan every byte a query returns counts toward the monthly 5 GB
// public network transfer allowance, so automatic cycles re-index at most once
// per discovery interval. Explicitly requested cycles always run every stage.
const DEFAULT_DISCOVERY_INTERVAL_MS = 30 * 60 * 1000;
const DISCOVERY_STAGES = new Set([
  'agent-miner-observation',
  'internet-discovery-world-graph',
  'model-network-discovery',
  'ai-web-network-index',
  'gumroad-sales-import',
]);
// The agent miner can resolve while its writes fail in the background, so only
// these stages show that the re-index actually reached the database.
const DATABASE_BACKED_DISCOVERY_STAGES = new Set([
  'internet-discovery-world-graph',
  'model-network-discovery',
  'ai-web-network-index',
]);
let timer: ReturnType<typeof setInterval> | null = null;
let inFlight: Promise<void> | null = null;
let inFlightCaptureMode: 'automatic' | 'full' | null = null;
let state: DaemonState = 'STOPPED';
// Set by an explicit stop until the next start, so a cycle that ends later does not report the
// daemon as running again while no timer is left.
let stopRequested = false;
let cycleCount = 0;
let lastRunAt: string | null = null;
let lastSuccessAt: string | null = null;
let nextRunAt: string | null = null;
let lastErrors: string[] = [];
let lastDiscoveryRunAtMs: number | null = null;
const components = new Map<string, ComponentStatus>();

function component(name: string): ComponentStatus {
  const existing = components.get(name);
  if (existing) return existing;
  const created: ComponentStatus = { name, lastRunAt: null, lastSuccessAt: null, failures: 0, lastError: null };
  components.set(name, created);
  return created;
}

// Redact before anything shortens the text: a cut can remove the part that identifies a credential.
function errorMessage(error: unknown): string {
  return redactCredentials(error instanceof Error ? error.message : String(error));
}

async function runComponent(name: string, operation: () => Promise<unknown>) {
  const status = component(name);
  status.lastRunAt = new Date().toISOString();
  try { await operation(); status.lastSuccessAt = new Date().toISOString(); status.lastError = null; }
  catch (error) { status.failures += 1; status.lastError = errorMessage(error); throw error; }
}

function getIntervalMs() { return Math.max(60_000, Number(process.env.GLORIFIER_DAEMON_INTERVAL_MS) || DEFAULT_INTERVAL_MS); }

// 0 re-indexes on every cycle (the behavior before this cadence existed).
function getDiscoveryIntervalMs() {
  const raw = process.env.GLORIFIER_DAEMON_DISCOVERY_INTERVAL_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_DISCOVERY_INTERVAL_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_DISCOVERY_INTERVAL_MS;
}

function discoveryDue(captureMode: 'automatic' | 'full', nowMs: number) {
  if (captureMode === 'full' || lastDiscoveryRunAtMs === null) return true;
  return nowMs - lastDiscoveryRunAtMs >= getDiscoveryIntervalMs();
}

export async function runGlorifierDaemonCycle(reason = 'scheduled') {
  const captureMode = reason === 'startup' || reason === 'scheduled' ? 'automatic' : 'full';
  while (inFlight) {
    const pendingCaptureMode = inFlightCaptureMode;
    await inFlight;
    // An authorized capture must not be satisfied by a deduplicated automatic pass.
    if (captureMode === 'automatic' || pendingCaptureMode === 'full') return getGlorifierDaemonSnapshot();
  }
  inFlightCaptureMode = captureMode;
  inFlight = (async () => {
    cycleCount += 1; lastRunAt = new Date().toISOString();
    const errors: string[] = [];
    const nowMs = Date.now();
    const runDiscovery = discoveryDue(captureMode, nowMs);
    // Count the pass only once a database-backed discovery stage succeeds, so a
    // cycle whose re-index failed outright (for example, the database was
    // unreachable) retries on the next cycle instead of waiting a full interval.
    // One stage failing persistently does not bring back every-cycle re-indexing.
    let discoverySucceeded = false;
    const stages: Array<[string, () => Promise<unknown>]> = [
      ['global-verification', async () => {
        // The fabric runs integration reconciliation, provider discovery and
        // authentication verification together. Running any of them again here
        // repeats the same external checks and appends duplicate telemetry.
        const verification = await runGlobalVerificationFabricNow('glorifier-daemon', captureMode);
        if (verification.lastErrors.length) throw new Error(verification.lastErrors.join('; '));
        return verification;
      }],
      ['agent-miner-observation', () => runAgentMinerCycle()],
      ['internet-discovery-world-graph', () => runInternetDiscoveryFabricCycle('glorifier-daemon', { captureMode })],
      ['model-network-discovery', () => runModelNetworkDiscovery('glorifier-daemon')],
      ['ai-web-network-index', () => synchronizeAIWebNetwork('glorifier-daemon')],
      ['gumroad-sales-import', () => importGumroadSales()],
      ['reinvestment-plan', async () => {
        if (process.env.GLORIFIER_AUTO_REINVEST_ENABLED !== 'true') return { status: 'not-enabled' };
        // Newly scheduled work never reserves a payout or dispatches its AI council.
        return runAutonomousGrowthCycle();
      }],
      ['agent-task-recovery', () => recoverInterruptedAgentTasks()],
      ['a2a-task-recovery', () => recoverInterruptedA2ATasks()],
      ['autopilot-mission-recovery', async () => ({
        persistence: getAutopilotMissionControlStatus(),
        recovered: await recoverAutopilotMissionsIfAvailable(),
      })],
      ['autopilot-governed-orchestration', async () => ({
        orchestration: getAutopilotOrchestrationStatus(),
        result: await processNextAutopilotMission(),
      })]
    ];
    for (const [name, operation] of stages) {
      if (!runDiscovery && DISCOVERY_STAGES.has(name)) continue;
      try {
        await runComponent(name, operation);
        if (DATABASE_BACKED_DISCOVERY_STAGES.has(name)) discoverySucceeded = true;
      } catch (error) {
        const message = errorMessage(error);
        errors.push(name + ': ' + message);
        const store = getAutopilotMissionStore();
        if (store) {
          try {
            const observedAt = new Date().toISOString();
            const errorDigest = createHash('sha256').update(message).digest('hex');
            const severity = /authentication|security|verification|integration-control/i.test(name) ? 'high' : 'medium';
            await createAutopilotObservationMission(store, {
              source: 'daemon-component',
              // One open mission per failure, however many cycles repeat it.
              sourceEventId: `${name}:${errorDigest}`,
              recurring: true,
              severity,
              summary: `${name} failed during daemon cycle ${cycleCount}: ${message}`.slice(0, 2_000),
              observedAt,
              evidenceRefs: [`urn:glorifier:daemon:cycle:${cycleCount}:component:${name}`],
            });
          } catch (intakeError) {
            errors.push('autopilot-observation-intake: ' + errorMessage(intakeError));
          }
        }
      }
    }
    if (runDiscovery && discoverySucceeded) lastDiscoveryRunAtMs = nowMs;
    if (!runDiscovery) {
      // A skipped stage keeps the failure from its last run, so the daemon does
      // not report recovery until that stage has actually succeeded again.
      for (const name of DISCOVERY_STAGES) {
        const lastError = components.get(name)?.lastError;
        if (lastError) errors.push(`${name}: ${lastError} (awaiting next re-index)`);
      }
    }
    lastErrors = errors;
    if (!errors.length) lastSuccessAt = new Date().toISOString();
    if (!stopRequested) {
      state = errors.length ? 'DEGRADED' : 'RUNNING';
      nextRunAt = new Date(Date.now() + getIntervalMs()).toISOString();
    }
    // Name the failing components, not their messages, which can carry provider details.
    const failedComponents = [...new Set(errors.map(entry => entry.split(': ', 1)[0]))];
    const logCycle = errors.length ? console.warn : console.log;
    logCycle('[GLORIFIERDaemon] cycle complete', { reason, cycleCount, discovery: runDiscovery, errors: errors.length, failedComponents, nextRunAt });
  })().finally(() => { inFlight = null; inFlightCaptureMode = null; });
  await inFlight;
  return getGlorifierDaemonSnapshot();
}

export function startGlorifierDaemon() {
  if (timer) return getGlorifierDaemonSnapshot();
  if (String(process.env.GLORIFIER_DAEMON_ENABLED || 'true').toLowerCase() === 'false') return getGlorifierDaemonSnapshot();
  stopRequested = false;
  state = 'RUNNING';
  void runGlorifierDaemonCycle('startup').catch(error => { state = 'DEGRADED'; console.warn('[GLORIFIERDaemon] startup cycle deferred:', error); });
  timer = setInterval(() => { if (state !== 'STOPPED' && !inFlight) void runGlorifierDaemonCycle('scheduled').catch(error => { state = 'DEGRADED'; console.warn('[GLORIFIERDaemon] scheduled cycle deferred:', error); }); }, getIntervalMs());
  timer.unref?.();
  nextRunAt = new Date(Date.now() + getIntervalMs()).toISOString();
  console.log('[GLORIFIERDaemon] system daemon initialized.');
  return getGlorifierDaemonSnapshot();
}

export function stopGlorifierDaemon() {
  if (timer) clearInterval(timer); timer = null; stopRequested = true; state = 'STOPPED'; nextRunAt = null;
  return getGlorifierDaemonSnapshot();
}

export function getGlorifierDaemonSnapshot() {
  const missionControl = getAutopilotMissionControlStatus();
  const orchestration = getAutopilotOrchestrationStatus();
  return {
    ok: state === 'RUNNING',
    name: 'GLORIFIER System Daemon',
    state,
    mode: 'continuous-governed-enterprise-lifecycle',
    cadenceMs: getIntervalMs(),
    discoveryCadenceMs: getDiscoveryIntervalMs(),
    lastDiscoveryRunAt: lastDiscoveryRunAtMs === null ? null : new Date(lastDiscoveryRunAtMs).toISOString(),
    cycleCount,
    lastRunAt,
    lastSuccessAt,
    nextRunAt,
    inFlight: Boolean(inFlight),
    autonomyReadiness: {
      daemonActive: state === 'RUNNING',
      missionPersistenceAvailable: missionControl.available,
      missionPersistenceDurable: missionControl.durable,
      governedExecutionReady: orchestration.enabled,
      inferenceMode: orchestration.inferenceMode,
      reason: orchestration.reason,
      observationIntakeEnabled: Boolean(getAutopilotMissionStore()),
      autoMerge: false,
      autoDeploy: false,
    },
    components: [...components.values()].map(item => ({ ...item })),
    safety: { humanAuthorityRemainsHighest: true, automaticIrreversibleProductionChanges: false, automaticFinancialTransfers: false, automaticCredentialRotation: false, externalSystemScope: 'authorized integrations only', truthRule: 'No qualifying external evidence means UNKNOWN or NOT VERIFIED.', degradedMode: 'Fail independently by component, preserve service and surface evidence gaps.' },
    architecture: ['Governance Kernel / GEAS', 'AI CEO', 'Permanent Orchestrator', 'Provider Registry', 'AI Agent / A2A Network', 'Execution Fabric', 'Verification and Evidence Spine', 'Revenue Control Plane', 'Audit and Economic Truth']
  };
}

if (process.argv[1]?.endsWith('glorifier-daemon.ts')) startGlorifierDaemon();
