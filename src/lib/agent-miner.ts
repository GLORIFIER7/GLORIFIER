import { randomUUID } from 'node:crypto';
import { getPassiveBackgroundIntervalMs } from './background-cadence';
import { getProviderCircuitStatus } from './ai/registry';
import { loadAgentMinerState, persistAgentMinerCycle, persistAgentMinerState } from './agent-miner-state';

export type MinerMode = 'intelligence' | 'authorized-compute';
export type MinerStatus = 'RUNNING' | 'PAUSED' | 'DEGRADED' | 'STOPPED';

export interface MiningProvider {
  id: string;
  name: string;
  kind: 'ai-model' | 'compute-worker' | 'mining-pool' | 'market-data';
  enabled: boolean;
  healthy: boolean;
  capabilities: string[];
  lastSeenAt: string | null;
}

export interface MinerCycle {
  id: string;
  startedAt: string;
  completedAt: string | null;
  status: 'completed' | 'degraded';
  providersUsed: string[];
  observations: number;
  workQueued: number;
  estimatedRevenueUsd: number | null;
  verifiedRevenueUsd: number | null;
  evidence: string[];
}

const providers: MiningProvider[] = [
  { id: 'openai', name: 'OpenAI', kind: 'ai-model', enabled: true, healthy: false, capabilities: ['analysis', 'planning', 'verification'], lastSeenAt: null },
  { id: 'gemini', name: 'Google Gemini', kind: 'ai-model', enabled: true, healthy: false, capabilities: ['analysis', 'planning', 'verification'], lastSeenAt: null },
  { id: 'anthropic', name: 'Anthropic', kind: 'ai-model', enabled: true, healthy: false, capabilities: ['analysis', 'planning', 'verification'], lastSeenAt: null },
  { id: 'openrouter', name: 'OpenRouter', kind: 'ai-model', enabled: true, healthy: false, capabilities: ['routing', 'analysis', 'provider-discovery'], lastSeenAt: null },
  { id: 'local', name: 'Authorized local model', kind: 'ai-model', enabled: true, healthy: false, capabilities: ['private-analysis', 'planning'], lastSeenAt: null },
  { id: 'compute-worker', name: 'Authorized compute worker', kind: 'compute-worker', enabled: false, healthy: false, capabilities: ['proof-of-work', 'benchmarking'], lastSeenAt: null },
  { id: 'market-data', name: 'Public market data', kind: 'market-data', enabled: true, healthy: false, capabilities: ['network-metrics', 'market-observation'], lastSeenAt: null }
];

let status: MinerStatus = 'PAUSED';
let mode: MinerMode = 'intelligence';
let lastCycle: MinerCycle | null = null;
let cyclesCompleted = 0;
let computeAuthorized = false;
/** The last Start or Pause of the owner. Undefined until the owner decides or the state is restored. */
let pausedByOwner: boolean | undefined;

/** Explicit owner pause. Legacy PAUSED is also treated as a pause, never automatically resumed. */
const OWNER_PAUSE = 'PAUSED_BY_OWNER';

// Only explicit control requests persist control state. Background health
// cycles cannot overwrite a pause recorded by another process.
let pendingControlWrite = Promise.resolve();
let controlRevision = 0;
let pendingControls = 0;
let unconfirmedControl = false;

async function saveControlState(changeStatus = true) {
  const revision = ++controlRevision;
  const stored = !changeStatus || pausedByOwner === undefined ? null : pausedByOwner ? OWNER_PAUSE : status;
  const savedMode = mode, savedAuthorization = computeAuthorized;
  pendingControls++;
  const write = pendingControlWrite.then(() => persistAgentMinerState(stored, savedMode, savedAuthorization));
  pendingControlWrite = write.catch(() => undefined);
  try {
    await write;
    if (revision === controlRevision && changeStatus) unconfirmedControl = false;
  } catch {
    // This process stops immediately. A failed pause is not reported durable:
    // the owner must retry rather than assume restart will honor an unsaved marker.
    if (revision === controlRevision) {
      unconfirmedControl = true;
      pausedByOwner = true;
      status = 'PAUSED';
      computeAuthorized = false;
      mode = 'intelligence';
      const worker = providers.find(p => p.id === 'compute-worker');
      if (worker) { worker.enabled = false; worker.healthy = false; }
    }
    throw new Error('Agent Miner control state was not persisted; operation not confirmed.');
  } finally {
    pendingControls--;
  }
}

function applyAgentMinerControl(saved: Awaited<ReturnType<typeof loadAgentMinerState>>) {
  pausedByOwner = !saved || !['RUNNING', 'DEGRADED'].includes(saved.status);
  if (saved?.status === 'STOPPED') status = 'STOPPED';
  else if (pausedByOwner || !daemonTimer) status = 'PAUSED';
  else status = 'RUNNING';
  computeAuthorized = (saved?.compute_authorized === true || saved?.compute_authorized === 1) && saved?.mode === 'authorized-compute';
  mode = computeAuthorized ? 'authorized-compute' : 'intelligence';
  const worker = providers.find(p => p.id === 'compute-worker');
  if (worker) { worker.enabled = computeAuthorized && mode === 'authorized-compute'; if (!worker.enabled) worker.healthy = false; }
}

export async function restoreAgentMinerState() {
  try {
    const saved = await loadAgentMinerState();
    // Ignore a late read after a control decision in this process. A missing
    // or unknown saved state is never automatic authorization.
    if (controlRevision > 0) return getAgentMinerSnapshot();
    applyAgentMinerControl(saved);
  } catch (error) {
    // The backend readiness gate must not mistake a failed restore for success.
    applyAgentMinerControl(null);
    throw error;
  }
  return getAgentMinerSnapshot();
}

