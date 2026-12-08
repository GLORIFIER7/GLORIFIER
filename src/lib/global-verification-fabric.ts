import { discoverGlobalProviders, getGlobalProviderDiscoverySnapshot } from './ai/provider-discovery';
import { reconcileIntegrationControlPlane, getIntegrationControlAvailability } from './integration-control-plane';
import { getAutonomousAuthenticationVerificationSnapshot, runAutonomousAuthenticationVerification } from './autonomous-auth-verification';
import { getAIFactoryOperationsSnapshot, getAIFactoryOperationsPolicy } from './ai-factory-operations';

const INTERVAL_MS = 10 * 60 * 1000;
let timer: NodeJS.Timeout | null = null;
let running = false;
let inFlight: Promise<void> | null = null;
let inFlightIsAutomatic = false;
let cycleCount = 0;
let lastRunAt: string | null = null;
let nextRunAt: string | null = null;
let lastErrors: string[] = [];

async function runCycle(reason: string, captureMode?: 'automatic' | 'full') {
  const automatic = captureMode ? captureMode === 'automatic' : (reason === 'startup' || reason === 'scheduled');
  if (inFlight) {
    if (!automatic && inFlightIsAutomatic) {
      // A full, authorized capture cannot inherit reduced automatic telemetry.
      return inFlight.then(() => runCycle(reason, captureMode), () => runCycle(reason, captureMode));
    }
    return inFlight;
  }
  inFlightIsAutomatic = automatic;
  inFlight = (async () => {
    cycleCount += 1;
    lastRunAt = new Date().toISOString();
    const errors: string[] = [];

    try {
      await reconcileIntegrationControlPlane('autonomous-global-verification');
    } catch (error) {
      errors.push(`integration-control: ${error instanceof Error ? error.message : String(error)}`);
    }

    try {
      await discoverGlobalProviders('autonomous-global-verification', {
        telemetry: automatic ? 'automatic' : 'full',
      });
    } catch (error) {
      errors.push(`provider-discovery: ${error instanceof Error ? error.message : String(error)}`);
    }

    try {
      await runAutonomousAuthenticationVerification('global-fabric');
    } catch (error) {
      errors.push(`authentication-verification: ${error instanceof Error ? error.message : String(error)}`);
    }

    lastErrors = errors;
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
  void runCycle('startup').catch(error => console.warn('[GlobalVerificationFabric] startup cycle deferred:', error));
  timer = setInterval(() => {
    void runCycle('scheduled').catch(error => console.warn('[GlobalVerificationFabric] scheduled cycle deferred:', error));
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

export async function runGlobalVerificationFabricNow(reason = 'authorized-request', captureMode?: 'automatic' | 'full') {
  await runCycle(reason, captureMode);
  return getGlobalVerificationFabricSnapshot();
}
