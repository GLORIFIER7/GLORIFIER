import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const EXPECTED_MCP_TOOLS = [
  'github_get_repository',
  'github_list_open_pull_requests',
  'github_list_workflow_runs',
  'github_read_file',
].sort((left, right) => left.localeCompare(right));

const OPERATIONAL_COUNT_KEYS = [
  'connectionApprovals',
  'connectionEvents',
  'registeredConnections',
  'intelligenceAnalyses',
  'intelligenceEvidence',
  'intelligenceReports',
];

const PRIVATE_RUNTIME_INTEGRATION_IDS = [
  'neon',
  'opensea',
  'github-mcp',
  'identity',
  'neural',
  'ai-providers',
];

const REQUIRED_INTEGRATION_IDS = [
  ...PRIVATE_RUNTIME_INTEGRATION_IDS,
  'cloudflare-worker',
  'railway',
  'vercel',
  'netlify-preview',
  'netlify-production',
];

const ALLOWED_INTEGRATION_STATUSES = new Set([
  'responding',
  'not-observable',
  'configured',
  'disabled',
]);

const PRIVATE_FIELD_KEY_PATTERN =
  /(?:api[_-]?key|secret|token|password|connection[_-]?string|private[_-]?credential|runtime[_-]?origin)/i;

const assertNoPrivateRecordFields = (records) => {
  const visited = new WeakSet();
  const inspect = (value) => {
    if (value === null || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    for (const [key, nestedValue] of Object.entries(value)) {
      assert.doesNotMatch(
        key,
        PRIVATE_FIELD_KEY_PATTERN,
        'public integration records must not contain private fields',
      );
      inspect(nestedValue);
    }
  };
  inspect(records);
};

export const validateIntegrationRegistry = (body) => {
  assert.equal(body?.ok, true, 'integration registry must report ok=true');
  assert.equal(body?.policy?.secretsExposed, false);
  assert.equal(body?.policy?.privateCredentialsReturned, false);
  assert.equal(body?.policy?.privateRuntimeConfigurationIsNotExposed, true);

  const integrations = body?.integrations;
  assert.ok(Array.isArray(integrations), 'integration registry must return an array');
  const byId = new Map(integrations.map((item) => [item.id, item]));
  assert.equal(byId.size, integrations.length, 'integration identifiers must be unique');

  for (const id of REQUIRED_INTEGRATION_IDS) {
    assert.ok(byId.has(id), 'integration registry is missing ' + id);
  }
  for (const item of integrations) {
    assert.ok(ALLOWED_INTEGRATION_STATUSES.has(item.status),
      'integration ' + item.id + ' has an unsupported status');
    assertNoPrivateRecordFields([item]);
  }
  for (const id of PRIVATE_RUNTIME_INTEGRATION_IDS) {
    assert.equal(byId.get(id)?.status, 'not-observable',
      'private runtime integration ' + id + ' must remain not-observable');
  }
  assert.equal(byId.get('cloudflare-worker')?.status, 'responding');
  for (const id of ['railway', 'vercel', 'netlify-production']) {
    assert.equal(byId.get(id)?.status, 'disabled');
  }
  assert.equal(byId.get('netlify-preview')?.status, 'configured');
  assert.match(byId.get('netlify-preview')?.detail || '', /preview-only/i);
  return integrations;
};

export const validateDataStatus = (body) => {
  assert.equal(body?.ok, true, 'data status must report ok=true');
  assert.equal(body?.policy?.verifiedMeansEvidenceBacked, true);
  assert.equal(body?.policy?.configuredDoesNotMeanVerified, true);
  assert.equal(body?.policy?.estimatedDoesNotMeanVerified, true);
  assert.equal(body?.policy?.humanFinalAuthority, true);
  assert.equal(body?.policy?.privateRuntimeConfigurationIsNotExposed, true);

  const data = body?.data;
  assert.ok(Array.isArray(data), 'data status must return a data array');
  const byId = new Map(data.map((item) => [item.id, item]));
  assert.equal(byId.size, data.length, 'data status identifiers must be unique');
  for (const id of REQUIRED_INTEGRATION_IDS) {
    assert.ok(byId.has(id), 'data status is missing ' + id);
  }
  assertNoPrivateRecordFields(data);

  for (const item of data) {
    assert.equal(item.verificationStatus, 'not-verified',
      'data source ' + item.id + ' must remain not-verified without qualifying evidence');
    assert.equal(item.verificationEvidence, null,
      'data source ' + item.id + ' must not claim evidence without a verifier');
  }
  for (const id of PRIVATE_RUNTIME_INTEGRATION_IDS) {
    assert.equal(byId.get(id)?.configurationStatus, 'not-observable',
      'private runtime configuration for ' + id + ' must remain not-observable');
  }
  assert.equal(byId.get('cloudflare-worker')?.configurationStatus, 'not-observable');
  assert.equal(byId.get('netlify-preview')?.configurationStatus, 'configured');
  for (const id of ['railway', 'vercel', 'netlify-production']) {
    assert.equal(byId.get(id)?.configurationStatus, 'disabled');
  }

  const summary = body.summary;
  assert.equal(summary?.total, data.length);
  assert.equal(summary?.verified, 0);
  assert.equal(summary?.notVerified, data.length);
  assert.equal(summary?.configured,
    data.filter((item) => item.configurationStatus === 'configured').length);
  assert.equal(summary?.needsConfiguration,
    data.filter((item) => item.configurationStatus === 'needs-configuration').length);
  assert.equal(summary?.notObservable,
    data.filter((item) => item.configurationStatus === 'not-observable').length,
  'notObservable summary must match the data rows');
  return data;
};

export const validateOperationalSummary = (body) => {
  assert.equal(body?.ok, true, 'reports summary must report ok=true');
  assert.equal(body?.status, 'operational-data-observed');
  assert.equal(body?.evidence?.source, 'neon-hyperdrive',
    'production reports must use the authoritative Neon Hyperdrive database');
  assert.equal(body?.evidence?.exactRowCounts, true,
    'production reports must use exact row counts');
  for (const key of OPERATIONAL_COUNT_KEYS) {
    assert.ok(Number.isSafeInteger(body.summary?.[key]) && body.summary[key] >= 0,
      `reports summary must contain a safe non-negative exact count for ${key}`);
  }
  return body.summary;
};

export const validateRuntimeVerification = (body) => {
  assert.equal(body?.ok, true, 'runtime verification must report ok=true');
  assert.equal(body?.status, 'verified-for-probed-dependencies');
  assert.equal(body?.checks?.worker?.ok, true);
  assert.equal(body?.checks?.assets?.ok, true);
  assert.equal(body?.checks?.database?.ok, true);
  assert.equal(body?.checks?.database?.source, 'neon-hyperdrive',
    'runtime verification must prove Neon is the live database provider');
  const { probe, connectionRegistryRows } = body.checks.database;
  assert.equal(probe, 'fixed-operational-exact-count-query',
    'runtime verification must identify the exact operational count probe');
  assert.ok(Number.isSafeInteger(connectionRegistryRows) && connectionRegistryRows >= 0,
    'runtime verification must supply a safe non-negative registry count');
  return body.checks;
};

export const validateNeuralHealth = (body) => {
  assert.equal(body?.service, 'glorifier-neural',
    'Neural health must identify the expected service');
  assert.equal(typeof body?.status, 'string',
    'Neural health must disclose its evidence status');
  assert.equal(body?.checks?.process, 'VERIFIED',
    'Neural health must prove process liveness');
  return body;
};

export const validateNeuralReady = (body, httpStatus = 200) => {
  if (httpStatus === 503) {
    assert.equal(body?.ok, false,
      'provider-disabled Neural readiness must report ok=false');
    assert.equal(body?.status, 'unavailable',
      'provider-disabled Neural readiness must report unavailable');
    assert.equal(body?.code, 'NEURAL_EXTERNAL_EGRESS_DISABLED',
      'HTTP 503 is accepted only for the explicit default-deny external-egress policy');
    return body;
  }

  assert.equal(httpStatus, 200,
    'Neural readiness must return HTTP 200 or the explicit provider-disabled HTTP 503');
  assert.equal(body?.status, 'READY',
    'Neural readiness must report READY when external egress is explicitly enabled');
  for (const key of ['providers', 'database', 'authentication', 'rate_limit']) {
    assert.equal(body?.checks?.[key], 'VERIFIED',
      'Neural readiness must verify ' + key);
  }
  assert.equal(body?.execution?.inference_performed, false,
    'the read-only production smoke must not perform AI inference');
  return body;
};

export const verifyNeuralBridge = async (fetchRequest = fetch) => {
  console.log('GLORIFIER production smoke: checking Worker-to-Neural process liveness');
  const healthResponse = await requestJson((options) =>
    fetchRequest(new URL('/api/neural/health', PRODUCTION_PUBLIC_ORIGIN), options));
  const health = validateNeuralHealth(healthResponse.body);

  console.log('GLORIFIER production smoke: checking Worker-to-Neural readiness without task submission');
  const readyResponse = await requestJson((options) =>
    fetchRequest(new URL('/api/neural/ready', PRODUCTION_PUBLIC_ORIGIN), options), {}, [200, 503]);
  const readiness = validateNeuralReady(readyResponse.body, readyResponse.status);
  return { health, readiness };
};

export const validateMcpInitialize = (body) => {
  assert.equal(body?.jsonrpc, '2.0');
  assert.equal(body?.id, 1);
  assert.equal(body?.result?.protocolVersion, '2025-03-26');
  assert.equal(body?.result?.serverInfo?.name, 'GLORIFIER GitHub Read-Only');
  assert.ok(body?.result?.capabilities?.tools,
    'MCP initialize must advertise tools capability');
  return body.result;
};

export const validateMcpReadOnlyTools = (body) => {
  assert.equal(body?.jsonrpc, '2.0');
  assert.equal(body?.id, 2);
  const tools = body?.result?.tools;
  assert.ok(Array.isArray(tools), 'MCP tools/list must return a tools array');
  assert.deepEqual(tools.map((tool) => tool.name).sort((left, right) => left.localeCompare(right)), EXPECTED_MCP_TOOLS,
    'production MCP must expose only the four approved read-only GitHub tools');
  assert.ok(tools.every((tool) =>
    tool.annotations?.readOnlyHint === true &&
    tool.annotations?.destructiveHint === false &&
    !/(write|create|update|delete|merge|push)/i.test(tool.name)),
  'every production MCP tool must explicitly be read-only and non-destructive');
  return tools;
};

const sleep = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));

