import { stripTrailingSlashes } from './lib/linear-string.js';
import { getBusinessModel } from './lib/business-model-contract';
import { A2A_AGENT_CARD_PATH, A2A_JSONRPC_PATH, A2A_OAUTH_METADATA_PATH, buildA2AAgentCard } from './lib/a2a-v1';
import { A2A_AGENT_CARD_JWKS_PATH, serveAgentCardDiscovery } from './lib/a2a-agent-card-signature';
import { openSeaWorkerRoute } from './lib/opensea-worker';
import { GITHUB_MCP_PATH, githubMcpRoute, type GithubMcpRateLimiter } from './lib/github-mcp';
import { readNeonOperationalCounts, type NeonHyperdriveBinding, type NeonOperationalCounts } from './lib/neon-worker';
import { getGeasPolicy } from './lib/governance/geas-policy-engine';
import { LINUX_PHILOSOPHY_ARCHITECTURE } from './lib/governance/linux-philosophy';
import { getPermanentGlorifierStack, validatePermanentStack } from './lib/governance/permanent-stack';
import { getGeasArchitectureManifest, validateGeasArchitectureManifest, getGeasDegradedModeContracts } from './lib/governance/geas-reconciliation';
import { getAssetVerificationPolicy } from './lib/asset-verification';
import { getCryptographicAssetVerificationPolicy } from './lib/cryptographic-asset-verification';
import { buildWorkerIntegrationRegistry, buildWorkerIntegrationDataStatus } from './lib/worker-integration-registry';
import { handleWorkerAppStateRequest, type WorkerAppStateRouteEnvironment } from './lib/worker-app-state-route';
import { isWorkerInternalService } from './lib/auth/worker-auth';
import { handleAutopilotWorkerRequest } from './lib/autopilot-worker-route';
import { runCloudflareAutopilotCycle } from './lib/autopilot-worker-orchestrator';

export type CloudflareEnv = WorkerAppStateRouteEnvironment & {
  CF_VERSION_METADATA?: {
    id: string;
    tag: string;
    timestamp: string;
  };
  GLORIFIER_RELEASE_COMMIT?: string;
  GLORIFIER_RELEASE_REF?: string;
  GLORIFIER_RELEASE_RUN_ID?: string;
  MCP_RATE_LIMITER?: GithubMcpRateLimiter;
  // Optional least-privilege GitHub token for authenticated read-only API calls when anonymous egress is restricted.
  GITHUB_MCP_READ_TOKEN?: string;
  // Optional owner-provisioned EC P-256 private JWK (with kid) used only to sign the A2A Agent Card.
  A2A_AGENT_CARD_SIGNING_JWK?: string;
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
  GLORIFIER_CANONICAL_DOMAIN?: string;
  GLORIFIER_ORG_EMAIL?: string;
  GLORIFIER_EMAIL_MODE?: string;
  GLORIFIER_EMAIL_FORWARDING_TARGET?: string;
  GLORIFIER_DOMAIN_STATUS?: string;
  GLORIFIER_PUBLIC_URL?: string;
  GLORIFIER_BACKEND_ORIGIN?: string;
  GLORIFIER_BACKEND_ALLOWED_HOSTS?: string;
  GLORIFIER_BACKEND_REDIRECT_ALLOWED_HOSTS?: string;
  GLORIFIER_NEURAL_ORIGIN?: string;
  GLORIFIER_NEURAL_ALLOWED_HOSTS?: string;
  // Control-plane gates mirrored from NEURAL; missing values always deny provider egress and task inference.
  GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS?: string;
  GLORIFIER_ENABLE_INFERENCE?: string;
  GLORIFIER_PAID_INFERENCE_AUTHORIZED?: string;
  // Cloudflare AI is eligible only after the account's Workers Free plan is independently confirmed.
  GLORIFIER_WORKERS_PLAN?: string;
  GLORIFIER_WORKERS_PLAN_VERIFIED?: string;
  GLORIFIER_WORKERS_AI_FREE_ONLY?: string;
  // Separate downstream API credential accepted by NEURAL /v1/tasks; never reuse the ingress service token.
  GLORIFIER_API_TOKEN?: string;
  // Private same-account Worker-to-Worker route; never fall back to public fetch().
  GLORIFIER_NEURAL?: {
    fetch(request: Request): Promise<Response>;
  };
  GLORIFIER_SUPABASE_URL?: string;
  GLORIFIER_SUPABASE_SERVICE_ROLE_KEY?: string;
  GLORIFIER_DATABASE_PROVIDER?: string;
  HYPERDRIVE?: NeonHyperdriveBinding;
  OPENSEA_API_KEY?: string;
  // Reserved for future wallet-scoped OpenSea features; public collection reads do not use it.
  OPENSEA_SCOPED_TOKEN?: string;
};

// Proxying is permitted only to an explicitly configured, reviewed HTTPS origin.
// Never silently fall back to Railway or another provider when configuration is absent.
const resolveHttpsOrigin = (value?: string): string | null => {
  const candidate = configured(value);
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
};

const resolveBackendOrigin = resolveHttpsOrigin;

const configured = (value: string | undefined): string => (value || '').trim();

// Only the literal string "true" enables an outbound capability; missing or malformed values deny.
const explicitlyEnabled = (value: string | undefined): boolean => value === 'true';

