#!/usr/bin/env node
const INTERNAL_APP_BASE_URL = String(process.env.RAILWAY_SERVICE_GLORIFIER_ARTIFICIAL_INTELLIGENCE_URL || '').replace(/\/$/, '');
const APP_BASE_URL = INTERNAL_APP_BASE_URL || 'https://glorifier-artificial-intelligence-production.up.railway.app';
const APP_HEALTH_URL = process.env.GLORIFIER_APP_HEALTH_URL || `${APP_BASE_URL}/api/health`;
const SPECIALIST_COUNCIL_URL = process.env.GLORIFIER_SPECIALIST_COUNCIL_URL || APP_HEALTH_URL.replace(/\/api\/health$/, '/api/ai/specialist-council');
const WORK_TOGETHER_GPT_URL = process.env.GLORIFIER_WORK_TOGETHER_GPT_URL || APP_HEALTH_URL.replace(/\/api\/health$/, '/api/ai/work-together-gpt');
const AGENT_TASK_URL = process.env.GLORIFIER_AGENT_TASK_URL || APP_HEALTH_URL.replace(/\/api\/health$/, '/api/agents/tasks');
const GLOBAL_SYNC_URL = process.env.GLORIFIER_GLOBAL_SYNC_URL || APP_HEALTH_URL.replace(/\/api\/health$/, '/api/sync/global');
const WATCHDOG_MS = Math.max(30_000, Number(process.env.ORCHESTRATOR_WATCHDOG_MS || 60_000));
const IMPROVEMENT_MS = Math.max(5 * 60_000, Number(process.env.ORCHESTRATOR_IMPROVEMENT_MS || 30 * 60_000));
const MAX_FAILURES = Math.max(1, Number(process.env.ORCHESTRATOR_MAX_HEALTH_FAILURES || 3));
const REVENUE_MILESTONE_VERIFIED = process.env.GLORIFIER_REVENUE_MILESTONE_VERIFIED === 'true';
const INTERNAL_SERVICE_TOKEN = process.env.GLORIFIER_INTERNAL_SERVICE_TOKEN || '';
// Fail closed when the shared secret is not configured; never emit an identity-marker fallback.
const INTERNAL_SERVICE_HEADERS = INTERNAL_SERVICE_TOKEN
  ? { 'x-glorifier-internal-token': INTERNAL_SERVICE_TOKEN }
  : {};
let running = false;
let healthFailures = 0;
let backendHealthy = false;
let stopping = false;

const AI_CEO = {
  role: 'GLORIFIER AI CEO',
  authority: { humanOwnerFinalAuthority: true, autonomousMerge: false, autonomousProductionDeploy: false, autonomousSecretAccess: false, financialAuthority: false, legalAuthority: false }
};

// Non-success responses can carry provider output (partial or unverified artifacts), so the
// raw body is never logged: only allowlisted status fields are kept, each bounded.
const DIAGNOSTIC_SHORT = 64;
const DIAGNOSTIC_MESSAGE = 300;

const diagnosticText = (value, max) => (typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined);

const pickDiagnostics = (source, fields) => {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const picked = {};
  for (const [field, max] of fields) {
    const value = diagnosticText(source[field], max);
    if (value !== undefined) picked[field] = value;
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
};

const DIAGNOSTIC_COMPLETION_FIELDS = [
  ['completionStatus', DIAGNOSTIC_SHORT],
  ['completionReason', DIAGNOSTIC_SHORT],
  ['providerFinishReason', DIAGNOSTIC_SHORT],
];

/**
 * Describe a non-success response by its HTTP status and allowlisted fields only. A body
 * that is not a JSON object yields the status alone; raw body text is never included.
 */
export function describeFailedResponse(status, body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  const diagnostics = pickDiagnostics(parsed, [
    ['error', DIAGNOSTIC_MESSAGE],
    ['executionStatus', DIAGNOSTIC_SHORT],
    ['inferenceStatus', DIAGNOSTIC_SHORT],
    ['taskStatePersistence', DIAGNOSTIC_SHORT],
    ['taskId', 128],
    ...DIAGNOSTIC_COMPLETION_FIELDS,
  ]) ?? {};
  const task = parsed && typeof parsed === 'object' ? parsed.task : undefined;
  const taskDiagnostics = pickDiagnostics(task, [['id', 128], ['status', DIAGNOSTIC_SHORT], ['error', DIAGNOSTIC_MESSAGE]]);
  const taskCompletion = pickDiagnostics(task && typeof task === 'object' ? task.result : undefined, DIAGNOSTIC_COMPLETION_FIELDS);
  const resultCompletion = pickDiagnostics(parsed && typeof parsed === 'object' ? parsed.result : undefined, DIAGNOSTIC_COMPLETION_FIELDS);
  if (taskDiagnostics || taskCompletion) diagnostics.task = { ...taskDiagnostics, ...taskCompletion };
  if (resultCompletion) diagnostics.result = resultCompletion;
  return Object.keys(diagnostics).length > 0
    ? `HTTP ${status}: ${JSON.stringify(diagnostics)}`
    : `HTTP ${status}`;
}

function log(event, details = {}) {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), event, aiCeo: AI_CEO.role, ...details }));
}

