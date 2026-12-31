'use strict';

const DEFAULT_VERIFIER_ORIGIN = 'https://glorifier.pages.dev';
// Explicit direct probes remain available to authorized operators behind
// Cloudflare Access. Their results do not verify the public Pages route.
const DIRECT_WORKER_ORIGIN = 'https://glorifier.glorifier.workers.dev';
const PROBE_PATHS = [
  '/api/health',
  '/api/runtime-verification?probeAi=false',
  '/api/reports/summary',
  '/api/identity',
  '/api/neural/health',
  '/api/neural/ready',
];

const hasApprovedProtocolAndHost = (url) =>
  url.protocol === 'https:' && [DEFAULT_VERIFIER_ORIGIN, DIRECT_WORKER_ORIGIN].includes(url.origin);

const hasRootPathWithoutQuery = (url) =>
  url.pathname === '/' && url.search === '' && url.hash === '';

const hasNoCredentials = (url) =>
  url.username === '' && url.password === '';

const isApprovedBase = (url) =>
  hasApprovedProtocolAndHost(url) &&
  hasRootPathWithoutQuery(url) &&
  hasNoCredentials(url);

const parseUrl = (value) => {
  try {
    return new URL(value);
  } catch {
    throw new TypeError('base URL must be the approved HTTPS origin.');
  }
};

const isJsonMediaType = (contentType) => {
  if (typeof contentType !== 'string') return false;
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json' ||
    /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+\+json$/.test(mediaType);
};

const parseBase = (value) => {
  const parsed = parseUrl(value);
  if (!isApprovedBase(parsed)) {
    throw new TypeError('base URL must be the approved HTTPS origin.');
  }
  return parsed;
};

const cancelUnreadBody = async (response) => {
  try {
    await response.body?.cancel?.();
  } catch {
    // Ignore cancellation errors while releasing an unread response body.
  }
};

const getResponseShape = async (response) => {
  const contentType = response.headers?.get?.('content-type') ?? 'unknown';
  if (!isJsonMediaType(contentType)) {
    await cancelUnreadBody(response);
    return { contentType, responseShape: 'non-json' };
  }
  try {
    const body = await response.json();
    return { contentType, responseShape: 'json', body };
  } catch {
    return { contentType, responseShape: 'invalid-json' };
  }
};

const matchesContract = (path, body, validators) => {
  try {
    switch (path) {
      case '/api/health':
        return body?.ok === true && body.status === 'worker-ready' && body.layer === 'cloudflare-worker';
      case '/api/runtime-verification?probeAi=false':
        return Boolean(validators.validateRuntimeVerification(body));
      case '/api/reports/summary':
        return Boolean(validators.validateOperationalSummary(body));
      case '/api/identity':
        // executeProbe requires HTTP 200 here. Explicit 503 deferral is
        // acceptable in a smoke run but never establishes identity readiness.
        return Boolean(validators.validateIdentityResponse(body, 200));
      case '/api/neural/health':
        return Boolean(validators.validateNeuralHealth(body));
      case '/api/neural/ready':
        return Boolean(validators.validateNeuralReady(body));
      default:
        return false;
    }
  } catch {
    // Assertion messages may quote a response. Never include them in evidence.
    return false;
  }
};

const executeProbe = async ({ path, target, fetchImpl, now, validators }) => {
  const recordedAt = now().toISOString();
  try {
    const response = await fetchImpl(new URL(path, target), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const { contentType, responseShape, body } = await getResponseShape(response);
    return {
      recordedAt,
      target: target.origin,
      path,
      method: 'GET',
      status: response.status,
      contentType,
      responseShape,
      ok: response.status === 200 && responseShape === 'json' && matchesContract(path, body, validators),
    };
  } catch (error) {
    return {
      recordedAt,
      target: target.origin,
      path,
      method: 'GET',
      error: error instanceof Error ? error.name : 'UnknownError',
      ok: false,
    };
  }
};

const run = async ({ base, fetchImpl = globalThis.fetch, now = () => new Date() } = {}) => {
  const target = parseBase(base);
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetchImpl must be a function.');
  }
  const validators = await import('./cloudflare-production-smoke.mjs');
  const results = await Promise.all(
    PROBE_PATHS.map((path) => executeProbe({ path, target, fetchImpl, now, validators })),
  );
  return { exitCode: results.every((item) => item.ok) ? 0 : 1, results };
};

const main = async () => {
  const base = process.argv[2];
  if (!base) {
    process.stderr.write(
      'Usage: node scripts/verify-issue-432-readonly.cjs https://glorifier.pages.dev\n',
    );
    process.exitCode = 2;
    return;
  }
  try {
    const result = await run({ base });
    for (const item of result.results) {
      process.stdout.write(`${JSON.stringify(item)}\n`);
    }
    process.exitCode = result.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'verification failed';
    process.stderr.write(`ERROR: ${message}\n`);
    process.exitCode = 2;
  }
};

const handleUnexpectedCliRejection = (error, processRef = process) => {
  const message = error instanceof Error ? error.message : 'verification failed';
  processRef.stderr.write(`ERROR: ${message}\n`);
  processRef.exitCode = 1;
};

if (require.main === module) {
  main().catch(handleUnexpectedCliRejection);
}

module.exports = {
  DEFAULT_VERIFIER_ORIGIN,
  PROBE_PATHS,
  isJsonMediaType,
  parseBase,
  run,
  handleUnexpectedCliRejection,
};