// Host allowlists are exact-match only; wildcard suffixes and arbitrary URL prefixes
// are intentionally unsupported. An absent allowlist fails closed.
const originHostAllowlisted = (origin: string, rawAllowlist?: string): boolean => {
  const allowedHosts = configured(rawAllowlist)
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (allowedHosts.length === 0) return false;
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return allowedHosts.includes(hostname);
  } catch {
    return false;
  }
};
const identityResponse = (env: CloudflareEnv): Response => {
  const canonicalDomain = configured(env.GLORIFIER_CANONICAL_DOMAIN).toLowerCase();
  const primaryEmail = configured(env.GLORIFIER_ORG_EMAIL).toLowerCase();
  const emailMode = configured(env.GLORIFIER_EMAIL_MODE || 'forwarding').toLowerCase();
  const emailForwardingTargetConfigured = Boolean(configured(env.GLORIFIER_EMAIL_FORWARDING_TARGET));
  const domainStatus = configured(env.GLORIFIER_DOMAIN_STATUS || 'not-configured').toLowerCase();
  const website = configured(env.GLORIFIER_PUBLIC_URL);
  const domainConfigured = Boolean(canonicalDomain);
  const emailConfigured = Boolean(primaryEmail);
  const domainOwnedOrVerified = ['owned', 'verified', 'active'].includes(domainStatus);
  const identity = {
    organization: 'GLORIFIER',
    canonicalDomain,
    primaryEmail,
    emailMode,
    emailForwardingTargetConfigured,
    domainStatus,
    website,
    principles: [
      'Domain identity is independent from hosting/provider identity.',
      'Email routing is separate from application authentication.',
      'No paid mailbox is required for the architecture to operate.',
      'A domain must be controlled before an @domain address can be authoritative.',
      'Provider replacement must not change GLORIFIER organizational identity.',
      'Human owner remains final authority for consequential actions.',
    ],
    ready: domainConfigured && emailConfigured && domainOwnedOrVerified,
    domainConfigured,
    emailConfigured,
    domainOwnedOrVerified,
    nextAction: !domainConfigured
      ? 'Set GLORIFIER_CANONICAL_DOMAIN after the organization controls its domain.'
      : !domainOwnedOrVerified
        ? 'Verify domain ownership/control before treating the domain as authoritative.'
        : !emailConfigured
          ? 'Configure GLORIFIER_ORG_EMAIL after an @domain mailbox or forwarding address exists.'
          : 'Identity configuration is ready.',
  };
  return Response.json({ ok: identity.ready, status: identity.ready ? 'ready' : 'not-ready', identity }, {
    status: identity.ready ? 200 : 503,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
};

const hasAssetsBinding = (env: CloudflareEnv) => typeof env.ASSETS?.fetch === 'function';

const healthResponse = (method: string, env: CloudflareEnv): Response => {
  if (method !== 'GET' && method !== 'HEAD') {
    return Response.json({ ok: false, error: 'Method not allowed' }, {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }

  // This is deliberately a Worker-runtime health check, not a claim that
  // provider APIs, authentication, or databases have been verified.
  const body = {
    ok: true,
    status: 'worker-ready',
    layer: 'cloudflare-worker',
    checks: {
      worker: 'ok',
      assetsBindingConfigured: hasAssetsBinding(env),
    },
    dependencies: {
      backend: 'not-probed',
      authentication: 'not-probed',
      databases: 'not-probed',
    },
  };
  const headers = {
    'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
  };
  if (method === 'HEAD') return new Response(null, { status: 200, headers });
  return Response.json(body, { status: 200, headers });
};


const supabaseConfig = (env: CloudflareEnv): { url: URL; key: string } | null => {
  const rawUrl = configured(env.GLORIFIER_SUPABASE_URL);
  const key = configured(env.GLORIFIER_SUPABASE_SERVICE_ROLE_KEY);
  if (!rawUrl || !key) return null;
  try {
    const url = new URL(rawUrl);
    const isCanonicalSupabaseHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.supabase\.co$/.test(url.hostname);
    if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !isCanonicalSupabaseHost) return null;
    url.pathname = url.pathname.replace(/\/$/, '');
    return { url, key };
  } catch {
    return null;
  }
};

const supabaseTableCount = async (config: { url: URL; key: string }, table: string): Promise<number> => {
  const endpoint = new URL(config.url.toString());
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/rest/v1/${table}`;
  endpoint.search = 'select=*&limit=0';
  const response = await fetch(endpoint, {
    method: 'GET',
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${config.key}`,
      Prefer: 'count=exact',
      Range: '0-0',
    },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Supabase query failed with HTTP ${response.status}`);
  const match = (response.headers.get('content-range') || '').match(/\/(\d+)$/);
  if (!match) throw new Error('Supabase did not return an exact row count');
  return Number(match[1]);
};

const supabaseUnavailable = (code: string, message: string, status = 503): Response =>
  Response.json({ ok: false, status: 'unavailable', error: message, code }, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });

const selectedDatabaseProvider = (env: CloudflareEnv): 'supabase' | 'neon' | 'invalid' => {
  // Require an explicit provider: silently defaulting to legacy Supabase can split
  // reads away from the configured authoritative database in a misconfigured Worker.
  const provider = configured(env.GLORIFIER_DATABASE_PROVIDER).toLowerCase();
  if (provider === 'supabase' || provider === 'neon') return provider;
  return 'invalid';
};

const operationalSummaryResponse = (
  counts: NeonOperationalCounts,
  source: 'supabase-postgrest' | 'neon-hyperdrive',
): Response => Response.json({
  ok: true,
  status: 'operational-data-observed',
  generatedAt: new Date().toISOString(),
  summary: {
    connectionApprovals: counts.connection_approvals,
    connectionEvents: counts.connection_events,
    registeredConnections: counts.connection_registry,
    intelligenceAnalyses: counts.intelligence_analyses,
    intelligenceEvidence: counts.intelligence_evidence,
    intelligenceReports: counts.intelligence_reports,
  },
  evidence: { source, exactRowCounts: true, revenue: 'not-observable-from-operational-tables', legacyEconomicSummary: 'not-ported' },
}, { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

type NeonOperationalCountReader = (binding: NeonHyperdriveBinding) => Promise<NeonOperationalCounts>;

const neonReportsSummaryResponse = async (
  env: CloudflareEnv,
  neonCountReader: NeonOperationalCountReader,
): Promise<Response> => {
  const binding = env.HYPERDRIVE;
  if (!binding?.connectionString) {
    return supabaseUnavailable('NEON_HYPERDRIVE_NOT_CONFIGURED', 'Neon mode requires a configured Cloudflare Hyperdrive binding.', 503);
  }
  try {
    const counts = await neonCountReader(binding);
    return operationalSummaryResponse(counts, 'neon-hyperdrive');
  } catch {
    return supabaseUnavailable('NEON_REPORTS_QUERY_FAILED', 'Neon operational reporting could not be verified.', 502);
  }
};

const supabaseReportsSummaryResponse = async (env: CloudflareEnv): Promise<Response> => {
  const config = supabaseConfig(env);
  if (!config) {
    return supabaseUnavailable('SUPABASE_NOT_CONFIGURED', 'Worker-native reporting requires GLORIFIER_SUPABASE_URL and the server-side GLORIFIER_SUPABASE_SERVICE_ROLE_KEY secret.');
  }
  const tables = ['connection_approvals', 'connection_events', 'connection_registry', 'intelligence_analyses', 'intelligence_evidence', 'intelligence_reports'] as const;
  try {
    const entries = await Promise.all(tables.map(async (table) => [table, await supabaseTableCount(config, table)] as const));
    const counts = Object.fromEntries(entries) as NeonOperationalCounts;
    return operationalSummaryResponse(counts, 'supabase-postgrest');
  } catch {
    return supabaseUnavailable('SUPABASE_REPORTS_QUERY_FAILED', 'Supabase operational reporting could not be verified.', 502);
  }
};

export const reportsSummaryResponse = (
  env: CloudflareEnv,
  neonCountReader: NeonOperationalCountReader = readNeonOperationalCounts,
): Promise<Response> => {
  const provider = selectedDatabaseProvider(env);
  if (provider === 'neon') return neonReportsSummaryResponse(env, neonCountReader);
  if (provider === 'supabase') return supabaseReportsSummaryResponse(env);
  return Promise.resolve(supabaseUnavailable('DATABASE_PROVIDER_INVALID', 'GLORIFIER_DATABASE_PROVIDER must be supabase or neon.', 503));
};


const MAX_OPENSEA_RESPONSE_BYTES = 1_048_576;
class OpenSeaResponseTooLargeError extends Error {}

const readBoundedOpenSeaResponse = async (response: Response): Promise<unknown> => {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null) {
    if (!declaredLength || !Array.from(declaredLength).every((character) => character >= '0' && character <= '9')) throw new Error('Invalid OpenSea content length');
    const parsedLength = Number(declaredLength);
    if (!Number.isSafeInteger(parsedLength)) throw new Error('Invalid OpenSea content length');
    if (parsedLength > MAX_OPENSEA_RESPONSE_BYTES) throw new OpenSeaResponseTooLargeError();
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('OpenSea response body is empty');
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_OPENSEA_RESPONSE_BYTES) {
        try { await reader.cancel(); } catch { /* Best-effort cancellation after enforcing the response cap. */ }
        throw new OpenSeaResponseTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(body));
};

type OpenSeaReadResult = { ok: true; data: unknown } | { ok: false; response: Response };

const openSeaErrorResponse = (
  status: number,
  state: string,
  code: string,
  headers: Record<string, string>,
): Response => Response.json({ ok: false, status: state, code }, { status, headers });

const isOpenSeaTimeout = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

const isValidOpenSeaImfFixdate = (value: string): boolean => {
  const imfFixdate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?:0[1-9]|[12]\d|3[01]) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d GMT$/;
  if (imfFixdate.exec(value) === null) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toUTCString() === value;
};

const isValidOpenSeaRetryAfter = (value: string | null): value is string => {
  if (!value) return false;
  if (/^\d+$/.exec(value) !== null) return Number.isSafeInteger(Number(value));
  return isValidOpenSeaImfFixdate(value);
};

const openSeaUpstreamFailure = (
  upstream: Response,
  headers: Record<string, string>,
  notFoundCode = 'OPENSEA_RESOURCE_NOT_FOUND',
): Response | undefined => {
  if (upstream.status === 401 || upstream.status === 403) {
    return openSeaErrorResponse(502, 'unauthorized', 'OPENSEA_AUTHENTICATION_FAILED', headers);
  }
  if (upstream.status === 404) {
    return openSeaErrorResponse(404, 'not-found', notFoundCode, headers);
  }
  if (upstream.status === 429) {
    const retryAfter = upstream.headers.get('retry-after');
    const retryHeaders = isValidOpenSeaRetryAfter(retryAfter) ? { ...headers, 'Retry-After': retryAfter } : headers;
    return openSeaErrorResponse(429, 'rate-limited', 'OPENSEA_RATE_LIMITED', retryHeaders);
  }
  if (!upstream.ok) {
    return openSeaErrorResponse(502, 'upstream-error', 'OPENSEA_UPSTREAM_ERROR', headers);
  }
  const contentType = upstream.headers.get('content-type') || '';
  if (/^application\/(?:[a-z0-9.+-]*\+)?json(?:\s*;|$)/i.exec(contentType) === null) {
    return openSeaErrorResponse(502, 'upstream-error', 'OPENSEA_INVALID_CONTENT_TYPE', headers);
  }
  return undefined;
};

const openSeaRequestFailure = (error: unknown, headers: Record<string, string>): Response => {
  const timedOut = isOpenSeaTimeout(error);
  return openSeaErrorResponse(
    timedOut ? 504 : 502,
    timedOut ? 'timeout' : 'unavailable',
    timedOut ? 'OPENSEA_REQUEST_TIMEOUT' : 'OPENSEA_UPSTREAM_UNAVAILABLE',
    headers,
  );
};

const openSeaResponseReadFailure = (error: unknown, headers: Record<string, string>): Response => {
  if (error instanceof OpenSeaResponseTooLargeError) {
    return openSeaErrorResponse(502, 'upstream-error', 'OPENSEA_RESPONSE_TOO_LARGE', headers);
  }
  if (isOpenSeaTimeout(error)) {
    return openSeaErrorResponse(504, 'timeout', 'OPENSEA_REQUEST_TIMEOUT', headers);
  }
  return openSeaErrorResponse(502, 'upstream-error', 'OPENSEA_INVALID_RESPONSE', headers);
};

const openSeaReadJson = async (
  endpoint: URL,
  apiKey: string,
  notFoundCode?: string,
): Promise<OpenSeaReadResult> => {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  let upstream: Response;
  try {
    upstream = await fetch(endpoint, {
      method: 'GET',
      headers: { 'X-API-KEY': apiKey, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(7000),
    });
  } catch (error) {
    return { ok: false, response: openSeaRequestFailure(error, headers) };
  }

  const providerFailure = openSeaUpstreamFailure(upstream, headers, notFoundCode);
  if (providerFailure) return { ok: false, response: providerFailure };

  try {
    return { ok: true, data: await readBoundedOpenSeaResponse(upstream) };
  } catch (error) {
    return { ok: false, response: openSeaResponseReadFailure(error, headers) };
  }
};

const decodeOpenSeaAccountIdentifier = (rawIdentifier: string): string | null => {
  try {
    return decodeURIComponent(rawIdentifier);
  } catch {
    return null;
  }
};

const isOpenSeaAccountIdentifier = (identifier: string): boolean =>
  identifier.length >= 1 &&
  identifier.length <= 256 &&
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(identifier);

const openSeaApiKeyOrResponse = (env: CloudflareEnv): string | Response => {
  const apiKey = configured(env.OPENSEA_API_KEY);
  if (!apiKey) {
    return Response.json({ ok: false, status: 'unavailable', code: 'OPENSEA_API_KEY_NOT_CONFIGURED' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  return apiKey;
};

const openSeaResolveAccount = async (
  identifier: string,
  apiKey: string,
  notFoundCode?: string,
): Promise<OpenSeaReadResult> => {
  const endpoint = new URL(`https://api.opensea.io/api/v2/accounts/resolve/${encodeURIComponent(identifier)}`);
  const result = await openSeaReadJson(endpoint, apiKey, notFoundCode);
  if (!result.ok) return result;
  const account = result.data;
  if (!account || typeof account !== 'object' || Array.isArray(account)) {
    return {
      ok: false,
      response: Response.json({ ok: false, status: 'upstream-error', code: 'OPENSEA_INVALID_ACCOUNT_RESPONSE' }, {
        status: 502,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      }),
    };
  }
  const record = account as Record<string, unknown>;
  if (typeof record.address !== 'string' || !record.address.trim() || record.address.length > 256 ||
      /[\u0000-\u0020\u007f]/.test(record.address)) {
    return {
      ok: false,
      response: Response.json({ ok: false, status: 'upstream-error', code: 'OPENSEA_INVALID_ACCOUNT_RESPONSE' }, {
        status: 502,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      }),
    };
  }
  return result;
};

const openSeaResponseForRequest = (request: Request, response: Response): Response =>
  request.method === 'HEAD'
    ? new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })
    : response;