const readJsonResponse = async (fetchRequest, options) => {
  const response = await fetchRequest({
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const raw = await response.text();
  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    const error = new Error(`Production endpoint returned non-JSON content (HTTP ${response.status})`);
    error.retryable = response.status >= 500;
    throw error;
  }
  return { status: response.status, body };
};

export const requestJson = async (
  fetchRequest,
  options = {},
  acceptedStatuses = [200],
  attempt = 0,
) => {
  try {
    const { status, body } = await readJsonResponse(fetchRequest, options);
    if (acceptedStatuses.includes(status)) return { status, body };
    const error = new Error(`Production endpoint returned HTTP ${status}: ${String(body?.code ?? body?.error ?? 'unexpected response')}`);
    error.retryable = status >= 500 && attempt < 3;
    throw error;
  } catch (error) {
    if (error?.retryable === false || attempt >= 3) throw error;
    await sleep(2_000 * (attempt + 1));
    return requestJson(fetchRequest, options, acceptedStatuses, attempt + 1);
  }
};

const PRODUCTION_PUBLIC_ORIGIN = 'https://glorifier.pages.dev';

const fetchProductionHealth = (options) =>
  fetch(new URL('/api/health', PRODUCTION_PUBLIC_ORIGIN), options);
const fetchProductionReports = (options) =>
  fetch(new URL('/api/reports/summary', PRODUCTION_PUBLIC_ORIGIN), options);
const fetchProductionRuntime = (options) =>
  fetch(new URL('/api/runtime-verification?probeAi=false', PRODUCTION_PUBLIC_ORIGIN), options);
const fetchProductionAppState = (options) =>
  fetch(new URL('/api/app-state', PRODUCTION_PUBLIC_ORIGIN), options);
const fetchProductionIdentity = (options) =>
  fetch(new URL('/api/identity', PRODUCTION_PUBLIC_ORIGIN), options);

const fetchProductionBuildInfo = (fetchRequest = fetch) => (options) =>
  fetchRequest(new URL('/api/build-info', PRODUCTION_PUBLIC_ORIGIN), options);

const isAsciiHex = (value, expectedLength) => {
  if (typeof value !== 'string' || value.length !== expectedLength) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index);
    const isDigit = code >= 48 && code <= 57;
    const isUpperHex = code >= 65 && code <= 70;
    const isLowerHex = code >= 97 && code <= 102;
    if (!isDigit && !isUpperHex && !isLowerHex) return false;
  }
  return true;
};

