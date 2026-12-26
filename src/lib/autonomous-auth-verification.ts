import { verifyBinanceReadOnlyConnection } from './binance-readonly';
import { authenticationStatus, initializeAuthenticationBackend } from './auth/backend-auth';
import { redactCredentials } from './credential-redaction.ts';

type AutonomousVerificationSnapshot = {
  running: boolean;
  cycleCount: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  authentication: ReturnType<typeof authenticationStatus> & {
    initialization: 'verified' | 'failed' | 'not-attempted';
    error: string | null;
  };
  binance: {
    authentication: 'verified' | 'failed' | 'not-tested';
    restrictedLocation: boolean;
    safeForReadOnly: boolean;
    evidenceRecorded: boolean;
    evidenceId: string | null;
    errorCode: number | null;
    error: string | null;
    checkedAt: string | null;
  };
  repairPolicy: {
    automatic: string[];
    humanRequired: string[];
  };
};

const INTERVAL_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const AUTOMATIC_REASONS = new Set(['global-fabric', 'startup', 'scheduled']);
let timer: NodeJS.Timeout | null = null;
let running = false;
let inFlight: Promise<void> | null = null;
let cycleCount = 0;
let lastRunAt: string | null = null;
let nextRunAt: string | null = null;
let authInitialization: 'verified' | 'failed' | 'not-attempted' = 'not-attempted';
let authError: string | null = null;
let lastBinance: AutonomousVerificationSnapshot['binance'] = {
  authentication: 'not-tested',
  restrictedLocation: false,
  safeForReadOnly: false,
  evidenceRecorded: false,
  evidenceId: null,
  errorCode: null,
  error: null,
  checkedAt: null
};
let lastBinanceReport = { text: '', at: 0 };

/** A server's location doesn't change between cycles, so the timer asks again once a day. */
function shouldAskBinance(reason: string): boolean {
  if (!lastBinance.restrictedLocation || !AUTOMATIC_REASONS.has(reason)) return true;
  return Date.now() - Date.parse(lastBinance.checkedAt ?? '') >= DAY_MS;
}

/** Says what changed, and repeats an unchanged answer once a day instead of every cycle. */
function reportBinance(write: (message: string) => void, text: string): void {
  if (text === lastBinanceReport.text && Date.now() - lastBinanceReport.at < DAY_MS) return;
  lastBinanceReport = { text, at: Date.now() };
  write(`[AutonomousVerification] ${text}`);
}

async function verifyBinance(): Promise<void> {
  try {
    const result = await verifyBinanceReadOnlyConnection();
    lastBinance = {
      authentication: result.authentication,
      restrictedLocation: result.restrictedLocation,
      safeForReadOnly: result.safeForReadOnly,
      evidenceRecorded: result.evidenceRecorded,
      evidenceId: result.evidenceId,
      errorCode: result.authenticationErrorCode,
      error: result.authenticationError,
      checkedAt: result.checkedAt
    };

    if (result.restrictedLocation) {
      reportBinance(console.warn, 'Binance does not serve the place this server runs in, so its key was not tested. Asking again in a day.');
    } else if (result.authentication === 'verified' && result.safeForReadOnly && result.evidenceRecorded) {
      reportBinance(console.log, 'Binance read-only authentication and evidence verified.');
    } else {
      reportBinance(console.warn, `Binance verification remains unverified: authentication ${result.authentication}, ` +
        `safeForReadOnly ${result.safeForReadOnly}, evidenceRecorded ${result.evidenceRecorded}, errorCode ${result.authenticationErrorCode}, ` +
        `error ${JSON.stringify(redactCredentials(result.authenticationError ?? 'none'))}.`);
    }
  } catch (error) {
    lastBinance = {
      authentication: 'failed',
      restrictedLocation: false,
      safeForReadOnly: false,
      evidenceRecorded: false,
      evidenceId: null,
      errorCode: null,
      error: error instanceof Error ? error.message : String(error),
      checkedAt: new Date().toISOString()
    };
    reportBinance(console.warn, `Binance verification cycle failed: ${lastBinance.error}`);
  }
}