const openSeaAccountResolveResponse = async (request: Request, identifier: string, env: CloudflareEnv): Promise<Response> => {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json({ ok: false, code: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
  }
  if (!isOpenSeaAccountIdentifier(identifier)) {
    return Response.json({ ok: false, code: 'INVALID_OPENSEA_ACCOUNT_IDENTIFIER' }, { status: 400, headers });
  }
  const configuredKey = openSeaApiKeyOrResponse(env);
  if (configuredKey instanceof Response) return configuredKey;
  const result = await openSeaResolveAccount(identifier, configuredKey);
  if (!result.ok) return result.response;
  const source = result.data as Record<string, unknown>;
  const account = {
    address: source.address,
    username: typeof source.username === 'string' ? source.username : null,
    ens_name: typeof source.ens_name === 'string' ? source.ens_name : null,
  };
  return request.method === 'HEAD'
    ? new Response(null, { status: 200, headers: { ...headers, 'Content-Type': 'application/json' } })
    : Response.json({ ok: true, source: 'opensea-api-v2', account }, { headers });
};

const openSeaAccountCollectionsResponse = async (
  request: Request,
  identifier: string,
  env: CloudflareEnv,
): Promise<Response> => {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json({ ok: false, code: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
  }
  if (!isOpenSeaAccountIdentifier(identifier)) {
    return Response.json({ ok: false, code: 'INVALID_OPENSEA_ACCOUNT_IDENTIFIER' }, { status: 400, headers });
  }
  const url = new URL(request.url);
  const limits = url.searchParams.getAll('limit');
  const cursors = url.searchParams.getAll('after');
  if (limits.length > 1 || cursors.length > 1) {
    return Response.json({ ok: false, code: 'INVALID_OPENSEA_PAGINATION' }, { status: 400, headers });
  }
  const rawLimit = limits[0] ?? '50';
  if (!/^[1-9][0-9]*$/.test(rawLimit) || Number(rawLimit) > 50) {
    return Response.json({ ok: false, code: 'INVALID_OPENSEA_PAGE_LIMIT' }, { status: 400, headers });
  }
  const after = cursors[0];
  if (after !== undefined && (!after || after.length > 1024 || /[\u0000-\u001f\u007f]/.test(after))) {
    return Response.json({ ok: false, code: 'INVALID_OPENSEA_PAGE_CURSOR' }, { status: 400, headers });
  }

  const configuredKey = openSeaApiKeyOrResponse(env);
  if (configuredKey instanceof Response) return configuredKey;
  const resolved = await openSeaResolveAccount(identifier, configuredKey, 'OPENSEA_ACCOUNT_NOT_FOUND');
  if (!resolved.ok) return resolved.response;
  const account = resolved.data as Record<string, unknown>;
  const resolvedUsername = typeof account.username === 'string' ? account.username : '';
  if (!resolvedUsername || resolvedUsername.toLowerCase() !== identifier.toLowerCase()) {
    return Response.json({ ok: false, status: 'identity-mismatch', code: 'OPENSEA_ACCOUNT_IDENTITY_MISMATCH' }, { status: 409, headers });
  }

  const endpoint = new URL(`https://api.opensea.io/api/v2/account/${encodeURIComponent(account.address as string)}/collections`);
  endpoint.searchParams.set('limit', rawLimit);
  if (after !== undefined) endpoint.searchParams.set('after', after);
  const collectionsResult = await openSeaReadJson(endpoint, configuredKey);
  if (!collectionsResult.ok) return collectionsResult.response;
  const collectionPayload = collectionsResult.data;
  if (!collectionPayload || typeof collectionPayload !== 'object' || Array.isArray(collectionPayload) ||
      !Array.isArray((collectionPayload as Record<string, unknown>).collections)) {
    return Response.json({ ok: false, status: 'upstream-error', code: 'OPENSEA_INVALID_COLLECTIONS_RESPONSE' }, { status: 502, headers });
  }
  const listing = collectionPayload as { collections: unknown[]; next?: unknown };
  const responseBody = {
    ok: true,
    source: 'opensea-api-v2',
    account: {
      address: account.address,
      username: resolvedUsername,
      ens_name: typeof account.ens_name === 'string' ? account.ens_name : null,
    },
    collections: listing.collections,
    next: typeof listing.next === 'string' ? listing.next : null,
  };
  return request.method === 'HEAD'
    ? new Response(null, { status: 200, headers: { ...headers, 'Content-Type': 'application/json' } })
    : Response.json(responseBody, { headers });
};

const neuralConfigurationStatus = (env: CloudflareEnv): {
  ok: boolean | null;
  status: string;
  code?: string;
} => {
  const rawOrigin = configured(env.GLORIFIER_NEURAL_ORIGIN);
  if (!rawOrigin) {
    return { ok: false, status: 'not-configured', code: 'NEURAL_ORIGIN_NOT_CONFIGURED' };
  }

  const origin = neuralOrigin(rawOrigin);
  if (!origin) {
    return { ok: false, status: 'invalid-origin', code: 'NEURAL_ORIGIN_INVALID' };
  }

  if (!configured(env.GLORIFIER_NEURAL_ALLOWED_HOSTS)) {
    return { ok: false, status: 'allowlist-not-configured', code: 'NEURAL_EGRESS_ALLOWLIST_NOT_CONFIGURED' };
  }

  if (!originHostAllowlisted(origin, env.GLORIFIER_NEURAL_ALLOWED_HOSTS)) {
    return { ok: false, status: 'not-allowlisted', code: 'NEURAL_ORIGIN_NOT_ALLOWLISTED' };
  }

  // Configuration is not a live health/readiness observation.
  return { ok: null, status: 'configured-not-probed' };
};

const runtimeVerificationHttpResponse = (
  request: Request,
  body: unknown,
  status: number,
): Response => request.method === 'HEAD'
  ? new Response(null, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })
  : Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

const runtimeVerificationChecks = (env: CloudflareEnv): Record<string, unknown> => ({
  worker: { ok: true, layer: 'cloudflare-worker' },
  assets: { ok: hasAssetsBinding(env), probe: 'binding-only' },
  neural: neuralConfigurationStatus(env),
  authentication: { ok: null, status: 'not-probed', reason: 'No public authentication probe is configured.' },
  ai: { ok: null, executed: false, status: 'not-probed', reason: 'AI provider calls are excluded from this infrastructure probe.' },
  chains: { ok: null, status: 'not-probed', reason: 'This probe contacts no Ethereum, BNB Smart Chain or Solana RPC.' },
});

const neonRuntimeVerificationResponse = async (
  request: Request,
  env: CloudflareEnv,
  checks: Record<string, unknown>,
  neonCountReader: NeonOperationalCountReader,
): Promise<Response> => {
  const binding = env.HYPERDRIVE;
  if (!binding?.connectionString) {
    checks.database = { ok: false, status: 'not-configured', code: 'NEON_HYPERDRIVE_NOT_CONFIGURED' };
    return runtimeVerificationHttpResponse(request, { ok: false, status: 'degraded', generatedAt: new Date().toISOString(), checks }, 503);
  }
  try {
    const startedAt = Date.now();
    const counts = await neonCountReader(binding);
    checks.database = {
      ok: true,
      source: 'neon-hyperdrive',
      probe: 'fixed-operational-exact-count-query',
      latencyMs: Date.now() - startedAt,
      connectionRegistryRows: counts.connection_registry,
    };
    return runtimeVerificationHttpResponse(request, { ok: true, status: 'verified-for-probed-dependencies', generatedAt: new Date().toISOString(), checks }, 200);
  } catch {
    checks.database = { ok: false, status: 'unavailable', code: 'NEON_PROBE_FAILED' };
    return runtimeVerificationHttpResponse(request, { ok: false, status: 'degraded', generatedAt: new Date().toISOString(), checks }, 502);
  }
};

const supabaseRuntimeVerificationResponse = async (
  request: Request,
  env: CloudflareEnv,
  checks: Record<string, unknown>,
): Promise<Response> => {
  const config = supabaseConfig(env);
  if (!config) {
    checks.database = { ok: false, status: 'not-configured', code: 'SUPABASE_NOT_CONFIGURED' };
    return runtimeVerificationHttpResponse(request, { ok: false, status: 'degraded', generatedAt: new Date().toISOString(), checks }, 503);
  }
  try {
    const startedAt = Date.now();
    const count = await supabaseTableCount(config, 'connection_registry');
    checks.database = { ok: true, source: 'supabase-postgrest', probe: 'exact-count-query', latencyMs: Date.now() - startedAt, connectionRegistryRows: count };
    return runtimeVerificationHttpResponse(request, { ok: true, status: 'verified-for-probed-dependencies', generatedAt: new Date().toISOString(), checks }, 200);
  } catch {
    checks.database = { ok: false, status: 'unavailable', code: 'SUPABASE_PROBE_FAILED' };
    return runtimeVerificationHttpResponse(request, { ok: false, status: 'degraded', generatedAt: new Date().toISOString(), checks }, 502);
  }
};

export const runtimeVerificationResponse = (
  request: Request,
  env: CloudflareEnv,
  neonCountReader: NeonOperationalCountReader = readNeonOperationalCounts,
): Promise<Response> => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Promise.resolve(Response.json({ ok: false, error: 'Method not allowed' }, {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    }));
  }

  const provider = selectedDatabaseProvider(env);
  const checks = runtimeVerificationChecks(env);
  if (!hasAssetsBinding(env)) {
    checks.database = { ok: null, status: 'not-probed' };
    return Promise.resolve(runtimeVerificationHttpResponse(request, {
      ok: false, status: 'degraded', generatedAt: new Date().toISOString(), checks,
    }, 503));
  }
  if (provider === 'neon') return neonRuntimeVerificationResponse(request, env, checks, neonCountReader);
  if (provider === 'supabase') return supabaseRuntimeVerificationResponse(request, env, checks);

  checks.database = { ok: false, status: 'invalid-provider', code: 'DATABASE_PROVIDER_INVALID' };
  return Promise.resolve(runtimeVerificationHttpResponse(request, { ok: false, status: 'degraded', generatedAt: new Date().toISOString(), checks }, 503));
};