const isAsciiDecimal = (value) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > 20) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index);
    if (code < 48 || code > 57) return false;
  }
  return true;
};

const isCloudflareWorkerVersionId = (value) => {
  if (typeof value !== 'string' || value.length !== 36) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (index === 8 || index === 13 || index === 18 || index === 23) {
      if (value[index] !== '-') return false;
    } else {
      const code = value.codePointAt(index);
      const isDigit = code >= 48 && code <= 57;
      const isUpperHex = code >= 65 && code <= 70;
      const isLowerHex = code >= 97 && code <= 102;
      if (!isDigit && !isUpperHex && !isLowerHex) return false;
    }
  }
  return true;
};

const failBuildInfoContract = (message) => {
  throw new assert.AssertionError({ message });
};

export const validateBuildInfo = (body, expectedCommit) => {
  assert.ok(isAsciiHex(expectedCommit, 40),
    'expected Git commit SHA must be a 40-character hexadecimal value');

  if (body === null || typeof body !== 'object') {
    failBuildInfoContract('build-info must return an object');
  }
  if (body.ok !== true) failBuildInfoContract('build-info must report ok=true');
  if (body.status !== 'source-provenance-verified') {
    failBuildInfoContract('build-info must report source-provenance-verified');
  }
  if (body.repository !== 'https://github.com/GLORIFIER7/GLORIFIER') {
    failBuildInfoContract('build-info repository does not match GLORIFIER7/GLORIFIER');
  }

  const git = body.git;
  if (git === null || typeof git !== 'object') {
    failBuildInfoContract('build-info must include a git object');
  }
  const worker = body.worker;
  if (worker === null || typeof worker !== 'object') {
    failBuildInfoContract('build-info must include a worker object');
  }

  if (!isAsciiHex(git.commit, 40)) {
    failBuildInfoContract('build-info must expose a 40-character source commit SHA');
  }
  if (git.commit.toLowerCase() !== expectedCommit.toLowerCase()) {
    failBuildInfoContract('deployed Worker source commit does not match the expected commit');
  }
  if (git.ref !== 'refs/heads/main') {
    failBuildInfoContract('production Worker ref must be refs/heads/main');
  }
  if (!isAsciiDecimal(git.runId)) {
    failBuildInfoContract('build-info must expose the GitHub Actions run ID');
  }
  if (!isCloudflareWorkerVersionId(worker.versionId)) {
    failBuildInfoContract('build-info must expose the Cloudflare Worker version ID');
  }
  if (typeof worker.versionTimestamp !== 'string' ||
      !Number.isFinite(Date.parse(worker.versionTimestamp))) {
    failBuildInfoContract('build-info must expose a valid Cloudflare version timestamp');
  }
  if (worker.versionTag !== null && typeof worker.versionTag !== 'string') {
    failBuildInfoContract('build-info version tag must be a string or null');
  }
  return body;
};