export async function runAutonomousAuthenticationVerification(reason = 'manual') {
  if (inFlight) return inFlight;

  inFlight = (async () => {
    cycleCount += 1;
    lastRunAt = new Date().toISOString();

    try {
      await initializeAuthenticationBackend();
      authInitialization = 'verified';
      authError = null;
    } catch (error) {
      authInitialization = 'failed';
      authError = error instanceof Error ? error.message : String(error);
      console.warn('[AutonomousVerification] Firebase backend initialization failed:', authError);
    }

    if (shouldAskBinance(reason)) await verifyBinance();

    nextRunAt = new Date(Date.now() + INTERVAL_MS).toISOString();
    console.log('[AutonomousVerification] cycle complete:', { reason, cycleCount, lastRunAt, nextRunAt });
  })().finally(() => {
    inFlight = null;
  });

  return inFlight;
}

export function startAutonomousAuthenticationVerificationDaemon(options: { ownTimer?: boolean } = {}) {
  if (running) return getAutonomousAuthenticationVerificationSnapshot();
  running = true;
  if (options.ownTimer === false) {
    // The global verification fabric runs this check on every cycle. A second timer
    // here repeated the Firebase and signed Binance checks and their evidence writes.
    console.log('[AutonomousVerification] scheduled by the global verification fabric.');
    return getAutonomousAuthenticationVerificationSnapshot();
  }
  void runAutonomousAuthenticationVerification('startup');
  timer = setInterval(() => {
    void runAutonomousAuthenticationVerification('scheduled').catch((error) =>
      console.warn('[AutonomousVerification] scheduled cycle deferred:', error)
    );
  }, INTERVAL_MS);
  nextRunAt = new Date(Date.now() + INTERVAL_MS).toISOString();
  console.log('[AutonomousVerification] 24/7 authentication and verification daemon initialized.');
  return getAutonomousAuthenticationVerificationSnapshot();
}

export function stopAutonomousAuthenticationVerificationDaemon() {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  nextRunAt = null;
  return getAutonomousAuthenticationVerificationSnapshot();
}

const repairPolicy = {
      automatic: [
        'retry Firebase Admin initialization when configuration is available',
        'retry signed Binance read-only authentication',
        're-record qualifying Binance evidence after successful verification',
        'never enable withdrawals, transfers, margin, futures, options, or trading permissions'
      ],
      humanRequired: [
        'provide or rotate missing/invalid provider credentials',
        'change Binance API permissions or IP restrictions',
        'approve account ownership or OAuth authorization',
        'execute financial transactions or move funds'
      ]
    };

export function getAutonomousAuthenticationVerificationSnapshot(): AutonomousVerificationSnapshot {
  return {
    running,
    cycleCount,
    lastRunAt,
    nextRunAt,
    authentication: {
      ...authenticationStatus(),
      initialization: authInitialization,
      error: authError
    },
    binance: { ...lastBinance },
    repairPolicy: { automatic: [...repairPolicy.automatic], humanRequired: [...repairPolicy.humanRequired] },
  };
}

/** Explicit public projection: status diagnostics never contain exception text or stacks. */
type PublicAutonomousVerificationSnapshot = Omit<AutonomousVerificationSnapshot, 'authentication'> & {
  authentication: Pick<AutonomousVerificationSnapshot['authentication'], 'initialization' | 'error'>;
};

export function getPublicAutonomousAuthenticationVerificationSnapshot(): PublicAutonomousVerificationSnapshot {
  return {
    running,
    cycleCount,
    lastRunAt,
    nextRunAt,
    authentication: {
      initialization: authInitialization,
      error: authInitialization === 'failed' ? 'Authentication verification failed.' : null,
    },
    binance: {
      authentication: lastBinance.authentication,
      restrictedLocation: lastBinance.restrictedLocation,
      safeForReadOnly: lastBinance.safeForReadOnly,
      evidenceRecorded: lastBinance.evidenceRecorded,
      evidenceId: null,
      errorCode: lastBinance.errorCode,
      error: lastBinance.authentication === 'failed' ? 'Read-only verification failed.' : null,
      checkedAt: lastBinance.checkedAt,
    },
    repairPolicy: { automatic: [...repairPolicy.automatic], humanRequired: [...repairPolicy.humanRequired] },
  };
}