const neuralOrigin = resolveHttpsOrigin;

const MAX_NEURAL_TASK_BODY_BYTES = 65_536;

class NeuralRequestBodyTooLargeError extends Error {}
class NeuralRequestBodyInvalidError extends Error {}

const readBoundedNeuralRequestBody = async (request: Request): Promise<ArrayBuffer> => {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) throw new NeuralRequestBodyInvalidError();
    const parsedLength = Number(declaredLength);
    if (!Number.isSafeInteger(parsedLength)) throw new NeuralRequestBodyInvalidError();
    if (parsedLength > MAX_NEURAL_TASK_BODY_BYTES) throw new NeuralRequestBodyTooLargeError();
  }

  const reader = request.body?.getReader();
  if (!reader) return new ArrayBuffer(0);

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_NEURAL_TASK_BODY_BYTES) {
        // Do not await stream cancellation: a cloned request body can remain pending
        // while its tee'd sibling is still active, which would stall the 413 response.
        reader.cancel().catch(() => undefined);
        throw new NeuralRequestBodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
};

const isJsonContentType = (value: string): boolean => {
  const mediaType = value.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json' ||
    (mediaType.startsWith('application/') && mediaType.endsWith('+json'));
};

export type NeuralAdapterRoute = {
  readonly upstreamPath: string;
  readonly methods: readonly string[];
};

/**
 * Single source of truth for the public Neural adapter boundary.
 * The OpenAPI contract in docs/architecture/openapi/glorifier-neural-adapter.openapi.json
 * must describe exactly these paths and methods; the drift test
 * src/lib/governance/neural-openapi-adapter-drift.test.ts fails the build otherwise.
 */
export const NEURAL_ADAPTER_ROUTE_TABLE: Readonly<Record<string, NeuralAdapterRoute>> = {
  '/api/neural/health': { upstreamPath: '/health', methods: ['GET', 'HEAD'] },
  '/api/neural/ready': { upstreamPath: '/ready', methods: ['GET', 'HEAD'] },
  '/api/neural/v1/tasks': { upstreamPath: '/v1/tasks', methods: ['POST'] },
};