export function getAgentMinerSnapshot() {
  return {
    ok: true,
    name: 'GLORIFIER Agent Miner',
    status,
    mode,
    cadence: daemonTimer ? 'Daemon timer configured; execution is runtime-reported' : 'NOT CONFIGURED — no active daemon timer',
    cyclesCompleted,
    lastCycle,
    providers: providers.map((p) => ({ ...p })),
    safety: {
      humanAuthorizationRequiredForCompute: true,
      custody: 'none',
      automaticFundMovement: false,
      guaranteedReturns: false,
      verificationRule: 'No qualifying external evidence means revenue remains unverified.'
    }
  };
}

export async function setAgentMinerRunning(running: boolean, requestedMode?: MinerMode) {
  if (requestedMode) mode = requestedMode === 'authorized-compute' && !computeAuthorized ? 'intelligence' : requestedMode;
  pausedByOwner = !running;
  if (running && !daemonTimer) {
    status = 'PAUSED';
    pausedByOwner = true;
    return { ...getAgentMinerSnapshot(), actionError: 'The background daemon is not configured or running; Agent Miner cannot be marked RUNNING.' };
  }
  status = running ? 'RUNNING' : 'PAUSED';
  await saveControlState();
  return getAgentMinerSnapshot();
}

export async function setComputeWorkerAuthorization(enabled: boolean) {
  const worker = providers.find((p) => p.id === 'compute-worker');
  if (worker) {
    worker.enabled = enabled;
    if (!enabled) worker.healthy = false;
    computeAuthorized = enabled;
  }
  if (enabled && mode === 'intelligence') mode = 'authorized-compute';
  if (!enabled && mode === 'authorized-compute') mode = 'intelligence';
  // A compute-only decision must not overwrite a different process's owner pause.
  await saveControlState(false);
  return getAgentMinerSnapshot();
}

export async function runAgentMinerCycle(): Promise<MinerCycle> {
  const startedAt = new Date().toISOString();
  const id = randomUUID();
  // Provider Registry is authoritative for AI-provider availability. The miner never
  // claims a provider is healthy merely because a configuration entry exists.
  const registry = new Map(getProviderCircuitStatus().map((p) => [p.id, p]));
  const enabledProviders = providers.filter((p) => p.enabled && (p.kind !== 'compute-worker' || mode === 'authorized-compute'));
  const healthyProviders = enabledProviders.filter((p) => {
    if (p.kind === 'market-data') return p.healthy;
    if (p.kind !== 'ai-model') return p.healthy;
    const state = registry.get(p.id);
    return state?.configured === true && state.circuit === 'available';
  });

  const cycle: MinerCycle = {
    id,
    startedAt,
    completedAt: new Date().toISOString(),
    status: healthyProviders.length ? 'completed' : 'degraded',
    providersUsed: [],
    observations: healthyProviders.length ? 1 : 0,
    workQueued: 0,
    estimatedRevenueUsd: null,
    verifiedRevenueUsd: null,
    evidence: [
      'This cycle inspected the local provider-circuit registry; it did not invoke an AI provider or compute worker.',
      'AI models are orchestration/intelligence providers, not sources of physical mining hashrate.',
      'No work item was queued, no proof-of-work was executed, and no revenue was generated by this cycle.'
    ]
  };

  lastCycle = cycle;
  cyclesCompleted += 1;
  // A cycle reports provider health only; a human pause or stop stays in force.
  if (status === 'RUNNING' || status === 'DEGRADED') status = healthyProviders.length ? 'RUNNING' : 'DEGRADED';
  void persistAgentMinerCycle(cycle).catch(() => undefined);
  return cycle;
}

let daemonTimer: ReturnType<typeof setInterval> | null = null;

let scheduledCycle: Promise<void> | null = null;

/** Check the shared owner decision before every existing scheduled observation.
 * A concurrent already-started observation is read-only; no external execution is authorized. */
function refreshAndRunScheduledCycle(): Promise<void> {
  if (scheduledCycle) return scheduledCycle;
  if (pendingControls || unconfirmedControl) return Promise.resolve();
  const revision = controlRevision;
  const current = () => revision === controlRevision && pendingControls === 0 && !unconfirmedControl;
  const run = async () => {
    let saved;
    try { saved = await loadAgentMinerState(); }
    catch {
      if (current()) applyAgentMinerControl(null);
      return;
    }
    if (!current()) return;
    applyAgentMinerControl(saved);
    if (pausedByOwner !== false || status === 'PAUSED' || status === 'STOPPED') return;
    try { await runAgentMinerCycle(); }
    catch {
      if (current() && pausedByOwner === false && (status === 'RUNNING' || status === 'DEGRADED')) status = 'DEGRADED';
    }
  };
  scheduledCycle = run().finally(() => { scheduledCycle = null; });
  return scheduledCycle;
}

export function startAgentMinerDaemon() {
  if (process.env.AGENT_MINER_DAEMON !== 'true' || daemonTimer) return;
  if (status === 'STOPPED') return;
  const intervalMs = getPassiveBackgroundIntervalMs(process.env.AGENT_MINER_INTERVAL_MS);
  // A paused worker checks the same durable row on the existing cadence so
  // remote owner changes are observed without a second timer.
  daemonTimer = setInterval(() => refreshAndRunScheduledCycle(), intervalMs);
  if (pausedByOwner === false) return refreshAndRunScheduledCycle();
}