export const verifyBuildProvenance = async (
  fetchRequest = fetch,
  expectedCommit = process.env.GITHUB_SHA,
) => {
  assert.ok(isAsciiHex(expectedCommit, 40),
    'expected Git commit SHA must be a 40-character hexadecimal value');
  console.log('GLORIFIER production smoke: verifying exact deployed source commit and Cloudflare version');
  const response = await requestJson(fetchProductionBuildInfo(fetchRequest));
  return validateBuildInfo(response.body, expectedCommit);
};

export const verifyPublicReadModels = async (fetchRequest = fetch) => {
  console.log('GLORIFIER production smoke: checking public integration registry and data-status read models');
  const getEndpoint = (pathname) => (options) =>
    fetchRequest(new URL(pathname, PRODUCTION_PUBLIC_ORIGIN), options);
  const [integrationsResponse, dataStatusResponse] = await Promise.all([
    requestJson(getEndpoint('/api/integrations')),
    requestJson(getEndpoint('/api/data-status')),
  ]);
  const integrations = validateIntegrationRegistry(integrationsResponse.body);
  const data = validateDataStatus(dataStatusResponse.body);
  return { integrations: integrations.length, dataRows: data.length };
};

const verifyWorkerAndDatabase = async () => {
  console.log('GLORIFIER production smoke: checking Worker and static assets');
  const health = await requestJson(fetchProductionHealth);
  assert.equal(health.body?.ok, true);
  assert.equal(health.body?.status, 'worker-ready');
  assert.equal(health.body?.layer, 'cloudflare-worker');

  console.log('GLORIFIER production smoke: checking Neon exact operational counts');
  const reports = await requestJson(fetchProductionReports);
  const counts = validateOperationalSummary(reports.body);

  console.log('GLORIFIER production smoke: checking live runtime database provider');
  const runtimeResponse = await requestJson(fetchProductionRuntime);
  const runtime = validateRuntimeVerification(runtimeResponse.body);
  return { counts, runtime };
};