const neuralRouteImplementation = async (request: Request, pathname: string, env: CloudflareEnv, correlationId: string): Promise<Response> => {
  const route = NEURAL_ADAPTER_ROUTE_TABLE[pathname];
  if (!route) return Response.json({ ok: false, code: 'NEURAL_ROUTE_NOT_FOUND' }, { status: 404, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  if (!route.methods.includes(request.method)) return Response.json({ ok: false, code: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: { Allow: route.methods.join(', '), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  let internalServiceAuthenticated = false;
  let callerAuthorization = '';
  if (pathname === '/api/neural/v1/tasks') {
    const internalServiceToken = env.GLORIFIER_INTERNAL_SERVICE_TOKEN?.trim() || '';
    const internalServiceHeaderPresent = request.headers.has('x-glorifier-internal-token');
    internalServiceAuthenticated = isWorkerInternalService(request, env);
    callerAuthorization = request.headers.get('authorization')?.trim() || '';
    const hasCallerBearer = /^Bearer\s+\S+$/i.test(callerAuthorization);

    if (internalServiceHeaderPresent && !internalServiceToken) {
      return Response.json({ ok: false, code: 'NEURAL_INTERNAL_SERVICE_TOKEN_NOT_CONFIGURED' }, {
        status: 503,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }
    if ((internalServiceHeaderPresent && !internalServiceAuthenticated) ||
        (!internalServiceAuthenticated && !hasCallerBearer)) {
      return Response.json({ ok: false, code: 'INTERNAL_SERVICE_AUTHENTICATION_REQUIRED' }, {
        status: 401,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'WWW-Authenticate': 'Bearer realm="GLORIFIER internal service"',
        },
      });
    }
  }

  // Readiness may contact the selected provider to enumerate models. Keep that outbound
  // probe disabled unless the control plane explicitly permits external data egress.
  if (pathname === '/api/neural/ready' && !explicitlyEnabled(env.GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS)) {
    return Response.json({ ok: false, status: 'unavailable', code: 'NEURAL_EXTERNAL_EGRESS_DISABLED' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  let taskBody: ArrayBuffer | undefined;
  if (pathname === '/api/neural/v1/tasks') {
    if (!explicitlyEnabled(env.GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS)) {
      return Response.json({ ok: false, status: 'unavailable', code: 'NEURAL_EXTERNAL_EGRESS_DISABLED' }, {
        status: 503,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }
    if (!isJsonContentType(request.headers.get('content-type') || '')) {
      return Response.json({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' }, {
        status: 415,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }

    try {
      taskBody = await readBoundedNeuralRequestBody(request);
    } catch (error) {
      if (error instanceof NeuralRequestBodyTooLargeError) {
        return Response.json({ ok: false, code: 'REQUEST_BODY_TOO_LARGE', maxBytes: MAX_NEURAL_TASK_BODY_BYTES }, {
          status: 413,
          headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        });
      }
      return Response.json({ ok: false, code: 'INVALID_REQUEST_BODY' }, {
        status: 400,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }

    let taskPayload: unknown;
    try {
      taskPayload = JSON.parse(new TextDecoder().decode(taskBody));
    } catch {
      return Response.json({ ok: false, code: 'INVALID_JSON_BODY' }, {
        status: 400,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }

    // A trusted internal caller may submit only an approval-gated, read-only
    // diagnostic while inference and paid inference are disabled. NEURAL's own
    // orchestration policy must return policy:approval-required; this allowance
    // never authorizes execution and is not available to public SDK bearers.
    const taskRecord = taskPayload && typeof taskPayload === 'object' && !Array.isArray(taskPayload)
      ? taskPayload as Record<string, unknown>
      : undefined;
    const approvalOnlyInternalTask = internalServiceAuthenticated &&
      taskRecord?.require_approval === true &&
      taskRecord.action_class === 'read_only';

    if (!approvalOnlyInternalTask && !explicitlyEnabled(env.GLORIFIER_ENABLE_INFERENCE)) {
      return Response.json({ ok: false, status: 'forbidden', code: 'NEURAL_INFERENCE_DISABLED' }, {
        status: 403,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }
    if (!approvalOnlyInternalTask && !explicitlyEnabled(env.GLORIFIER_PAID_INFERENCE_AUTHORIZED)) {
      return Response.json({ ok: false, status: 'forbidden', code: 'NEURAL_PAID_INFERENCE_NOT_AUTHORIZED' }, {
        status: 403,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }
  }
  const origin = neuralOrigin(env.GLORIFIER_NEURAL_ORIGIN);
  if (!origin) return Response.json({ ok: false, status: 'unavailable', code: configured(env.GLORIFIER_NEURAL_ORIGIN) ? 'NEURAL_ORIGIN_INVALID' : 'NEURAL_ORIGIN_NOT_CONFIGURED' }, { status: 503, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  if (!configured(env.GLORIFIER_NEURAL_ALLOWED_HOSTS)) {
    return Response.json({ ok: false, status: 'unavailable', code: 'NEURAL_EGRESS_ALLOWLIST_NOT_CONFIGURED' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  if (!originHostAllowlisted(origin, env.GLORIFIER_NEURAL_ALLOWED_HOSTS)) {
    return Response.json({ ok: false, status: 'unavailable', code: 'NEURAL_ORIGIN_NOT_ALLOWLISTED' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }

  const headers = new Headers();
  headers.set('x-correlation-id', correlationId);
  const accept = request.headers.get('accept');
  if (accept) headers.set('accept', accept);
  if (pathname === '/api/neural/v1/tasks') headers.set('content-type', request.headers.get('content-type') || 'application/json');
  if (pathname === '/api/neural/v1/tasks') {
    if (internalServiceAuthenticated) {
      // The inbound internal-service identity is only for GLORIFIER ingress.
      // NEURAL's public task API deliberately accepts GLORIFIER_API_TOKEN only.
      // Never reuse the internal-service token or forward an unrelated caller bearer.
      const neuralApiToken = configured(env.GLORIFIER_API_TOKEN);
      if (!neuralApiToken) {
        return Response.json({ ok: false, status: 'unavailable', code: 'NEURAL_API_TOKEN_NOT_CONFIGURED' }, {
          status: 503,
          headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        });
      }
      headers.set('authorization', `Bearer ${neuralApiToken}`);
    } else {
      // Preserve the established SDK bearer path. NEURAL validates this caller token
      // against GLORIFIER_API_TOKEN; the proxy does not treat its presence as proof.
      headers.set('authorization', callerAuthorization);
    }
  }
  const init: RequestInit = { method: request.method, headers, redirect: 'manual', signal: AbortSignal.timeout(8000) };
  if (request.method === 'POST' && taskBody !== undefined) {
    init.body = taskBody;
  }
  const neuralService = env.GLORIFIER_NEURAL;
  if (!neuralService || typeof neuralService.fetch !== 'function') {
    return Response.json({ ok: false, status: 'unavailable', code: 'NEURAL_SERVICE_BINDING_NOT_CONFIGURED' }, {
      status: 503,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }

  try {
    const upstream = await neuralService.fetch(new Request(new URL(route.upstreamPath, origin), init));
    const responseHeaders = new Headers();
    const upstreamType = upstream.headers.get('content-type');
    if (upstreamType) responseHeaders.set('content-type', upstreamType);
    responseHeaders.set('Cache-Control', 'no-store');
    responseHeaders.set('X-Content-Type-Options', 'nosniff');
    return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return Response.json({ ok: false, status: 'unavailable', code: 'NEURAL_UPSTREAM_UNAVAILABLE' }, { status: 502, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  }
};


const CORRELATION_ID_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const neuralRoute = async (request: Request, pathname: string, env: CloudflareEnv): Promise<Response> => {
  const candidate = (request.headers.get('x-correlation-id') || '').trim();
  const correlationId = CORRELATION_ID_UUID.test(candidate) ? candidate : crypto.randomUUID();
  const upstreamResponse = await neuralRouteImplementation(request, pathname, env, correlationId);
  const responseHeaders = new Headers(upstreamResponse.headers);
  responseHeaders.set('X-Correlation-ID', correlationId);
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
};

const isBackendPath = (pathname: string): boolean =>
  /^\/(?:api|auth)(?:\/|$)/.test(pathname);

function normalizeBearerAuthorization(value: string | null): string | null {
  const header = value?.trim() || '';
  if (!header || header.length > 8192) return null;

  const separator = header.indexOf(' ');
  if (separator <= 0 || header.slice(0, separator).toLowerCase() !== 'bearer') return null;

  const token = header.slice(separator + 1).trim();
  if (!token) return null;
  for (const character of token) {
    const code = character.codePointAt(0) ?? -1;
    if (code <= 0x20 || code === 0x7f) return null;
  }
  return `Bearer ${token}`;
}



const apiError = (message: string, code: string, status = 502): Response =>
  Response.json(
    { ok: false, status: 'unavailable', error: message, code },
    {
      status,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );

const isApiPath = (pathname: string): boolean =>
  /^\/api(?:\/|$)/.test(pathname);

const looksLikeStaticAsset = (pathname: string): boolean =>
  /\.(?:m?js|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf|json|webmanifest)$/i.test(pathname);

const createUpstreamRequest = (request: Request, incomingUrl: URL, backendOrigin: string): Request => {
  if (!isBackendPath(incomingUrl.pathname) || !incomingUrl.pathname.startsWith('/') || incomingUrl.pathname.startsWith('//')) {
    throw new Error('The incoming path is not an approved backend route.');
  }
  const upstreamUrl = new URL(backendOrigin);
  upstreamUrl.pathname = incomingUrl.pathname;
  upstreamUrl.search = incomingUrl.search;
  upstreamUrl.hash = '';
  if (upstreamUrl.origin !== backendOrigin) {
    throw new Error('The upstream request target escaped the configured backend origin.');
  }
  const requestHeaders = new Headers(request.headers);
  requestHeaders.delete('host');
  requestHeaders.delete('content-length');
  requestHeaders.set('x-forwarded-host', incomingUrl.host);
  requestHeaders.set('x-forwarded-proto', incomingUrl.protocol.slice(0, -1));

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const requestInit: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers: requestHeaders,
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  };
  if (hasBody && request.body) {
    requestInit.body = request.body;
    requestInit.duplex = 'half';
  }
  return new Request(upstreamUrl, requestInit);
};

const rewriteBackendRedirect = (
  headers: Headers,
  incomingUrl: URL,
  backendOrigin: string,
  rawRedirectAllowlist?: string,
): boolean => {
  const location = headers.get('location');
  if (!location) return true;

  try {
    const redirectUrl = new URL(location, backendOrigin);
    if (redirectUrl.username || redirectUrl.password) return false;

    if (redirectUrl.origin === backendOrigin) {
      // This is the only same-origin backend redirect callback currently implemented
      // in the application router. Do not bounce callers to arbitrary internal paths.
      if (redirectUrl.pathname !== '/auth/broker/callback') return false;

      const allowedQueryKeys = new Set(['state', 'code', 'error', 'error_description', 'iss', 'session_state']);
      const safeQuery = new URLSearchParams();
      const seenKeys = new Set<string>();
      for (const [key, value] of redirectUrl.searchParams) {
        if (!allowedQueryKeys.has(key)) continue;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        safeQuery.set(key, value);
      }
      const query = safeQuery.toString();
      const safeLocation = incomingUrl.origin + '/auth/broker/callback' + (query ? `?${query}` : '');
      headers.set('Location', safeLocation);
      return true;
    }

    // Provider/identity redirects are external and must be approved by exact hostname.
    // No wildcard suffixes, credentials, non-HTTPS schemes, or non-default ports.
    if (redirectUrl.protocol !== 'https:' || redirectUrl.port !== '') return false;
    const allowedHosts = configured(rawRedirectAllowlist)
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean);
    if (!allowedHosts.includes(redirectUrl.hostname.toLowerCase())) return false;
    redirectUrl.hash = '';
    headers.set('Location', redirectUrl.toString());
    return true;
  } catch {
    return false;
  }
};

const workerNativeReadOnlyJson = (
  request: Request,
  buildBody: () => unknown,
): Response => {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json({ ok: false, error: 'Method not allowed' }, {
      status: 405,
      headers: { ...headers, Allow: 'GET, HEAD' },
    });
  }
  return request.method === 'HEAD'
    ? new Response(null, { status: 200, headers })
    : Response.json(buildBody(), { headers });
};

const isAsciiHex = (value: string, expectedLength: number): boolean => {
  if (value.length !== expectedLength) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index) ?? -1;
    const isDigit = code >= 48 && code <= 57;
    const isUpperHex = code >= 65 && code <= 70;
    const isLowerHex = code >= 97 && code <= 102;
    if (!isDigit && !isUpperHex && !isLowerHex) return false;
  }
  return true;
};

const isAsciiDecimal = (value: string, maxLength: number): boolean => {
  if (value.length < 1 || value.length > maxLength) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index) ?? -1;
    if (code < 48 || code > 57) return false;
  }
  return true;
};

const isCloudflareWorkerVersionId = (value: string): boolean => {
  if (value.length !== 36) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (index === 8 || index === 13 || index === 18 || index === 23) {
      if (value.charAt(index) !== '-') return false;
    } else {
      const code = value.codePointAt(index) ?? -1;
      const isDigit = code >= 48 && code <= 57;
      const isUpperHex = code >= 65 && code <= 70;
      const isLowerHex = code >= 97 && code <= 102;
      if (!isDigit && !isUpperHex && !isLowerHex) return false;
    }
  }
  return true;
};

const releaseProvenanceResponse = (request: Request, env: CloudflareEnv): Response => {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json({ ok: false, error: 'Method not allowed' }, {
      status: 405,
      headers: { ...headers, Allow: 'GET, HEAD' },
    });
  }

  const commit = configured(env.GLORIFIER_RELEASE_COMMIT);
  const ref = configured(env.GLORIFIER_RELEASE_REF);
  const runId = configured(env.GLORIFIER_RELEASE_RUN_ID);
  const metadata = env.CF_VERSION_METADATA;
  const versionId = configured(metadata?.id);
  const versionTimestamp = configured(metadata?.timestamp);
  const validTimestamp = versionTimestamp !== '' && Number.isFinite(Date.parse(versionTimestamp));

  if (!isAsciiHex(commit, 40) ||
      ref !== 'refs/heads/main' ||
      !isAsciiDecimal(runId, 20) ||
      !isCloudflareWorkerVersionId(versionId) ||
      !validTimestamp) {
    return Response.json({
      ok: false,
      status: 'source-provenance-unavailable',
      code: 'RELEASE_PROVENANCE_NOT_CONFIGURED',
    }, { status: 503, headers });
  }

  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return Response.json({
    ok: true,
    status: 'source-provenance-verified',
    repository: 'https://github.com/GLORIFIER7/GLORIFIER',
    git: { commit: commit.toLowerCase(), ref, runId },
    worker: {
      versionId,
      versionTag: metadata?.tag ?? null,
      versionTimestamp,
    },
  }, { headers });
};

export default {
  async scheduled(
    _controller: unknown,
    env: CloudflareEnv,
    context: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<void> {
    // This Cron Trigger is intentionally inert until both GLORIFIER and NEURAL
    // attest Workers Free, the exact free-only model, and the independent opt-ins.
    context.waitUntil(
      runCloudflareAutopilotCycle(env)
        .then((result) => {
          console.log('[AutopilotScheduled] cycle', {
            status: result.status,
            reason: result.reason ?? null,
            missionId: result.missionId ?? null,
            provider: result.provider ?? null,
          });
        })
        .catch(() => {
          console.warn('[AutopilotScheduled] cycle failed; no automatic retry was scheduled.');
        }),
    );
  },

  async fetch(request: Request, env: CloudflareEnv): Promise<Response> {
    const incomingUrl = new URL(request.url);

    // Public A2A discovery is served directly by the Worker. The Agent Card
    // contains only the supported protocol surface and never depends on a legacy
    // backend route being available.
    if (incomingUrl.pathname === A2A_AGENT_CARD_PATH || incomingUrl.pathname === A2A_AGENT_CARD_JWKS_PATH) {
      // Signed only when the owner has provisioned A2A_AGENT_CARD_SIGNING_JWK.
      return serveAgentCardDiscovery(request, buildA2AAgentCard(incomingUrl.origin) as unknown as Record<string, unknown>,
        incomingUrl.origin, env.A2A_AGENT_CARD_SIGNING_JWK);
    }

    if (incomingUrl.pathname === A2A_OAUTH_METADATA_PATH) {
      // Edge discovery stays fail-closed until backend issuer/readiness is verified.
      return Response.json({ error: 'temporarily_unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }

    if (stripTrailingSlashes(incomingUrl.pathname) === GITHUB_MCP_PATH) {
      return githubMcpRoute(request, env.MCP_RATE_LIMITER, env.GITHUB_MCP_READ_TOKEN);
    }

    if (stripTrailingSlashes(incomingUrl.pathname) === A2A_JSONRPC_PATH) {
      // Canonicalize the accepted trailing-slash form before route matching.
      incomingUrl.pathname = A2A_JSONRPC_PATH;
      const errorResponse = (
        status: number,
        code: number,
        message: string,
        additionalHeaders: Record<string, string> = {},
      ) => Response.json({ jsonrpc: '2.0', id: null, error: { code, message } }, {
        status,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          ...additionalHeaders,
        },
      });
      if (request.method !== 'POST') {
        return errorResponse(405, -32600, 'A2A JSON-RPC endpoint accepts POST only.', { Allow: 'POST' });
      }
      const normalizedAuthorization = normalizeBearerAuthorization(request.headers.get('authorization'));
      if (!normalizedAuthorization) {
        return errorResponse(401, -32600, 'Authentication is required.', { 'WWW-Authenticate': 'Bearer' });
      }
      const a2aMediaType = (request.headers.get('content-type') ?? '')
        .split(';', 1)[0]
        .trim()
        .toLowerCase();
      if (a2aMediaType !== 'application/json' && a2aMediaType !== 'application/a2a+json') {
        return errorResponse(415, -32005, 'Content-Type must be application/a2a+json or application/json.');
      }
      let body: ArrayBuffer;
      try {
        body = await readBoundedNeuralRequestBody(request.clone());
      } catch (error) {
        if (error instanceof NeuralRequestBodyTooLargeError) {
          return errorResponse(413, -32602, 'A2A request body exceeds 65,536 bytes.');
        }
        return errorResponse(400, -32600, 'Invalid A2A request body.');
      }
      try {
        JSON.parse(new TextDecoder().decode(body));
      } catch {
        return errorResponse(400, -32700, 'Parse error: request body must be valid JSON.');
      }
      const headers = new Headers({
        Authorization: normalizedAuthorization,
        // The Express backend parser accepts both the legacy JSON media type
        // and the A2A 1.0.1 preferred JSON media type.
        'Content-Type': a2aMediaType,
        Accept: 'application/a2a+json, application/json',
        'X-Correlation-ID': crypto.randomUUID(),
      });
      const a2aVersion = request.headers.get('A2A-Version');
      if (a2aVersion) headers.set('A2A-Version', a2aVersion);
      // Forward only the auth token and protocol headers. Cookies and unrelated
      // caller headers are intentionally not carried into the backend service.
      const canonicalA2AUrl = new URL(request.url);
      canonicalA2AUrl.pathname = A2A_JSONRPC_PATH;
      request = new Request(canonicalA2AUrl, { method: 'POST', headers, body });
    }


    const openSeaAccountCollectionsMatch = incomingUrl.pathname.match(/^\/api\/opensea\/accounts\/([^/]+)\/collections$/);
    if (openSeaAccountCollectionsMatch) {
      const identifier = decodeOpenSeaAccountIdentifier(openSeaAccountCollectionsMatch[1]);
      if (identifier === null) {
        const invalidIdentifier = Response.json({ ok: false, code: 'INVALID_OPENSEA_ACCOUNT_IDENTIFIER' }, {
          status: 400,
          headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        });
        return openSeaResponseForRequest(request, invalidIdentifier);
      }
      return openSeaResponseForRequest(request, await openSeaAccountCollectionsResponse(request, identifier, env));
    }

    const openSeaCollectionPrefix = '/api/opensea/collections/';
    if (incomingUrl.pathname.startsWith(openSeaCollectionPrefix)) {
      const slug = incomingUrl.pathname.slice(openSeaCollectionPrefix.length);
      if (!slug || slug.includes('/')) {
        return Response.json({ ok: false, code: 'INVALID_COLLECTION_SLUG' }, { status: 400, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
      }
    }
    // Account routes must precede the collection adapter so they remain reachable.
    const openSeaAccountsPrefix = '/api/opensea/accounts/';
    if (incomingUrl.pathname.startsWith(openSeaAccountsPrefix)) {
      const segments = incomingUrl.pathname.slice(openSeaAccountsPrefix.length).split('/');
      let identifier: string;
      try {
        if (segments[0] === 'resolve' && segments.length === 2) {
          identifier = decodeURIComponent(segments[1]);
          return openSeaResponseForRequest(request, await openSeaAccountResolveResponse(request, identifier, env));
        }
        if (segments.length === 2 && segments[1] === 'collections') {
          identifier = decodeURIComponent(segments[0]);
          return openSeaResponseForRequest(request, await openSeaAccountCollectionsResponse(request, identifier, env));
        }
      } catch {
        return openSeaResponseForRequest(request, Response.json({ ok: false, code: 'INVALID_OPENSEA_ACCOUNT_IDENTIFIER' }, {
          status: 400,
          headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        }));
      }
      return openSeaResponseForRequest(request, Response.json({ ok: false, code: 'OPENSEA_ACCOUNT_ROUTE_NOT_FOUND' }, {
        status: 404,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      }));
    }

    // The generic adapter owns collection reads and its health probe. Account routes
    // above are deliberately handled first so they cannot be swallowed by this matcher.
    if (incomingUrl.pathname === '/api/opensea' || incomingUrl.pathname.startsWith('/api/opensea/')) {
      return openSeaWorkerRoute(request, incomingUrl.pathname, env);
    }

    if (incomingUrl.pathname.startsWith('/api/neural/')) {
      return neuralRoute(request, incomingUrl.pathname, env);
    }

    // User-scoped app state and session checks are native Worker routes. They do
    // not fall back to Railway or another legacy backend when identity or Neon
    // configuration is missing.
    if (incomingUrl.pathname === '/api/app-state' || incomingUrl.pathname === '/api/auth/session') {
      return handleWorkerAppStateRequest(request, incomingUrl.pathname, env);
    }

    // Durable Autopilot mission intake and requester-scoped reads are native Worker routes.
    // Planning/execution remains explicitly disabled until the orchestrator runtime is ported.
    if (
      incomingUrl.pathname === '/api/autopilot/status' ||
      incomingUrl.pathname === '/api/autopilot/missions' ||
      incomingUrl.pathname.startsWith('/api/autopilot/missions/')
    ) {
      // Close-out is still proxied. Advertise it only when the same egress checks below permit it.
      const origin = resolveBackendOrigin(env.GLORIFIER_BACKEND_ORIGIN);
      const closeoutProxyReady = origin !== null && originHostAllowlisted(origin, env.GLORIFIER_BACKEND_ALLOWED_HOSTS);
      const response = await handleAutopilotWorkerRequest(request, incomingUrl.pathname, env, undefined, closeoutProxyReady);
      if (response) return response;
    }

    // Public build provenance is safe to expose for this public repository. It is
    // deliberately unavailable unless the protected production workflow injects the
    // exact main-branch SHA and Cloudflare supplies the deployed version metadata.
    if (incomingUrl.pathname === '/api/build-info') {
      return releaseProvenanceResponse(request, env);
    }

    // Runtime-only health check: intentionally does not imply backend, auth, or DB health.
    if (incomingUrl.pathname === '/api/health') {
      return healthResponse(request.method, env);
    }

    // Readiness is Worker-native: probe only the configured authoritative database
    // and report unprobed dependencies explicitly. Never require or implicitly proxy
    // to the retired legacy backend for this endpoint.
    if (incomingUrl.pathname === '/api/health/ready') {
      return runtimeVerificationResponse(request, env);
    }

    // Integration and data-truth read models are Worker-native. They expose
    // configuration metadata only; credentials are never serialized and
    // configuration is never promoted to verified status.
    if (incomingUrl.pathname === '/api/integrations') {
      return workerNativeReadOnlyJson(request, () => ({
        ok: true,
        generatedAt: new Date().toISOString(),
        policy: {
          secretsExposed: false,
          privateCredentialsReturned: false,
          coreInfrastructureIndependentOfGoogleCloud: null,
          privateRuntimeConfigurationIsNotExposed: true,
        },
        integrations: buildWorkerIntegrationRegistry(),
      }));
    }

    if (incomingUrl.pathname === '/api/data-status') {
      return workerNativeReadOnlyJson(request, () => buildWorkerIntegrationDataStatus());
    }

    if (incomingUrl.pathname === '/api/reports/summary') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return supabaseUnavailable('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
      const response = await reportsSummaryResponse(env);
      return request.method === 'HEAD' ? new Response(null, { status: response.status, headers: response.headers }) : response;
    }

    if (incomingUrl.pathname === '/api/runtime-verification') return runtimeVerificationResponse(request, env);

    // First Worker-native API route: identity configuration is read only from
    // Cloudflare environment bindings and never depends on the legacy backend.
    if (request.method === 'GET' && incomingUrl.pathname === '/api/identity') {
      return identityResponse(env);
    }

    // The business model is a static, evidence-labelled contract; serve it from the Worker
    // without depending on the unavailable legacy API runtime or a database connection.
    if (request.method === 'GET' && incomingUrl.pathname === '/api/business-model') {
      return Response.json({ ok: true, model: getBusinessModel() }, {
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }

    // Deterministic governance and architecture read models are served natively.
    // These routes are intentionally read-only and do not depend on a backend, database,
    // provider credential, or client-supplied authority.
    if (incomingUrl.pathname === '/api/governance/architecture') {
      return workerNativeReadOnlyJson(request, () => ({
        ok: true,
        version: 'GLORIFIER-ARCH-3.1',
        roleModel: LINUX_PHILOSOPHY_ARCHITECTURE,
        controlPlanes: [
          'human-authority', 'ai-ceo', 'geas-governance', 'agent-control', 'provider-control',
          'compute-control', 'tool-integration', 'evidence-truth', 'cryptographic-provenance', 'economic-control', 'reliability-security',
        ],
        trustLayer: {
          databaseAuthority: 'Neon is the canonical database target; production Worker cutover is not verified.',
          externalBlockchainAnchoring: 'optional',
          privateDataOnChain: false,
        },
        principles: getGeasPolicy().principles,
      }));
    }

    if (incomingUrl.pathname === '/api/governance/policy') {
      return workerNativeReadOnlyJson(request, () => ({ ok: true, policy: getGeasPolicy() }));
    }

    if (incomingUrl.pathname === '/api/architecture/permanent-stack') {
      return workerNativeReadOnlyJson(request, () => {
        const stack = getPermanentGlorifierStack();
        return { ok: true, stack, validation: validatePermanentStack(stack) };
      });
    }

    if (incomingUrl.pathname === '/api/governance/geas/reconciliation/manifest') {
      return workerNativeReadOnlyJson(request, () => {
        const manifest = getGeasArchitectureManifest();
        return { ok: true, manifest, validation: validateGeasArchitectureManifest(manifest) };
      });
    }

    if (incomingUrl.pathname === '/api/governance/geas/reconciliation/degraded-modes') {
      return workerNativeReadOnlyJson(request, () => ({ ok: true, contracts: getGeasDegradedModeContracts() }));
    }

    if (incomingUrl.pathname === '/api/assets/verification/policy') {
      return workerNativeReadOnlyJson(request, () => ({ ok: true, policy: getAssetVerificationPolicy() }));
    }

    if (incomingUrl.pathname === '/api/assets/verification/crypto/policy') {
      return workerNativeReadOnlyJson(request, () => ({ ok: true, policy: getCryptographicAssetVerificationPolicy() }));
    }

    if (incomingUrl.pathname === '/api/business-intelligence/architecture') {
      return workerNativeReadOnlyJson(request, () => ({
        ok: true,
        architecture: {
          version: 'GBIS-2.0',
          identity: 'Continuous business intelligence operating system for evidence-backed decision support.',
          sourceFamilies: [
            'public-web','market-and-industry','competitor','customer-and-product',
            'sales-and-marketing','finance-and-revenue','technology-and-ai','cloud-and-infrastructure',
            'cybersecurity','regulatory-and-policy','intellectual-property','open-source',
            'ecosystem-and-partners','marketplace','iot-and-edge','research-and-academia',
          ],
          intelligenceDomains: [
            'market-intelligence','competitive-intelligence','customer-intelligence','product-intelligence',
            'sales-intelligence','marketing-intelligence','operations-intelligence','financial-intelligence',
            'pricing-intelligence','supply-chain-intelligence','risk-intelligence','workforce-intelligence',
            'technology-intelligence','cloud-intelligence','cybersecurity-intelligence','data-intelligence',
            'regulatory-intelligence','ip-intelligence','asset-intelligence','iot-intelligence',
            'ecosystem-intelligence','partner-intelligence','marketplace-intelligence','revenue-intelligence',
            'scenario-intelligence','early-warning','opportunity-intelligence',
          ],
          pipeline: [
            'Discover source','Ingest observation','Normalize data','Validate quality','Resolve entity',
            'Apply business semantics','Calculate metric','Detect signal','Explain driver','Generate scenario',
            'Assess opportunity','Check evidence','Govern action','Measure outcome','Feed GEAS improvement',
          ],
          runtimeEndpoints: {
            status: '/api/business-intelligence/status',
            advisory: '/api/business-intelligence/advisory',
          },
          layers: [
            'source systems',
            'ingestion and connectors',
            'data foundation and lineage',
            'semantic business layer',
            'intelligence and analytics',
            'AI orchestration and specialist scientists',
            'opportunity and monetization evidence',
            'governance, security and compliance',
            'human decision and authorized execution',
            'outcome verification and economic truth',
          ],
          principles: [
            'provider-neutral orchestration',
            'evidence provenance',
            'semantic consistency',
            'security and privacy by design',
            'estimated value is not verified revenue',
            'human authority for consequential actions',
            'measurable verified outcomes',
          ],
          sourceOfTruth: {
            revenue: 'Neon/PostgreSQL canonical target; production route cutover pending verification.',
            verification: 'Evidence-backed outcome records',
            orchestration: 'GLORIFIER provider-neutral AI layer',
          },
        },
      }));
    }

    // Backend endpoints must never fall through to the SPA's index.html.
    if (!isBackendPath(incomingUrl.pathname)) {
      const assetResponse = await env.ASSETS.fetch(request);
      const contentType = assetResponse.headers.get('content-type')?.toLowerCase() || '';
      if (looksLikeStaticAsset(incomingUrl.pathname) && contentType.includes('text/html')) {
        return new Response('Static asset not found. The SPA shell was not substituted for the missing asset.', {
          status: 404,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
      return assetResponse;
    }

    const configuredBackendOrigin = configured(env.GLORIFIER_BACKEND_ORIGIN);
    if (!configuredBackendOrigin) {
      return apiError(
        'No backend origin is configured. This route is not yet Worker-native; refusing to use a legacy provider implicitly.',
        'BACKEND_ORIGIN_NOT_CONFIGURED',
        503,
      );
    }
    const backendOrigin = resolveBackendOrigin(configuredBackendOrigin);
    if (!backendOrigin) {
      return apiError(
        'GLORIFIER_BACKEND_ORIGIN must be a valid HTTPS origin without credentials, path, query, or fragment.',
        'BACKEND_ORIGIN_INVALID',
      );
    }
    if (!configured(env.GLORIFIER_BACKEND_ALLOWED_HOSTS)) {
      return apiError(
        'A reviewed exact-host allowlist must be configured before this Worker can contact the backend.',
        'BACKEND_EGRESS_ALLOWLIST_NOT_CONFIGURED',
      );
    }
    if (!originHostAllowlisted(backendOrigin, env.GLORIFIER_BACKEND_ALLOWED_HOSTS)) {
      return apiError(
        'The configured backend host is not present in GLORIFIER_BACKEND_ALLOWED_HOSTS.',
        'BACKEND_ORIGIN_NOT_ALLOWLISTED',
      );
    }

    try {
      const upstreamResponse = await fetch(createUpstreamRequest(request, incomingUrl, backendOrigin));
      const upstreamContentType = upstreamResponse.headers.get('content-type')?.toLowerCase() || '';
      if (isApiPath(incomingUrl.pathname) && upstreamContentType.includes('text/html')) {
        return apiError(
          'The backend returned HTML for an API request. Routing is not valid for this endpoint; no successful API result was assumed.',
          'API_HTML_RESPONSE',
        );
      }
      const responseHeaders = new Headers(upstreamResponse.headers);
      responseHeaders.set('Cache-Control', 'no-store');
      responseHeaders.set('X-Content-Type-Options', 'nosniff');
      const isRedirectResponse = [301, 302, 303, 307, 308].includes(upstreamResponse.status);
      if (isRedirectResponse && !rewriteBackendRedirect(responseHeaders, incomingUrl, backendOrigin, env.GLORIFIER_BACKEND_REDIRECT_ALLOWED_HOSTS)) {
        return apiError(
          'The backend redirect target is not approved by the Worker redirect policy.',
          'BACKEND_REDIRECT_NOT_ALLOWED',
        );
      }

      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      });
    } catch {
      return apiError(
        'The GLORIFIER backend could not be reached from this Worker. No successful result was assumed.',
        'UPSTREAM_UNAVAILABLE',
      );
    }
  },
};