async function healthCheck() {
  try {
    const response = await fetch(APP_HEALTH_URL, { signal: AbortSignal.timeout(15_000) });
    const body = await response.text();
    let health = null;
    try { health = JSON.parse(body); } catch { /* Keep non-JSON diagnostics as text only. */ }

    // A dependency-degraded response is not evidence that this supervisor process
    // should restart. In particular, a database quota/availability failure cannot
    // be repaired by repeatedly crashing this separate process.
    if (response.status === 503 && health?.status === 'degraded') {
      backendHealthy = false;
      healthFailures = 0;
      const dependencies = health.checks
        ? Object.fromEntries(Object.entries(health.checks).map(([name, check]) => [name, check?.ok === true ? 'ok' : check?.ok === false ? 'failed' : 'unknown']))
        : undefined;
      log('APP_HEALTH_DEGRADED', {
        url: APP_HEALTH_URL,
        httpStatus: response.status,
        dependencies,
        detail: typeof health.error === 'string' ? health.error : undefined,
        action: 'keep_supervisor_running; report dependency degradation; do not restart',
      });
      return false;
    }

    if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`);
    backendHealthy = true;
    healthFailures = 0;
    log('APP_HEALTH_OK', { url: APP_HEALTH_URL });
    return true;
  } catch (error) {
    backendHealthy = false;
    healthFailures += 1;
    log('APP_HEALTH_FAILED', {
      failures: healthFailures,
      error: error instanceof Error ? error.message : String(error),
    });
    if (healthFailures >= MAX_FAILURES) {
      // This process does not control the backend service's lifecycle. Exiting
      // only restarts the supervisor and can create a crash loop without fixing
      // the underlying service. Keep supervising and emit a clear alert instead.
      log('WATCHDOG_ALERT', {
        failures: healthFailures,
        reason: 'application health check failed repeatedly',
        action: 'keep_supervisor_running; investigate backend deployment and dependencies',
      });
    }
    return false;
  }
}

// HTTP 202 acknowledges receipt, not completion. Also reject explicit application
// failures even when a route incorrectly wraps them in a successful HTTP status.
function isStandingMissionSuccess(response, body, mission) {
  if (!response.ok || response.status === 202) return false;
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || parsed.ok === false || parsed.success === false || parsed.error) return false;
    switch (mission) {
      case 'global-sync':
        return parsed.ok === true && parsed.status === 'synchronized'
          && typeof parsed.manifest?.id === 'string' && Boolean(parsed.manifest.id);
      case 'agent-runtime':
        return parsed.ok === true && parsed.task?.status === 'completed';
      case 'gpt-coworking':
        return parsed.success === true && [parsed.gptContribution, parsed.geminiPeerReview]
          .some(value => typeof value === 'string' && value.trim());
      case 'specialist-council':
        return Array.isArray(parsed.result?.findings) && parsed.result.findings.length > 0
          && parsed.result.specialistCount === parsed.result.findings.length
          && parsed.result.findings.every(finding => typeof finding?.output === 'string' && finding.output.trim());
      default:
        return false;
    }
  } catch {
    return false;
  }
}

/** The free Gemini allowance lets each job run once in four hours; the cycles in between have nothing to do. */
function nextRunOf(response, body) {
  if (response.status !== 200) return undefined;
  try {
    const parsed = JSON.parse(body);
    return parsed?.ok === true && parsed.status === 'not-due' && typeof parsed.nextRunAt === 'string' ? parsed.nextRunAt : undefined;
  } catch {
    return undefined;
  }
}

async function standingSpecialistMission() {
  if (REVENUE_MILESTONE_VERIFIED) {
    log('STANDING_REVENUE_MISSION_SKIPPED', {
      reason: 'configured milestone flag is enabled; settled revenue is not proven by this flag',
      targetUsd: 1_000_000,
    });
    return 'skipped';
  }

  try {
    const response = await fetch(SPECIALIST_COUNCIL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...INTERNAL_SERVICE_HEADERS },
      body: JSON.stringify({
        objective: 'Continuously identify, validate, prioritize, measure, and improve lawful opportunities that can generate real settled revenue for GLORIFIER. Review product, market, growth, revenue, finance, risk, legal, compliance, cybersecurity, data, engineering, operations, and frontier opportunities. Focus on evidence, conversion paths, customer value, unit economics, bottlenecks, and the next highest-leverage authorized action.',
        standingMission: true,
        temperature: 0.2
      }),
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const body = await response.text();
    if (!isStandingMissionSuccess(response, body, 'specialist-council')) throw new Error(describeFailedResponse(response.status, body));
    log('STANDING_SPECIALIST_MISSION_OK', {
      targetUsd: 1_000_000,
      successCondition: 'verified settled funds received in an authorized bank/payment account',
      response: body.slice(-4000),
    });
    return true;
  } catch (error) {
    log('STANDING_SPECIALIST_MISSION_FAILED', {
      error: error instanceof Error ? error.message : String(error),
      action: 'continue_next_cycle',
    });
    return false;
  }
}

async function standingAgentRuntimeMission() {
  try {
    const response = await fetch(AGENT_TASK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...INTERNAL_SERVICE_HEADERS },
      body: JSON.stringify({
        requester: 'ai-ceo',
        capability: 'synthesis',
        objective: 'Coordinate the current GLORIFIER intelligence cycle. Review available AI/model and infrastructure signals, identify material changes, and return a compact artifact for the next agent. Do not deploy, merge, expose secrets, or make financial/legal commitments.'
      }),
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const body = await response.text();
    const nextRunAt = nextRunOf(response, body);
    if (nextRunAt) {
      log('AI_TO_AI_RUNTIME_NOT_DUE', { nextRunAt });
      return 'skipped';
    }
    if (!isStandingMissionSuccess(response, body, 'agent-runtime')) throw new Error(describeFailedResponse(response.status, body));
    log('AI_TO_AI_RUNTIME_OK', { response: body.slice(-4000) });
    return true;
  } catch (error) {
    log('AI_TO_AI_RUNTIME_FAILED', {
      error: error instanceof Error ? error.message : String(error),
      action: 'continue_next_cycle',
    });
    return false;
  }
}

async function standingGptCoWorkingMission() {
  try {
    const response = await fetch(WORK_TOGETHER_GPT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...INTERNAL_SERVICE_HEADERS },
      body: JSON.stringify({
        taskPrompt: '24/7 standing continuous engineering and value-optimization review: audit system circuit breakers, privacy budgets, commercial data licensing floors, provider health, independent compute capacity, orchestration resilience, and measurable business outcomes. Learn from available ecosystems without becoming dependent on any single provider or platform.',
        domain: 'code_engineering',
        standingMission: true
      }),
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const body = await response.text();
    const nextRunAt = nextRunOf(response, body);
    if (nextRunAt) {
      log('STANDING_GPT_COWORKING_NOT_DUE', { nextRunAt });
      return 'skipped';
    }
    if (!isStandingMissionSuccess(response, body, 'gpt-coworking')) throw new Error(describeFailedResponse(response.status, body));
    log('STANDING_GPT_COWORKING_OK', {
      mission: '24/7 continuous provider-neutral AI collaboration; use whichever eligible intelligence providers are available.',
      response: body.slice(-2000),
    });
    return true;
  } catch (error) {
    log('STANDING_GPT_COWORKING_FAILED', {
      error: error instanceof Error ? error.message : String(error),
      action: 'continue_next_cycle',
    });
    return false;
  }
}

async function standingGlobalSyncMission() {
  try {
    const response = await fetch(GLOBAL_SYNC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...INTERNAL_SERVICE_HEADERS },
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const body = await response.text();
    if (!isStandingMissionSuccess(response, body, 'global-sync')) throw new Error(describeFailedResponse(response.status, body));
    log('GLOBAL_SYNC_AND_SYNTHESIS_OK', {
      mission: 'Synchronize authorized GLORIFIER intelligence and ecosystem signals across connected agents and providers; do not imply universal internet access.',
      response: body.slice(-2000),
    });
    return true;
  } catch (error) {
    log('GLOBAL_SYNC_AND_SYNTHESIS_FAILED', {
      error: error instanceof Error ? error.message : String(error),
      action: 'continue_next_cycle',
    });
    return false;
  }
}

// Each mission handles its own failure and reports whether it succeeded.
const STANDING_MISSIONS = [
  ['global-sync', standingGlobalSyncMission],
  ['agent-runtime', standingAgentRuntimeMission],
  ['gpt-coworking', standingGptCoWorkingMission],
  ['specialist-council', standingSpecialistMission],
];

async function autonomousCycle() {
  if (running || stopping) return;
  if (!backendHealthy) {
    log('AUTONOMOUS_CYCLE_SKIPPED', {
      reason: 'backend health is not verified; avoid repeated calls into a degraded dependency',
      nextAction: 'wait for a successful health check before resuming missions',
    });
    return;
  }
  running = true;
  log('AUTONOMOUS_CYCLE_START', {
    mode: 'headless-supervisor',
    mutationPolicy: 'observe-orchestrate-verify; repository mutation stays CI-gated'
  });

  try {
    const failedMissions = [];
    const skippedMissions = [];
    for (const [mission, run] of STANDING_MISSIONS) {
      const outcome = await run();
      if (outcome === 'skipped') skippedMissions.push(mission);
      else if (outcome !== true) failedMissions.push(mission);
    }

    let event = 'AUTONOMOUS_CYCLE_OK';
    if (failedMissions.length) event = 'AUTONOMOUS_CYCLE_DEGRADED';
    else if (skippedMissions.length) event = 'AUTONOMOUS_CYCLE_PARTIAL';
    log(event, {
      mode: 'headless-supervisor',
      evidenceScope: 'endpoint response only; not independent mission acceptance or revenue proof',
      failedMissions,
      skippedMissions,
      nextAction: 'continue_next_cycle',
      truthRule: 'No evidence means UNKNOWN or NOT VERIFIED'
    });
  } catch (error) {
    log('AUTONOMOUS_CYCLE_FAILED', {
      error: error instanceof Error ? error.message : String(error),
      action: 'continue_next_cycle'
    });
  } finally {
    running = false;
  }
}

async function main() {
  log('GLORIFIER_PERMANENT_ORCHESTRATOR_START', {
    aiCeoGovernance: AI_CEO.authority,
    appHealthUrl: APP_HEALTH_URL,
    specialistCouncilUrl: SPECIALIST_COUNCIL_URL,
    watchdogMs: WATCHDOG_MS,
    improvementMs: IMPROVEMENT_MS,
    standingRevenueMission: true,
    standing247GptCoWorking: true,
    workTogetherGptUrl: WORK_TOGETHER_GPT_URL,
    revenueTargetUsd: 1_000_000,
    milestoneVerified: REVENUE_MILESTONE_VERIFIED,
  });

  await healthCheck();
  await autonomousCycle();

  const watchdog = setInterval(() => { void healthCheck(); }, WATCHDOG_MS);
  const improvement = setInterval(() => { void autonomousCycle(); }, IMPROVEMENT_MS);

  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    clearInterval(watchdog);
    clearInterval(improvement);
    log('ORCHESTRATOR_SHUTDOWN', { signal });
    setTimeout(() => process.exit(0), 100);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Tests import the helpers above without starting the supervisor; production always starts.
if (process.env.GLORIFIER_SUPERVISOR_IMPORT_ONLY !== 'true') {
  main().catch((error) => {
    log('ORCHESTRATOR_FATAL', { error: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  });
}