export const validateAuthenticationRejection = (body, status) => {
  assert.ok(status === 401 && body?.ok === false && body.code === 'AUTHENTICATION_REQUIRED',
    'unauthenticated /api/app-state must return a structured authentication-required response');
  return body;
};

export const validateIdentityResponse = (body, status) => {
  const identity = body?.identity;
  const ready = status === 200 && body?.ok === true && body.status === 'ready' &&
    identity?.ready === true && identity.domainConfigured === true && identity.emailConfigured === true &&
    identity.domainOwnedOrVerified === true && ['owned', 'verified', 'active'].includes(identity.domainStatus);
  const deferred = status === 503 && body?.ok === false && body.status === 'not-ready' &&
    identity?.ready === false && identity.domainConfigured === false && identity.domainStatus === 'not-configured';
  assert.ok(ready || deferred, 'unexpected organizational identity response');
  return body;
};

const verifyUnauthenticatedBoundary = async () => {
  console.log('GLORIFIER production smoke: checking unauthenticated application boundary');
  const appState = await requestJson(fetchProductionAppState, {}, [401]);
  validateAuthenticationRejection(appState.body, appState.status);
};

const reportReadinessWarnings = (identity, runtime, neuralBridge) => {
  if (identity.body?.status !== 'ready') {
    console.warn('PRODUCTION READINESS WARNING: organizational domain/email identity is not configured or verified.');
  }
  if (neuralBridge?.readiness?.code === 'NEURAL_EXTERNAL_EGRESS_DISABLED') {
    console.warn('PRODUCTION READINESS WARNING: Neural readiness is intentionally unavailable because external data egress is disabled by policy.');
  } else if (!neuralBridge?.readiness) {
    console.warn('PRODUCTION READINESS WARNING: the Worker-to-Neural bridge did not pass its live readiness probe.');
  }
  for (const [key, label] of [
    ['authentication', 'Authentication integration probe'],
    ['ai', 'AI provider execution probe'],
  ]) {
    const dependency = runtime[key];
    if (dependency?.ok !== true) {
      console.warn(`PRODUCTION READINESS WARNING: ${label} requires setup or verification.`);
    }
  }
}

