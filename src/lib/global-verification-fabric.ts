import { discoverGlobalProviders, getGlobalProviderDiscoverySnapshot } from './ai/provider-discovery';
import { reconcileIntegrationControlPlane, getIntegrationControlAvailability } from './integration-control-plane';
import { getAutonomousAuthenticationVerificationSnapshot, runAutonomousAuthenticationVerification } from './autonomous-auth-verification';
import { getAIFactoryOperationsSnapshot, getAIFactoryOperationsPolicy } from './ai-factory-operations';
import { redactCredentials } from './credential-redaction.ts';

const INTERVAL_MS = 10 * 60 * 1000;
let timer: NodeJS.Timeout | null = null;
let running = false;
let inFlight: Promise<void> | null = null;
let inFlightIsAutomatic = false;
let cycleCount = 0;
let lastRunAt: string | null = null;
let nextRunAt: string | null = null;
let lastErrors: string[] = [];
let lastCompletedAtMs = 0;

type CaptureMode = 'automatic' | 'full';

// Redact each stage on its own: in a joined text, a quoted header would take the later stages with it.
const stageError = (stage: string, error: unknown) =>
  `${stage}: ${redactCredentials(error instanceof Error ? error.message : String(error))}`;

async function runCycle(reason: string, captureMode: CaptureMode, reuseFreshAutomatic = false): Promise<void> {
  const automatic = captureMode === 'automatic';
  if (inFlight) {
    if (!automatic && inFlightIsAutomatic) {
      // A full, authorized capture cannot inherit reduced automatic telemetry.
      return inFlight.then(() => runCycle(reason, captureMode, reuseFreshAutomatic), () => runCycle(reason, captureMode, reuseFreshAutomatic));
    }
    return inFlight;
  }
  // While this fabric's own timer is running, an automatic request from another
  // scheduler (the GLORIFIER daemon) reuses a cycle that finished within one interval
  // instead of repeating the provider probes, integration reconciliation and
  // authentication checks. Full (authorized) captures always run.
  if (automatic && reuseFreshAutomatic && running && lastCompletedAtMs > 0 &&
      Date.now() - lastCompletedAtMs < INTERVAL_MS) return;
  inFlightIsAutomatic = automatic;
  inFlight = (async () => {
    cycleCount += 1;
    lastRunAt = new Date().toISOString();
    const errors: string[] = [];

    try {
      await reconcileIntegrationControlPlane('autonomous-global-verification');
    } catch (error) {
      errors.push(stageError('integration-control', error));
    }

    try {
      await discoverGlobalProviders('autonomous-global-verification', {
        telemetry: captureMode,
      });
    } catch (error) {
      errors.push(stageError('provider-discovery', error));
    }

    try {
      await runAutonomousAuthenticationVerification(automatic ? 'global-fabric' : 'authorized-request');
    } catch (error) {
      errors.push(stageError('authentication-verification', error));
    }

    lastErrors = errors;
    lastCompletedAtMs = Date.now();
    nextRunAt = new Date(Date.now() + INTERVAL_MS).toISOString();
    console.log('[GlobalVerificationFabric] cycle complete', {
      reason, cycleCount, errors: errors.length, lastRunAt, nextRunAt
    });
  })().finally(() => { inFlight = null; });
  return inFlight;
}

export function startGlobalVerificationFabric() {
  if (running) return getGlobalVerificationFabricSnapshot();
  running = true;
  void runCycle('startup', 'automatic').catch(error => console.warn('[GlobalVerificationFabric] startup cycle deferred:', error));
  timer = setInterval(() => {
    void runCycle('scheduled', 'automatic').catch(error => console.warn('[GlobalVerificationFabric] scheduled cycle deferred:', error));
  }, INTERVAL_MS);
  nextRunAt = new Date(Date.now() + INTERVAL_MS).toISOString();
  console.log('[GlobalVerificationFabric] 24/7 authorized-system verification fabric initialized.');
  return getGlobalVerificationFabricSnapshot();
}

export function getGlobalVerificationFabricSnapshot() {
  return {
    running,
    cycleCount,
    lastRunAt,
    nextRunAt,
    scope: 'authorized integrations, providers, infrastructure, and connected assets only',
    authenticationVerification: getAutonomousAuthenticationVerificationSnapshot(),
    providerDiscovery: getGlobalProviderDiscoverySnapshot(),
    integrationControl: getIntegrationControlAvailability(),
    aiFactoryOperations: getAIFactoryOperationsSnapshot(),
    lastErrors,
    policy: {
      automatic: [
        'retry transient provider and integration reconciliation',
        're-run authenticated read-only verification',
        'refresh provider capability discovery',
        'preserve evidence and truthful degraded states'
      ],
      prohibited: [
        'scan or modify unrelated third-party systems',
        'bypass authentication, MFA, OAuth consent, IP restrictions, or access controls',
        'create or rotate credentials without authorization',
        'trade, withdraw, transfer, or move funds',
        'declare verification without external evidence'
      ],
      aiFactoryOperations: getAIFactoryOperationsPolicy(),
      humanRequired: [
        'new OAuth consent or account linking',
        'invalid or missing credentials',
        'permission changes and API-key rotation',
        'financial actions',
        'production code changes that require review or deployment approval'
      ]
    }
  };
}

export function stopGlobalVerificationFabric() {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  nextRunAt = null;
  // A restarted fabric must not let a daemon reuse a pass from before the stop.
  lastCompletedAtMs = 0;
  return getGlobalVerificationFabricSnapshot();
}

export async function runGlobalVerificationFabricNow(reason = 'authorized-request', captureMode: CaptureMode = 'full') {
  await runCycle(reason, captureMode, captureMode === 'automatic');
  return getGlobalVerificationFabricSnapshot();
}