const verifyIdentity = async () => {
  console.log('GLORIFIER production smoke: checking organizational identity readiness');
  const identity = await requestJson(fetchProductionIdentity, {}, [200, 503]);
  validateIdentityResponse(identity.body, identity.status);
  return identity;
};

const SAFE_SMOKE_FAILURE_MESSAGES = new Map([
  ['503:NEON_HYPERDRIVE_NOT_CONFIGURED', 'HTTP 503: NEON_HYPERDRIVE_NOT_CONFIGURED'],
  ['401:AUTHENTICATION_REQUIRED', 'HTTP 401: AUTHENTICATION_REQUIRED'],
  ['503:MCP_RATE_LIMITER_NOT_CONFIGURED', 'HTTP 503: MCP_RATE_LIMITER_NOT_CONFIGURED'],
]);

export const formatSmokeFailure = (error) => {
  if (!(error instanceof Error)) return 'unknown error';
  if (error.name === 'AssertionError') return 'assertion failed';

  const httpError = /^Production endpoint returned HTTP (\d{3}): ([\s\S]*)$/.exec(error.message);
  if (httpError) {
    const status = Number(httpError[1]);
    if (!Number.isInteger(status) || status < 100 || status > 599) return 'unknown error';
    const code = httpError[2].trim();
    return SAFE_SMOKE_FAILURE_MESSAGES.get(`${status}:${code}`) ?? `HTTP ${status}`;
  }

  const nonJson = /^Production endpoint returned non-JSON content \(HTTP (\d{3})\)$/.exec(error.message);
  if (nonJson) {
    const status = Number(nonJson[1]);
    return Number.isInteger(status) && status >= 100 && status <= 599
      ? `non-JSON response (HTTP ${status})`
      : 'unknown error';
  }

  return 'smoke failed (unexpected error)';
};

export const runProductionSmoke = async () => {
  const provenance = await verifyBuildProvenance();
  const { counts, runtime } = await verifyWorkerAndDatabase();
  await verifyUnauthenticatedBoundary();
  const neuralBridge = await verifyNeuralBridge();
  const identity = await verifyIdentity();
  const publicReadModels = await verifyPublicReadModels();
  console.log('Deployed source commit verified: ' + provenance.git.commit + ' (Worker version ' + provenance.worker.versionId + ').');
  console.log('Neon exact operational counts verified for all six reporting tables.');
  if (neuralBridge.readiness?.code === 'NEURAL_EXTERNAL_EGRESS_DISABLED') {
    console.log('Worker-to-Neural liveness verified; readiness is explicitly disabled by the default-deny policy; no task was submitted and no inference was performed.');
  } else {
    console.log('Worker-to-Neural liveness and readiness contracts verified; no task was submitted and no inference was performed.');
  }
  console.log('Production public read models verified: ' + publicReadModels.integrations + ' integrations and ' + publicReadModels.dataRows + ' data records.');
  console.log('MCP was not probed: its protocol endpoint requires POST and is excluded from GET-only production smoke checks.');
  reportReadinessWarnings(identity, runtime, neuralBridge);
  console.log('PRODUCTION CRITICAL CONTRACTS VERIFIED: exact source provenance, Worker, Neon database, exact counts, unauthenticated boundary, Neural liveness/readiness, public read models, and identity response contract.');
  console.log('This smoke test does not assert MCP protocol interoperability, organizational identity readiness, user login, or live GLORIFIER AI-provider inference.');
  return { counts, identityStatus: identity.body?.status, runtime, neuralBridge, publicReadModels, provenance };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await runProductionSmoke();
  } catch (error) {
    console.error(`GLORIFIER production smoke failed: ${formatSmokeFailure(error)}`);
    process.exitCode = 1;
  }
}
