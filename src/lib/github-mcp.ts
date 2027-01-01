/**
 * Stateless, read-only MCP Streamable HTTP endpoint for the public GLORIFIER repository.
 *
 * This server exposes no GitHub write operations. It uses anonymous public API access by default and
 * supports an optional, least-privilege read token supplied only by the Worker secret binding.
 * Every upstream request is pinned to api.github.com and the single public repository below.
 */

export const GITHUB_MCP_PATH = '/mcp' as const;

const OWNER = 'GLORIFIER7';
const REPOSITORY = 'GLORIFIER';
const API_ROOT = 'https://api.github.com';
const PROTOCOL_VERSION = '2025-03-26';
const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const MODERN_PROTOCOL_VERSION = '2026-07-28' as const;
const MODERN_PROTOCOL_VERSIONS = [MODERN_PROTOCOL_VERSION] as const;
const SUPPORTED_PROTOCOL_VERSIONS = [...MODERN_PROTOCOL_VERSIONS, ...LEGACY_PROTOCOL_VERSIONS] as const;
const REQUEST_PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_INFO_META_KEY = 'io.modelcontextprotocol/serverInfo';
const SERVER_INFO = { name: 'GLORIFIER GitHub Read-Only', version: '1.1.0' } as const;
const SERVER_DISCOVERY_INSTRUCTIONS =
  'Stateless, read-only access to the public GLORIFIER7/GLORIFIER repository. Four GitHub read tools are exposed. No write, merge, deployment, secret, or credential tools are available.';
// Only the 2025-03-26 revision defines JSON-RPC batching, and it requires
// servers to accept batches. 2025-06-18 removed batching.
const BATCH_PROTOCOL_VERSION = '2025-03-26';
const MAX_BATCH_MESSAGES = 10;
const MAX_REQUEST_BYTES = 65_536;
const MAX_UPSTREAM_BYTES = 1_000_000;
const USER_AGENT = 'GLORIFIER-GitHub-MCP-ReadOnly';

type JsonRecord = Record<string, unknown>;
type JsonRpcId = string | number | null;
export type GithubMcpRateLimiter = {
  limit(input: { key: string }): Promise<{ success: boolean }>;
};
// Test-only extension point for the loopback conformance harness
// (scripts/mcp-local-conformance-server.mjs). The deployed Worker never passes
// fixtures, so the public catalog, quota and upstream paths are unchanged when
// this is absent. Fixtures never reach api.github.com or the rate limiter.
// A fixture call sees only the multi-round input the client sent; fixtures
// own the integrity of any requestState they issue.
export type McpFixtureCallContext = {
  readonly modern: boolean;
  readonly inputResponses?: JsonRecord;
  readonly requestState?: string;
  readonly clientCapabilities: JsonRecord;
};
// Content blocks complete the call. The other outcomes are protocol answers
// the route maps itself: an InputRequiredResult, a -32021 missing-capability
// error or a -32602 invalid-params error.
export type McpFixtureOutcome =
  | JsonRecord[]
  | { readonly inputRequired: { readonly inputRequests?: JsonRecord; readonly requestState?: string } }
  | { readonly missingCapabilities: JsonRecord }
  | { readonly invalidParams: string };
export type McpConformanceFixtures = {
  readonly tools?: ReadonlyArray<{
    readonly definition: { readonly name: string; readonly description: string; readonly inputSchema: JsonRecord };
    readonly call: (context: McpFixtureCallContext) => Promise<McpFixtureOutcome>;
  }>;
  readonly resources?: ReadonlyArray<{
    readonly resource: JsonRecord & { readonly uri: string };
    readonly contents: () => JsonRecord;
  }>;
  readonly resourceTemplates?: ReadonlyArray<{
    readonly template: JsonRecord & { readonly uriTemplate: string };
    readonly read: (uri: string) => JsonRecord | null;
  }>;
  readonly prompts?: ReadonlyArray<{
    readonly prompt: JsonRecord & { readonly name: string };
    readonly get: (args: JsonRecord, context: McpFixtureCallContext) => McpFixtureOutcome | null;
  }>;
  readonly complete?: (ref: JsonRecord, argument: { name: string; value: string }) => string[] | null;
};
type McpMessage = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
};

type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: JsonRecord; required?: string[]; additionalProperties: false };
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    openWorldHint: true;
  };
};

const annotations = {
  readOnlyHint: true as const,
  destructiveHint: false as const,
  openWorldHint: true as const,
};

const tools: ToolDefinition[] = [
  {
    name: 'github_get_repository',
    description: 'Read metadata for the public GLORIFIER7/GLORIFIER repository, optionally with public interoperability media.',
    inputSchema: { type: 'object', properties: {
      public_context: { type: 'string', enum: ['image', 'audio', 'embedded', 'mixed'],
        description: 'Optional MCP content blocks accompanying repository metadata. Audio is a reference tone, not speech.' },
    }, additionalProperties: false },
    annotations,
  },
  {
    name: 'github_list_open_pull_requests',
    description: 'List pull requests in the public GLORIFIER repository. This operation is read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Pull request state; defaults to open.' },
        per_page: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum number of pull requests to return; defaults to 10.' },
      },
      additionalProperties: false,
    },
    annotations,
  },
  {
    name: 'github_list_workflow_runs',
    description: 'List recent GitHub Actions workflow runs for the public GLORIFIER repository. This operation is read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        per_page: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum number of workflow runs to return; defaults to 10.' },
      },
      additionalProperties: false,
    },
    annotations,
  },
  {
    name: 'github_read_file',
    description: 'Read a text file from the public GLORIFIER repository at a branch, tag, or commit. This operation is read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 200, description: 'Repository-relative file path.' },
        ref: { type: 'string', minLength: 1, maxLength: 128, description: 'Branch, tag, or commit; defaults to main.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations,
  },
];

const jsonResponse = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response =>
  Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });

const rpcError = (id: JsonRpcId, code: number, message: string, status = 200): Response =>
  jsonResponse({ jsonrpc: '2.0', id, error: { code, message } }, status);

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// MCP request IDs must be strings or integers; null is reserved for error responses.
const isJsonRpcId = (value: unknown): value is Exclude<JsonRpcId, null> =>
  typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));

const isValidOrigin = (request: Request): boolean => {
  try {
    const requestUrl = new URL(request.url);
    const hostHeader = request.headers.get('host');
    if (hostHeader !== null) {
      if (!hostHeader || /[\s\\/?#@%,]/u.test(hostHeader)) return false;
      // The HTTP authority must agree with the URL Cloudflare routed. Otherwise
      // an attacker can pair a hostile Host and Origin and make both compare
      // equal while rebinding the endpoint's authority.
      const headerUrl = new URL(`${requestUrl.protocol}//${hostHeader}`);
      if (headerUrl.username || headerUrl.password || headerUrl.pathname !== '/' ||
          headerUrl.search || headerUrl.hash || headerUrl.host !== requestUrl.host) {
        return false;
      }
    }

    const origin = request.headers.get('origin');
    if (origin === null) return true;
    // Origin is a serialized origin, not a navigable URL. Reject syntax
    // that URL normalization would otherwise silently discard or decode.
    if (!/^https?:\/\/[^\s\\/?#@%,]+$/u.test(origin)) return false;
    const parsedOrigin = new URL(origin);
    return !parsedOrigin.username && !parsedOrigin.password &&
      parsedOrigin.origin === requestUrl.origin;
  } catch {
    return false;
  }
};

const parseContentLength = (value: string): number | null => {
  if (value.length === 0 || value.length > 16 || !/^\d{1,16}$/.test(value)) return null;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : null;
};

const validateRequestSize = (request: Request): Response | null => {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    const parsedLength = parseContentLength(declaredLength);
    if (parsedLength === null) {
      return rpcError(null, -32600, 'Invalid Content-Length.', 400);
    }
    if (parsedLength > MAX_REQUEST_BYTES) {
      return rpcError(null, -32600, 'MCP request body exceeds 65,536 bytes.', 413);
    }
  }
  return null;
};

class McpRequestBodyTooLargeError extends Error {
  constructor() {
    super('MCP request body exceeds 65,536 bytes.');
    this.name = 'McpRequestBodyTooLargeError';
  }
}

type StreamChunks = { chunks: Uint8Array[]; totalBytes: number };

const readStreamChunks = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maximumBytes: number,
  overflowError: Error,
): Promise<StreamChunks> => {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    const chunk = next.value;
    if (!chunk) continue;
    totalBytes += chunk.byteLength;
    if (totalBytes > maximumBytes) throw overflowError;
    chunks.push(chunk);
  }
  return { chunks, totalBytes };
};

const combineStreamChunks = ({ chunks, totalBytes }: StreamChunks): Uint8Array => {
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const readBoundedStreamBytes = async (
  body: ReadableStream<Uint8Array> | null,
  maximumBytes: number,
  overflowError: Error,
): Promise<Uint8Array> => {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  try {
    const chunks = await readStreamChunks(reader, maximumBytes, overflowError);
    return combineStreamChunks(chunks);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
};

const decodeUtf8 = (bytes: Uint8Array, errorMessage: string): string => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(errorMessage);
  }
};

const readBoundedRequestText = async (request: Request): Promise<string> => {
  const bytes = await readBoundedStreamBytes(
    request.body,
    MAX_REQUEST_BYTES,
    new McpRequestBodyTooLargeError(),
  );
  return decodeUtf8(bytes, 'MCP request body must be valid UTF-8.');
};

const cancelResponseBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort cleanup for an upstream body that will not be consumed.
  }
};

const hasOversizedContentLength = (response: Response, maximumBytes: number): boolean => {
  const value = response.headers.get('content-length');
  if (value === null) return false;
  const parsedLength = parseContentLength(value);
  return parsedLength === null || parsedLength > maximumBytes;
};

const readBoundedResponseText = async (response: Response): Promise<string> => {
  if (hasOversizedContentLength(response, MAX_UPSTREAM_BYTES)) {
    await cancelResponseBody(response);
    throw new Error('GitHub API response exceeded the configured size limit.');
  }
  const bytes = await readBoundedStreamBytes(
    response.body,
    MAX_UPSTREAM_BYTES,
    new Error('GitHub API response exceeded the configured size limit.'),
  );
  return decodeUtf8(bytes, 'GitHub API returned invalid UTF-8.');
};

const createGithubApiUrl = (pathname: string, query?: URLSearchParams): URL => {
  const url = new URL(pathname, API_ROOT);
  const trustedOrigin = url.protocol === 'https:' && url.origin === API_ROOT && !url.username && !url.password;
  if (!trustedOrigin) throw new Error('Blocked GitHub API URL outside the trusted HTTPS origin.');
  if (query) url.search = query.toString();
  return url;
};

const isTrustedGithubApiUrl = (url: URL): boolean =>
  url.protocol === 'https:'
  && url.origin === API_ROOT
  && url.hostname === 'api.github.com'
  && !url.username
  && !url.password;

const fetchGithubApi = (url: URL, readToken?: string, signal?: AbortSignal): Promise<Response> => {
  if (!isTrustedGithubApiUrl(url)) {
    throw new Error('Blocked GitHub API request outside the trusted HTTPS origin.');
  }
  // Copy only path/query onto a fresh URL rooted at the immutable API origin.
  // Caller-controlled input can therefore never select the fetch destination host.
  const requestUrl = new URL(API_ROOT);
  requestUrl.pathname = url.pathname;
  requestUrl.search = url.search;
  if (!isTrustedGithubApiUrl(requestUrl)) {
    throw new Error('Blocked GitHub API request outside the trusted HTTPS origin.');
  }
  const requestHeaders = new Headers({
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
  });
  const normalizedToken = readToken?.trim();
  if (normalizedToken) requestHeaders.set('Authorization', `Bearer ${normalizedToken}`);
  // Do not start an upstream request if a modern client disconnected during admission.
  if (signal?.aborted) throw new Error('MCP request was cancelled.');
  return fetch(requestUrl.href, {
    method: 'GET',
    headers: requestHeaders,
    redirect: 'manual',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
  });
};

const assertGithubApiSuccess = async (response: Response): Promise<Response> => {
  if (response.ok) return response;
  await cancelResponseBody(response);
  throw new Error(`GitHub API request failed with HTTP ${response.status}.`);
};

const parseGithubJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('GitHub API returned invalid JSON.');
  }
};

const readGithubJson = async (pathname: string, query?: URLSearchParams, readToken?: string, signal?: AbortSignal): Promise<unknown> => {
  const url = createGithubApiUrl(pathname, query);
  const response = await fetchGithubApi(url, readToken, signal);
  const successfulResponse = await assertGithubApiSuccess(response);
  const body = await readBoundedResponseText(successfulResponse);
  return parseGithubJson(body);
};

const isSafeRepositoryPathSegment = (segment: string): boolean =>
  segment.length > 0 && segment !== '.' && segment !== '..';

const isValidRepositoryPath = (path: string): boolean =>
  path.length > 0
  && path.length <= 200
  && !path.startsWith('/')
  && !path.includes('\\')
  && !path.includes('\0')
  && path.split('/').every(isSafeRepositoryPathSegment);

const repositoryPathSegments = (path: string): string[] => {
  if (!isValidRepositoryPath(path)) throw new Error('Invalid repository-relative file path.');
  return path.split('/');
};

const assertValidGitReference = (ref: string): void => {
  if (!ref || ref.length > 128 || !/^[A-Za-z0-9._/-]+$/.test(ref) || ref.includes('..')) {
    throw new Error('Invalid Git reference.');
  }
};

const decodeBase64 = (value: string): Uint8Array => {
  try {
    const binary = atob(value);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new Error('GitHub file content was not valid Base64.');
  }
};

const decodeGithubTextFile = (data: JsonRecord): string => {
  if (typeof data.content !== 'string' || data.encoding !== 'base64') {
    throw new Error('The requested path is not a supported text file.');
  }
  const compact = data.content.replace(/\s/g, '');
  if (compact.length > Math.ceil(MAX_UPSTREAM_BYTES * 4 / 3)) {
    throw new Error('GitHub file exceeded the configured size limit.');
  }
  const bytes = decodeBase64(compact);
  return decodeUtf8(bytes, 'GitHub file content was not valid UTF-8.');
};

const readGithubFile = async (path: string, ref: string, readToken?: string, signal?: AbortSignal): Promise<{ path: string; ref: string; content: string }> => {
  repositoryPathSegments(path);
  assertValidGitReference(ref);
  const encodedPath = encodeURIComponent(path).replaceAll('%2F', '/');
  const data = await readGithubJson(`/repos/${OWNER}/${REPOSITORY}/contents/${encodedPath}`, new URLSearchParams({ ref }), readToken, signal);
  if (!isRecord(data)) throw new Error('The requested path is not a supported text file.');
  return { path, ref, content: decodeGithubTextFile(data) };
};

const getRepositoryTool = (readToken?: string, signal?: AbortSignal): Promise<unknown> =>
  readGithubJson(`/repos/${OWNER}/${REPOSITORY}`, undefined, readToken, signal);

const isValidPerPage = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 20;

const listPullRequestsTool = (input: JsonRecord, readToken?: string, signal?: AbortSignal): Promise<unknown> => {
  const state = (input.state === undefined ? 'open' : input.state) as string;
  const perPage = (input.per_page === undefined ? 10 : input.per_page) as number;
  return readGithubJson(`/repos/${OWNER}/${REPOSITORY}/pulls`, new URLSearchParams({
    state,
    per_page: String(perPage),
  }), readToken, signal);
};

const listWorkflowRunsTool = (input: JsonRecord, readToken?: string, signal?: AbortSignal): Promise<unknown> => {
  const perPage = (input.per_page === undefined ? 10 : input.per_page) as number;
  return readGithubJson(`/repos/${OWNER}/${REPOSITORY}/actions/runs`, new URLSearchParams({ per_page: String(perPage) }), readToken, signal);
};

const readFileTool = (input: JsonRecord, readToken?: string, signal?: AbortSignal): Promise<unknown> => {
  const path = input.path as string;
  const ref = (input.ref === undefined ? 'main' : input.ref) as string;
  return readGithubFile(path, ref, readToken, signal);
};

const getToolArgumentError = (name: string, input: JsonRecord): string | null => {
  switch (name) {
    case 'github_get_repository':
      if (Object.hasOwn(input, 'public_context') &&
          !['image', 'audio', 'embedded', 'mixed'].some(mode => mode === input.public_context)) {
        return 'public_context must be image, audio, embedded, or mixed.';
      }
      return null;
    case 'github_list_open_pull_requests': {
      const state = input.state === undefined ? 'open' : input.state;
      if (state !== 'open' && state !== 'closed' && state !== 'all') {
        return 'state must be open, closed, or all.';
      }
      const perPage = input.per_page === undefined ? 10 : input.per_page;
      if (!isValidPerPage(perPage)) {
        return 'per_page must be an integer between 1 and 20.';
      }
      return null;
    }
    case 'github_list_workflow_runs': {
      const perPage = input.per_page === undefined ? 10 : input.per_page;
      if (!isValidPerPage(perPage)) {
        return 'per_page must be an integer between 1 and 20.';
      }
      return null;
    }
    case 'github_read_file': {
      if (typeof input.path !== 'string') return 'path is required and must be a string.';
      const ref = input.ref === undefined ? 'main' : input.ref;
      if (typeof ref !== 'string') return 'ref must be a string.';
      try {
        repositoryPathSegments(input.path);
        assertValidGitReference(ref);
      } catch (error) {
        return error instanceof Error ? error.message : 'Invalid repository path or Git reference.';
      }
      return null;
    }
    default:
      return 'Unknown or unsupported GitHub tool. This MCP server exposes read-only tools only.';
  }
};

const validateToolArguments = (name: string, args: unknown = {}): { input: JsonRecord } | { error: string } => {
  if (!isRecord(args)) return { error: 'Tool arguments must be an object.' };
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool && Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key))) {
    return { error: 'Tool arguments contain an unsupported property.' };
  }
  const error = getToolArgumentError(name, args);
  return error ? { error } : { input: args };
};

const callTool = (name: string, args: unknown, readToken?: string, signal?: AbortSignal): Promise<unknown> => {
  const validated = validateToolArguments(name, args);
  if ('error' in validated) throw new Error(validated.error);
  const { input } = validated;
  switch (name) {
    case 'github_get_repository':
      return getRepositoryTool(readToken, signal);
    case 'github_list_open_pull_requests':
      return listPullRequestsTool(input, readToken, signal);
    case 'github_list_workflow_runs':
      return listWorkflowRunsTool(input, readToken, signal);
    case 'github_read_file':
      return readFileTool(input, readToken, signal);
    default:
      throw new Error('Unknown or unsupported GitHub tool. This MCP server exposes read-only tools only.');
  }
};


export type GithubReadToolName =
  | 'github_get_repository'
  | 'github_list_open_pull_requests'
  | 'github_list_workflow_runs'
  | 'github_read_file';

const AUTOPILOT_READ_TOOL_NAMES = new Set<GithubReadToolName>([
  'github_get_repository',
  'github_list_open_pull_requests',
  'github_list_workflow_runs',
  'github_read_file',
]);

/**
 * Internal server-side entry point for the existing fixed, public-repository
 * GitHub read adapter. It intentionally exposes no write-capable operation.
 */
export async function executeGithubReadTool(
  name: string,
  args: unknown,
  readToken?: string,
): Promise<unknown> {
  if (!AUTOPILOT_READ_TOOL_NAMES.has(name as GithubReadToolName)) {
    throw new Error('Unknown or unsupported GitHub tool. This adapter exposes read-only operations only.');
  }
  // The internal Autopilot adapter returns raw data, not MCP content blocks.
  if (isRecord(args) && Object.hasOwn(args, 'public_context')) {
    throw new Error('public_context is available only through the MCP protocol.');
  }
  return callTool(name, args, readToken);
}

const resultText = (value: unknown): string => typeof value === 'string' ? value : String(JSON.stringify(value));

const emptyNotificationResponse = (): Response =>
  new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } });

const handleInitialize = (id: JsonRpcId, paramsValue: unknown): Response => {
  const params = isRecord(paramsValue) ? paramsValue : {};
  const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION;
  const protocolVersion = (LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : PROTOCOL_VERSION;
  return jsonResponse({
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion,
      capabilities: { tools: { listChanged: false }, resources: {}, prompts: {}, completions: {} },
      serverInfo: SERVER_INFO,
      instructions: SERVER_DISCOVERY_INSTRUCTIONS,
    },
  });
};

const modernServerMetadata = (): JsonRecord => ({
  [SERVER_INFO_META_KEY]: SERVER_INFO,
});

const modernCompleteResult = (value: JsonRecord): JsonRecord => ({
  ...value,
  resultType: 'complete',
  _meta: modernServerMetadata(),
});

// Public, static context only. Resource identifiers are never dereferenced as
// network URLs or filesystem paths; tool schemas come from the same catalog.
const MCP_SCOPE_RESOURCE = {
  uri: 'glorifier://mcp/scope',
  name: 'MCP access scope',
  description: 'Public description of the GLORIFIER MCP authorization boundary.',
  mimeType: 'text/plain',
} as const;
// Bounded public assets: no user-controlled URLs, file reads, or inference.
// Icon: 64px PNG rasterization of plugins/glorifier-universal-interoperability/assets/icon.svg
// Git blob c9f07f10087906ca6b50f84a1d6d66d8f92da499 (not the official NFT artwork).
const MCP_ICON_PNG = [
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAABmJLR0QA/wD/AP+gvaeTAAAF+UlEQVR4nO2bb0wTZxzHv8/T1jYw',
  'J7RIUcDNoEHCCBgGrIIsZpsb7oUmZmYEhG0ke2GyTWMcbMuSabLMzUz2J/HVdE4xbCEuZjqXmJA5hHSoRImrSuZwE1FBWgSUFdre',
  'sxdyUHq99q7X3g3k867PPc8939+3z/Pcc8+vJQhBYknVEsphPaPsZTA8CSANQHyoNppDyBAY+wcElwlHvncO/fsLHE3jotWDFZqL',
  'KtKgoztBUA1AFzOx6tBHCHvX2dpwGAALvCgwwLK6cgPjyGEAj6mhTjUYafYyw6Zh+36Xf/E0A8wlle+Akb0AqKri1OMydPqXXC3f',
  '9vAFkwZMfPNHMXuD5+libnfRYEfTEDARrLmoIm1i2M/24AEgk5hM+/kPDwM26HZhts350Gy0rKpaDwAksaRqCWGsGzN/tZfLVZeh',
  'J4dSjm3Aoxc8AKwwe9LWUEZQprUS7aCbKAOWaS1DO1ghJUCK1jI0g5An9Ihw9U9NtkCvC710eH0+9PY7I7m9Ov0wtkAvtw0hBAc+',
  'fhtrbXmS6recd6Dmw68x6h6T1U+cyYhvdr2FZwuyJdU/Zb+INz74CowJtvshkb3xSTYnSA4eAEqfzsah3dsQZzJKbhNnMuLQ7m2S',
  'gweAtbY8JJsTJNfnkW3APIP8J6YtN1OyCXzwttxM2f1Eok32FAhk49ZPcLv/nqCcUoo9O16bDIQ3oaquXnQ6BAve3tmFHXsOguM4',
  'Qf1FyQk4+sV7ivQrNqC3z4WeOwNBr1XV1U8LyJabidaG3fj17CV4fb7pQnQ6rCnMgdUyNYztnV0hDeOY0BS5KDYgFKPuMYEJVksC',
  'Xi1bHbZtuOCjhew1YNzjC/k5EN6Eu64hyX3cdQ1JCl6ulmDIHgH9rns4Zb+ItbY8nLJfRL9LOP8DGXWPoaXDgY0vrAIAXO/tQ9uF',
  'K9PqFK/MwtJUKwCgpcMh6ZuPREsgsg1gjOH197+E1ZKIPueg5HY+39R8PXfpT9R+/t206/W1NZMG+NeNhRZ/Ij4AibTDWKBEy6Nw',
  'AhSSOQO0FqA1cwZoLUBrYroTFIUQ5Bc/hyXLswAAN65dAUjQLF3MUd0ADwcMWlbixVdKJ8uy8gox6BmBhwMMKo/JqBhgMs7DlvJ1',
  'sFoWiNbJz3549PjHAIHXMF9w3WuYD8cAh7xkhvzsZfh0e7XovfqcQ9jXeBLuMdGkr2SiYsCW8nXYXr1eUt1bD8SH+q0HBHlgyEhP',
  'QUZ6+KPKvQePSdYoxtwiGI2b7Gs8CQAhp4AtdwUy0lOwOJ7h7+Hgo2Bx/MPzvL967sDeeVX0XvwUiAZRMcA9Nh52ONbX1iAjPQVP',
  'JTGcvTEiWAf0nhFkJ8UBADoc1wQvS7FC9aeAgQKJzgtoOHN92mOwsmQpDLRYbTka7QMYQ0dbMzramieLKotrNJHyyC+CcwZoLUBr',
  '5gzQWoDWRGyA1ZIYTR2KUKJFUXZYTkZWp5vyuiBnueBlpyBnedC6sdDij2wD/LPDfEY23KlsnMmI0vypTO/SVOvkEXgwSvOzEWcy',
  'hs0NRKIlEMXZ4XAZWT7hudAs/p4QyELzAknZZLlaghHTnWCwbG+f856k5KiUbHI0UGxAqtUMSoQDKTA9DoRPeAYaxpsQKj2uFGIu',
  '3ixr1UhPScLvjXtkdyQ126vkBxLPlO8QTdWLoTg7LAU5qW4+m2zv7JLdTyTaZBvAZ2Sl8ts5h+x5zJvQct4huU2k2WHZU4BnVvxM',
  'DoB+4j820p9REygN7H/SzzAFYz3h681ablEA7Vqr0JBuCg5NWqvQCsbYCeoy9jQDkP/Mmfl4iY8dpzh92ksoq9Najfqw/a72Izcp',
  'ADjPNBwD8KPGitRkmFLsBPw2QjqDuxqA9J3HzIVjBJUDZxpuA34G3D3ddB86fRmAy5pJiz0cYWTrYOvh43yBIEn3uK3GrKfjPwB4',
  'XlVpsWeYEVIx2HrohH+hWK6aWEo2VzKGzzDz/1LjBcMBqmMf8cPen9C/S8l/05BkGi3jCCkHQxGARQBMMRIaLe4DuAmgmxHyM/H4',
  'fnK1H7kpVvk/7CBoLVdkC9YAAAAASUVORK5CYII=',
].join('');
// Original 100ms, 400Hz PCM reference tone for client playback verification; not speech.
const MCP_REFERENCE_WAV = [
  'UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAgICBgYKCgoODfHx8e3t6enp5eYiIiImJioqKi4t0',
  'dHRzc3JycnFxkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQ',
  'kJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQ',
  'kJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBw',
  'cHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBw',
  'cHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQ',
  'kJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQ',
  'kJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBw',
  'cHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBw',
  'cHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQ',
  'kJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwj4+Ojo6NjYyMjHV1dnZ2d3d4eHiH',
  'h4aGhoWFhISEfX1+fn5/f4CAgA==',
].join('');
const MCP_ICON_RESOURCE = {
  uri: 'glorifier://mcp/media/interoperability-icon.png',
  name: 'GLORIFIER interoperability icon',
  description: 'Public interoperability plugin icon, rasterized at 64 pixels.',
  mimeType: 'image/png',
} as const;
const MCP_AUDIO_RESOURCE = {
  uri: 'glorifier://mcp/media/reference-tone.wav',
  name: 'PCM audio reference tone',
  description: '100 ms 400 Hz reference tone for client audio decoding; not speech.',
  mimeType: 'audio/wav',
} as const;
const iconContents = () => ({ uri: MCP_ICON_RESOURCE.uri, mimeType: MCP_ICON_RESOURCE.mimeType, blob: MCP_ICON_PNG });
const audioContents = () => ({ uri: MCP_AUDIO_RESOURCE.uri, mimeType: MCP_AUDIO_RESOURCE.mimeType, blob: MCP_REFERENCE_WAV });
const scopeContents = () => ({ uri: MCP_SCOPE_RESOURCE.uri, mimeType: MCP_SCOPE_RESOURCE.mimeType, text: SERVER_DISCOVERY_INSTRUCTIONS });
const iconContent = () => ({ type: 'image', mimeType: MCP_ICON_RESOURCE.mimeType, data: MCP_ICON_PNG });
const audioContent = () => ({ type: 'audio', mimeType: MCP_AUDIO_RESOURCE.mimeType, data: MCP_REFERENCE_WAV });
const embeddedContext = () => ({ type: 'resource', resource: scopeContents() });
const publicContextContent = (mode: unknown): JsonRecord[] => {
  switch (mode) {
    case 'image': return [iconContent()];
    case 'audio': return [audioContent()];
    case 'embedded': return [embeddedContext(), { type: 'resource', resource: iconContents() }];
    case 'mixed': return [iconContent(), audioContent(), embeddedContext()];
    default: return [];
  }
};
// The same public builders the production catalog uses, for test fixtures.
export const mcpPublicMedia = {
  image: iconContent,
  audio: audioContent,
  pngBase64: MCP_ICON_PNG,
} as const;
const fixtureTool = (fixtures: McpConformanceFixtures | undefined, name: unknown) =>
  typeof name === 'string' ? fixtures?.tools?.find(tool => tool.definition.name === name) : undefined;
// Protocol checks on multi-round input apply before any fixture runs.
const fixtureCallContext = (
  params: JsonRecord, modern: boolean,
): McpFixtureCallContext | { error: string } => {
  if (Object.hasOwn(params, 'inputResponses') && !isRecord(params.inputResponses)) {
    return { error: 'Invalid input responses.' };
  }
  if (Object.hasOwn(params, 'requestState') && typeof params.requestState !== 'string') {
    return { error: 'Invalid request state.' };
  }
  const metadata = isRecord(params._meta) ? params._meta : {};
  const capabilities = metadata['io.modelcontextprotocol/clientCapabilities'];
  return {
    modern,
    ...(isRecord(params.inputResponses) ? { inputResponses: params.inputResponses } : {}),
    ...(typeof params.requestState === 'string' ? { requestState: params.requestState } : {}),
    clientCapabilities: isRecord(capabilities) ? capabilities : {},
  };
};
// Maps a non-content fixture outcome to its protocol answer, or returns null
// when the outcome is content. InputRequiredResult exists only in 2026-07-28.
const fixtureProtocolResponse = (
  id: JsonRpcId, outcome: McpFixtureOutcome, modern: boolean,
): Response | null => {
  if (Array.isArray(outcome)) return null;
  if ('invalidParams' in outcome) return rpcError(id, -32602, outcome.invalidParams, modern ? 400 : 200);
  if ('missingCapabilities' in outcome) {
    return jsonResponse({ jsonrpc: '2.0', id, error: {
      code: -32021, message: 'Missing required client capability.',
      data: { requiredCapabilities: outcome.missingCapabilities },
    } }, modern ? 400 : 200);
  }
  if (!modern) return rpcError(id, -32602, 'Input requests need protocol 2026-07-28.', 200);
  const { inputRequests, requestState } = outcome.inputRequired;
  return jsonResponse({ jsonrpc: '2.0', id, result: {
    resultType: 'input_required',
    ...(inputRequests ? { inputRequests } : {}),
    ...(requestState !== undefined ? { requestState } : {}),
    _meta: modernServerMetadata(),
  } });
};
const listedTools = (fixtures?: McpConformanceFixtures): JsonRecord[] =>
  fixtures?.tools ? [...tools, ...fixtures.tools.map(tool => ({ ...tool.definition }))] : tools;
const MCP_TOOL_SCHEMA_TEMPLATE = 'glorifier://mcp/tools/{name}';
const MCP_TOOL_SCHEMA_PREFIX = 'glorifier://mcp/tools/';
// resultType, _meta server details and cache hints exist only in 2026-07-28, and
// that revision reports a refused request with HTTP 400. Earlier revisions get
// the plain result, and a JSON-RPC error in an HTTP 200 answer.
const protocolResult = (id: JsonRpcId, value: JsonRecord, modern: boolean): Response =>
  jsonResponse({ jsonrpc: '2.0', id, result: modern ? modernCompleteResult(value) : value });
const invalidParams = (id: JsonRpcId, message: string, modern: boolean): Response =>
  rpcError(id, -32602, message, modern ? 400 : 200);
const catalogResult = (id: JsonRpcId, value: JsonRecord, modern: boolean): Response =>
  protocolResult(id, modern ? { ...value, ttlMs: 3_600_000, cacheScope: 'public' } : value, modern);

// A single-page catalog never issues a cursor. Returning the first page for
// an unknown cursor can cause duplicate records or an endless client loop.
const listParamsError = (message: McpMessage, id: JsonRpcId, modern: boolean, kind: string): Response | null => {
  const { params } = message;
  if (params === undefined) return null;
  if (!isRecord(params) || (Object.hasOwn(params, '_meta') && !isRecord(params._meta))) {
    return invalidParams(id, `Invalid ${message.method} parameters.`, modern);
  }
  return Object.hasOwn(params, 'cursor') ? invalidParams(id, `Invalid ${kind} cursor.`, modern) : null;
};

const handleToolList = (
  message: McpMessage, id: JsonRpcId, modern: boolean, fixtures?: McpConformanceFixtures,
): Response => listParamsError(message, id, modern, 'tool') ??
  catalogResult(id, { tools: listedTools(fixtures) }, modern);

const handleResource = (
  message: McpMessage, id: JsonRpcId, modern: boolean, fixtures?: McpConformanceFixtures,
): Response => {
  const params = isRecord(message.params) ? message.params : {};
  if (message.method === 'resources/list' || message.method === 'resources/templates/list') {
    const failure = listParamsError(message, id, modern, 'resource');
    if (failure) return failure;
    return message.method === 'resources/list'
      ? catalogResult(id, { resources: [MCP_SCOPE_RESOURCE, MCP_ICON_RESOURCE, MCP_AUDIO_RESOURCE,
          ...(fixtures?.resources ?? []).map(fixture => fixture.resource)] }, modern)
      : catalogResult(id, { resourceTemplates: [{
          uriTemplate: MCP_TOOL_SCHEMA_TEMPLATE,
          name: 'Public tool schema',
          description: 'Read the declared schema of an exposed GLORIFIER GitHub tool by exact name.',
          mimeType: 'application/json',
        }, ...(fixtures?.resourceTemplates ?? []).map(fixture => fixture.template)] }, modern);
  }
  const uri = params.uri;
  if (uri === MCP_SCOPE_RESOURCE.uri) return catalogResult(id, { contents: [scopeContents()] }, modern);
  if (uri === MCP_ICON_RESOURCE.uri) return catalogResult(id, { contents: [iconContents()] }, modern);
  if (uri === MCP_AUDIO_RESOURCE.uri) return catalogResult(id, { contents: [audioContents()] }, modern);
  if (typeof uri === 'string' && uri.startsWith(MCP_TOOL_SCHEMA_PREFIX)) {
    const tool = tools.find(candidate => uri === MCP_TOOL_SCHEMA_PREFIX + candidate.name);
    if (tool) return catalogResult(id, { contents: [{
      uri, mimeType: 'application/json', text: JSON.stringify(tool),
    }] }, modern);
  }
  if (typeof uri === 'string' && fixtures) {
    const resource = fixtures.resources?.find(fixture => fixture.resource.uri === uri);
    if (resource) return catalogResult(id, { contents: [resource.contents()] }, modern);
    for (const template of fixtures.resourceTemplates ?? []) {
      const contents = template.read(uri);
      if (contents) return catalogResult(id, { contents: [contents] }, modern);
    }
  }
  if (typeof uri !== 'string') return invalidParams(id, 'Resource uri is required.', modern);
  // Every revision names the missing resource in error.data.uri. The 2025
  // revisions give it the code -32002, which 2026-07-28 replaced with -32602.
  return jsonResponse({
    jsonrpc: '2.0', id, error: { code: modern ? -32602 : -32002, message: 'Resource not found.', data: { uri } },
  }, modern ? 400 : 200);
};

// Static guidance uses the public tool catalog only. No inference or I/O.
const MCP_SCOPE_PROMPT = 'glorifier_access_scope';
const MCP_TOOL_GUIDE_PROMPT = 'glorifier_tool_guide';
const MCP_MEDIA_PROMPT = 'glorifier_public_media_guide';
const prompts = [
  { name: MCP_SCOPE_PROMPT, description: 'Explain the public MCP authorization boundary.' },
  { name: MCP_TOOL_GUIDE_PROMPT, description: 'Explain how to use one public read-only tool safely.',
    arguments: [{ name: 'name', description: 'Exact public tool name; omit to select using client form elicitation.', required: false }] },
  { name: MCP_MEDIA_PROMPT, description: 'Inspect the public interoperability icon and PCM audio reference tone.' },
];

// Only 2026-07-28 lets a stateless server ask for the missing argument, so an
// older client must send it.
const listedPrompts = (modern: boolean): JsonRecord[] => modern ? prompts : prompts.map(prompt =>
  prompt.name === MCP_TOOL_GUIDE_PROMPT
    ? { ...prompt, arguments: [{ name: 'name', description: 'Exact public tool name.', required: true }] }
    : prompt);

const handlePrompt = (
  message: McpMessage, id: JsonRpcId, modern: boolean, fixtures?: McpConformanceFixtures,
): Response => {
  const params = isRecord(message.params) ? message.params : {};
  if (message.method === 'prompts/list') {
    const failure = listParamsError(message, id, modern, 'prompt');
    if (failure) return failure;
    return catalogResult(id, { prompts: [...listedPrompts(modern), ...(fixtures?.prompts ?? []).map(fixture => fixture.prompt)] }, modern);
  }
  const rawArgs = Object.hasOwn(params, 'arguments') ? params.arguments : {};
  if (!isRecord(rawArgs)) return invalidParams(id, 'Invalid prompt arguments.', modern);
  let args: JsonRecord = rawArgs;
  const prompt = prompts.find(candidate => candidate.name === params.name);
  if (!prompt) {
    const fixture = fixtures?.prompts?.find(candidate => candidate.prompt.name === params.name);
    if (!fixture) return invalidParams(id, 'Prompt not found.', modern);
    const context = fixtureCallContext(params, modern);
    if ('error' in context) return invalidParams(id, context.error, modern);
    const messages = fixture.get(args, context);
    if (!messages) return invalidParams(id, 'Invalid prompt arguments.', modern);
    const protocolResponse = fixtureProtocolResponse(id, messages, modern);
    if (protocolResponse) return protocolResponse;
    return protocolResult(id, { description: fixture.prompt.description, messages }, modern);
  }
  // This prompt selects only already-public static guidance. No continuation
  // state is issued or trusted, no authorization is derived from elicitation,
  // and retrying the same selection has no side effects.
  if (Object.hasOwn(params, 'requestState')) {
    return invalidParams(id, 'Unexpected request state.', modern);
  }
  if (Object.hasOwn(params, 'inputResponses') && !isRecord(params.inputResponses)) {
    return invalidParams(id, 'Invalid input responses.', modern);
  }
  if (modern && prompt.name === MCP_TOOL_GUIDE_PROMPT && Object.keys(args).length === 0) {
    const metadata = isRecord(params._meta) ? params._meta : {};
    const capabilities = metadata['io.modelcontextprotocol/clientCapabilities'];
    const elicitation = isRecord(capabilities) ? capabilities.elicitation : undefined;
    if (!isRecord(elicitation) ||
        !(Object.keys(elicitation).length === 0 || isRecord(elicitation.form))) {
      return jsonResponse({ jsonrpc: '2.0', id, error: {
        code: -32021, message: 'Missing required client capability: form elicitation.',
        data: { requiredCapabilities: { elicitation: { form: {} } } },
      } }, 400);
    }
    const responses = isRecord(params.inputResponses) ? params.inputResponses : {};
    if (!Object.hasOwn(responses, 'tool_selection')) {
      return jsonResponse({ jsonrpc: '2.0', id, result: {
        resultType: 'input_required', _meta: modernServerMetadata(),
        inputRequests: { tool_selection: { method: 'elicitation/create', params: {
          mode: 'form', message: 'Select a public GLORIFIER tool to view its read-only guide.',
          requestedSchema: { type: 'object', properties: {
            name: { type: 'string', enum: tools.map(tool => tool.name) },
          }, required: ['name'] },
        } } },
      } });
    }
    const selection = responses.tool_selection;
    if (!isRecord(selection)) return invalidParams(id, 'Invalid tool selection.', modern);
    if (selection.action === 'decline' || selection.action === 'cancel') {
      return protocolResult(id, {
        description: prompt.description, messages: [{ role: 'user', content: {
          type: 'text', text: 'No public tool was selected. No tool was executed.',
        } }],
      }, modern);
    }
    const content = selection.content;
    if (selection.action !== 'accept' || !isRecord(content) ||
        Object.keys(content).length !== 1 ||
        !tools.some(tool => tool.name === content.name)) {
      return invalidParams(id, 'Invalid tool selection.', modern);
    }
    args = { name: content.name };
  }
  const messages: JsonRecord[] = [];
  if (prompt.name === MCP_SCOPE_PROMPT && Object.keys(args).length === 0) {
    messages.push({ role: 'user', content: { type: 'text', text: SERVER_DISCOVERY_INSTRUCTIONS } });
  } else if (prompt.name === MCP_MEDIA_PROMPT && Object.keys(args).length === 0) {
    messages.push({ role: 'user', content: { type: 'text', text: 'Inspect the public icon and audio reference tone. Report only observed decoding or rendering; do not claim provider inference.' } });
    messages.push({ role: 'user', content: iconContent() });
    messages.push({ role: 'user', content: audioContent() });
  } else if (prompt.name === MCP_TOOL_GUIDE_PROMPT && Object.keys(args).length === 1 && Object.hasOwn(args, 'name')) {
    const selectedName = args.name;
    const tool = tools.find(candidate => candidate.name === selectedName);
    if (!tool) return invalidParams(id, 'Unknown public tool name.', modern);
    messages.push({ role: 'user', content: { type: 'text',
      text: `Explain the read-only use of ${tool.name}, including its declared argument constraints. Do not claim execution or request elevated access.` } });
    messages.push({ role: 'user', content: { type: 'resource', resource: {
      uri: MCP_TOOL_SCHEMA_PREFIX + tool.name, mimeType: 'application/json', text: JSON.stringify(tool),
    } } });
  } else {
    return invalidParams(id, 'Invalid prompt arguments.', modern);
  }
  return protocolResult(id, { description: prompt.description, messages }, modern);
};

const validateCompletionParams = (value: unknown): { prefix: string } | { error: string } => {
  const params = isRecord(value) ? value : {};
  const { ref, argument, context } = params;
  const validRef = isRecord(ref) && (
    (ref.type === 'ref/prompt' && ref.name === MCP_TOOL_GUIDE_PROMPT) ||
    (ref.type === 'ref/resource' && ref.uri === MCP_TOOL_SCHEMA_TEMPLATE)
  );
  if (!validRef || !isRecord(argument) || argument.name !== 'name' ||
      typeof argument.value !== 'string' || argument.value.length > 128) {
    return { error: 'Invalid completion reference or argument.' };
  }
  if (context !== undefined && (!isRecord(context) ||
      (context.arguments !== undefined && (!isRecord(context.arguments) ||
        Object.keys(context.arguments).length !== 0)))) {
    return { error: 'Invalid completion context.' };
  }
  return { prefix: argument.value };
};

const handleCompletion = (
  message: McpMessage, id: JsonRpcId, modern: boolean, fixtures?: McpConformanceFixtures,
): Response => {
  const validated = validateCompletionParams(message.params);
  if ('error' in validated) {
    const params = isRecord(message.params) ? message.params : {};
    const { ref, argument } = params;
    const values = fixtures?.complete && isRecord(ref) && isRecord(argument) &&
      typeof argument.name === 'string' && typeof argument.value === 'string' && argument.value.length <= 128
      ? fixtures.complete(ref, { name: argument.name, value: argument.value })
      : null;
    if (!values) return invalidParams(id, validated.error, modern);
    return protocolResult(id, { completion: { values, total: values.length, hasMore: false } }, modern);
  }
  const values = tools.map(tool => tool.name).filter(name => name.startsWith(validated.prefix))
    .sort((left, right) => left.localeCompare(right, 'en'));
  return protocolResult(id, { completion: { values, total: values.length, hasMore: false } }, modern);
};

const handleServerDiscover = (id: JsonRpcId): Response => jsonResponse({
  jsonrpc: '2.0',
  id,
  result: {
    resultType: 'complete',
    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: { tools: {}, resources: {}, prompts: {}, completions: {} },
    _meta: modernServerMetadata(),
    instructions: SERVER_DISCOVERY_INSTRUCTIONS,
    ttlMs: 3_600_000,
    cacheScope: 'public',
  },
});

const handleToolCall = async (
  id: JsonRpcId,
  paramsValue: unknown,
  modern = false,
  readToken?: string,
  onProgress?: (value: number) => void,
  fixtures?: McpConformanceFixtures,
  signal?: AbortSignal,
): Promise<Response> => {
  const params = isRecord(paramsValue) ? paramsValue : {};
  const respondWithToolResult = (result: JsonRecord): Response => jsonResponse({
    jsonrpc: '2.0',
    id,
    result: modern ? modernCompleteResult(result) : result,
  });
  if (typeof params.name !== 'string') {
    return respondWithToolResult({
      content: [{ type: 'text', text: 'Tool name is required.' }],
      isError: true,
    });
  }
  // A missing catalog entry is a protocol error, not a tool execution failure.
  const fixture = fixtureTool(fixtures, params.name);
  if (!fixture && !tools.some(tool => tool.name === params.name)) {
    return rpcError(id, -32602, 'Unknown public tool name.', modern ? 400 : 200);
  }
  if (fixture && params.arguments !== undefined && !isRecord(params.arguments)) {
    return rpcError(id, -32602, 'Invalid tool arguments.', modern ? 400 : 200);
  }
  const context = fixture ? fixtureCallContext(params, modern) : undefined;
  if (context && 'error' in context) return rpcError(id, -32602, context.error, modern ? 400 : 200);
  try {
    onProgress?.(0);
    let content: JsonRecord[];
    if (fixture) {
      const outcome = await fixture.call(context as McpFixtureCallContext);
      const protocolResponse = fixtureProtocolResponse(id, outcome, modern);
      if (protocolResponse) return protocolResponse;
      content = outcome as JsonRecord[];
      onProgress?.(1);
    } else {
      const result = await callTool(params.name, params.arguments, readToken, signal);
      onProgress?.(1);
      content = [{ type: 'text', text: resultText(result) }];
      if (params.name === 'github_get_repository' && isRecord(params.arguments)) {
        content.push(...publicContextContent(params.arguments.public_context));
      }
    }
    const response = respondWithToolResult({ content });
    onProgress?.(2);
    return response;
  } catch (error) {
    const messageText = signal?.aborted ? 'MCP request was cancelled.'
      : error instanceof Error ? error.message : 'GitHub request failed.';
    return respondWithToolResult({
      content: [{ type: 'text', text: messageText }],
      isError: true,
    });
  }
};

// Progress belongs to the originating HTTP response, never a shared stream.
const progressTokenFor = (request: Request, params: JsonRecord): string | number | undefined => {
  const metadata = isRecord(params._meta) ? params._meta : {};
  const token = metadata.progressToken;
  if (typeof token !== 'string' && !(typeof token === 'number' && Number.isFinite(token))) return undefined;
  const acceptsStream = (request.headers.get('Accept') ?? '').split(',').some(range => {
    const [mediaType, ...parameters] = range.trim().toLowerCase().split(';');
    if (mediaType.trim() !== 'text/event-stream') return false;
    return !parameters.some(parameter => /^\s*q\s*=/.test(parameter) && !(Number(parameter.split('=')[1]) > 0));
  });
  return acceptsStream ? token : undefined;
};

const handleProgressToolCall = (
  request: Request, id: JsonRpcId, paramsValue: unknown, modern: boolean, readToken?: string,
  fixtures?: McpConformanceFixtures,
): Promise<Response> | Response => {
  const params = isRecord(paramsValue) ? paramsValue : {};
  const token = progressTokenFor(request, params);
  const fixture = fixtureTool(fixtures, params.name);
  if (token === undefined || typeof params.name !== 'string' ||
      (fixture ? params.arguments !== undefined && !isRecord(params.arguments)
        : 'error' in validateToolArguments(params.name, params.arguments))) {
    // Modern HTTP disconnect semantics also apply to ordinary JSON responses,
    // not only calls that opt into progress SSE. Legacy reads remain independent.
    return handleToolCall(id, paramsValue, modern, readToken, undefined, fixtures, modern ? request.signal : undefined);
  }
  const encoder = new TextEncoder();
  let cancelled = false;
  // The modern transport treats disconnect as cancellation. Legacy clients
  // may resume after a disconnect; retain their existing execution behavior.
  const cancellation = modern ? new AbortController() : undefined;
  let removeAbortListener = () => {};
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (cancellation) {
        const onAbort = () => {
          if (cancelled) return;
          cancelled = true;
          cancellation.abort();
          controller.close();
        };
        if (request.signal.aborted) {
          onAbort();
          return;
        }
        request.signal.addEventListener('abort', onAbort, { once: true });
        removeAbortListener = () => request.signal.removeEventListener('abort', onAbort);
      }
      const send = (message: unknown) => {
        if (!cancelled) controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`));
      };
      const progress = (value: number) => send({ jsonrpc: '2.0', method: 'notifications/progress',
        params: { progressToken: token, progress: value, total: 2 } });
      try {
        const response = await handleToolCall(id, paramsValue, modern, readToken, progress, fixtures, cancellation?.signal);
        if (!cancelled) send(await response.json());
      } catch (error) {
        if (!cancelled) controller.error(error);
        return;
      } finally {
        removeAbortListener();
      }
      if (!cancelled) controller.close();
    },
    cancel() {
      cancelled = true;
      removeAbortListener();
      cancellation?.abort();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
};

const handleLegacyJsonRpcMethod = (
  request: Request,
  message: McpMessage,
  id: JsonRpcId,
  readToken?: string,
  fixtures?: McpConformanceFixtures,
): Response | Promise<Response> => {
  switch (message.method) {
    case 'initialize':
      return handleInitialize(id, message.params);
    case 'ping':
      return jsonResponse({ jsonrpc: '2.0', id, result: {} });
    case 'tools/list':
      return handleToolList(message, id, false, fixtures);
    case 'tools/call':
      return handleProgressToolCall(request, id, message.params, false, readToken, fixtures);
    case 'resources/list':
    case 'resources/templates/list':
    case 'resources/read':
      return handleResource(message, id, false, fixtures);
    case 'prompts/list':
    case 'prompts/get':
      return handlePrompt(message, id, false, fixtures);
    case 'completion/complete':
      return handleCompletion(message, id, false, fixtures);
    default:
      return rpcError(id, -32601, 'Method not found.');
  }
};

const handleModernJsonRpcMethod = (
  request: Request,
  message: McpMessage,
  id: JsonRpcId,
  readToken?: string,
  fixtures?: McpConformanceFixtures,
): Response | Promise<Response> => {
  switch (message.method) {
    case 'server/discover':
      return handleServerDiscover(id);
    case 'tools/list':
      return handleToolList(message, id, true, fixtures);
    case 'resources/list':
    case 'resources/templates/list':
    case 'resources/read':
      return handleResource(message, id, true, fixtures);
    case 'prompts/list':
    case 'prompts/get':
      return handlePrompt(message, id, true, fixtures);
    case 'completion/complete':
      return handleCompletion(message, id, true, fixtures);
    case 'tools/call':
      return handleProgressToolCall(request, id, message.params, true, readToken, fixtures);
    default:
      // The modern stateless protocol has no initialize handshake or ping.
      return rpcError(id, -32601, 'Method not found.', 404);
  }
};

const unsupportedProtocolVersion = (
  id: JsonRpcId,
  requested: string,
): Response => jsonResponse({
  jsonrpc: '2.0',
  id,
  error: {
    code: -32022,
    message: 'Unsupported protocol version',
    data: {
      // Keep negotiation errors aligned with server/discover: report every
      // protocol revision this endpoint actually accepts.
      supported: [...SUPPORTED_PROTOCOL_VERSIONS],
      requested,
    },
  },
}, 400);

type McpProtocolMode = 'modern' | 'legacy';

const resolveMcpProtocolMode = (
  request: Request,
  message: McpMessage,
  id: JsonRpcId,
): { mode: McpProtocolMode } | { response: Response } => {
  const params = isRecord(message.params) ? message.params : {};
  const metadata = isRecord(params._meta) ? params._meta : {};
  const metadataVersion = typeof metadata[REQUEST_PROTOCOL_VERSION_META_KEY] === 'string'
    ? (metadata[REQUEST_PROTOCOL_VERSION_META_KEY] as string).trim()
    : '';
  const headerVersion = (request.headers.get('MCP-Protocol-Version') ?? '').trim();
  const modernRequested = metadataVersion === MODERN_PROTOCOL_VERSION ||
    headerVersion === MODERN_PROTOCOL_VERSION;

  // The modern request body must declare its protocol version before the
  // transport header can be compared. Missing per-request metadata is invalid
  // params (-32602); a present but absent/mismatched HTTP header is a header
  // mismatch (-32020).
  if (modernRequested) {
    if (!metadataVersion) {
      return {
        response: rpcError(
          id,
          -32602,
          'Invalid params: modern MCP requests must include params._meta.io.modelcontextprotocol/protocolVersion.',
          400,
        ),
      };
    }
    if (!headerVersion) {
      return {
        response: rpcError(
          id,
          -32020,
          'Header mismatch: modern HTTP requests must declare the same protocol version in both params._meta and the MCP-Protocol-Version header.',
          400,
        ),
      };
    }
    if (metadataVersion !== headerVersion) {
      return {
        response: rpcError(
          id,
          -32020,
          'Header mismatch: the per-request protocol version in params._meta must match the MCP-Protocol-Version header.',
          400,
        ),
      };
    }
    return { mode: 'modern' };
  }

  // The body and mirrored transport header must agree before the server
  // negotiates support for the requested revision. Otherwise an unsupported
  // header can be misreported as a version-negotiation failure even though
  // the request is malformed at the transport boundary.
  if (metadataVersion && headerVersion && metadataVersion !== headerVersion) {
    return {
      response: rpcError(
        id,
        -32020,
        'Header mismatch: the per-request protocol version in params._meta must match the MCP-Protocol-Version header.',
        400,
      ),
    };
  }
  const metadataSupported = !metadataVersion ||
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(metadataVersion);
  const headerSupported = !headerVersion ||
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(headerVersion);
  if (!metadataSupported || !headerSupported) {
    return {
      response: unsupportedProtocolVersion(id, !metadataSupported ? metadataVersion : headerVersion),
    };
  }

  return { mode: 'legacy' };
};

const validateModernRequestEnvelope = (
  message: McpMessage,
  id: JsonRpcId,
): Response | null => {
  const params = isRecord(message.params) ? message.params : {};
  const metadata = isRecord(params._meta) ? params._meta : {};
  const capabilities = metadata['io.modelcontextprotocol/clientCapabilities'];
  if (!isRecord(capabilities)) {
    return rpcError(
      id,
      -32602,
      'Invalid params: modern MCP requests must include an object-valued io.modelcontextprotocol/clientCapabilities field in params._meta.',
      400,
    );
  }
  const clientInfo = metadata['io.modelcontextprotocol/clientInfo'];
  if (clientInfo !== undefined &&
      (!isRecord(clientInfo) ||
       typeof clientInfo.name !== 'string' || !clientInfo.name.trim() ||
       typeof clientInfo.version !== 'string' || !clientInfo.version.trim())) {
    return rpcError(id, -32602, 'Invalid params: clientInfo must contain non-empty string name and version fields.', 400);
  }
  return null;
};

const decodeMcpNameHeader = (value: string): string | null => {
  if (value.startsWith('=?base64?') && value.endsWith('?=')) {
    const encoded = value.slice('=?base64?'.length, -2);
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
    try {
      const binary = atob(encoded);
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }
  if (!/^[\x20-\x7E\t]*$/.test(value) || value.trim() !== value) return null;
  return value;
};

const validateModernRoutingHeaders = (
  request: Request,
  message: McpMessage,
  id: JsonRpcId,
): Response | null => {
  const methodHeader = request.headers.get('Mcp-Method');
  if (!methodHeader || methodHeader !== message.method) {
    return rpcError(id, -32020, 'Header mismatch: Mcp-Method must be present and match the JSON-RPC method.', 400);
  }

  const params = isRecord(message.params) ? message.params : {};
  const nameField = message.method === 'tools/call' ? 'name'
    : message.method === 'resources/read' ? 'uri'
    : message.method === 'prompts/get' ? 'name'
    : null;
  if (nameField) {
    const bodyName = params[nameField];
    const headerName = request.headers.get('Mcp-Name');
    const decodedHeaderName = headerName === null ? null : decodeMcpNameHeader(headerName);
    if (typeof bodyName !== 'string' || bodyName.length === 0 ||
        decodedHeaderName === null || decodedHeaderName !== bodyName) {
      return rpcError(id, -32020, 'Header mismatch: Mcp-Name must be present and match the request body name or URI.', 400);
    }
  }
  return null;
};

const handleJsonRpc = (
  request: Request,
  message: McpMessage,
  readToken?: string,
  fixtures?: McpConformanceFixtures,
): Response | Promise<Response> => {
  const hasId = Object.hasOwn(message, 'id');
  if (hasId && !isJsonRpcId(message.id)) {
    return rpcError(null, -32600, 'Invalid JSON-RPC request ID.');
  }
  const id: JsonRpcId = hasId ? message.id as JsonRpcId : null;
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpcError(id, -32600, 'Invalid JSON-RPC request.');
  }
  // JSON-RPC notifications are identified by the absence of an ID.
  if (!hasId) return emptyNotificationResponse();

  const protocolMode = resolveMcpProtocolMode(request, message, id);
  if ('response' in protocolMode) return protocolMode.response;
  if (protocolMode.mode === 'modern') {
    const envelopeFailure = validateModernRequestEnvelope(message, id);
    if (envelopeFailure) return envelopeFailure;
    const headerFailure = validateModernRoutingHeaders(request, message, id);
    if (headerFailure) return headerFailure;
    return handleModernJsonRpcMethod(request, message, id, readToken, fixtures);
  }
  return handleLegacyJsonRpcMethod(request, message, id, readToken, fixtures);
};

const validateMcpRequestHeaders = async (request: Request): Promise<Response | null> => {
  if (!isValidOrigin(request)) return jsonResponse({ error: 'Forbidden origin.' }, 403);
  if (request.method !== 'POST') {
    return new Response(null, {
      status: 405,
      headers: { Allow: 'POST', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  const contentType = (request.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') return rpcError(null, -32600, 'Content-Type must be application/json.', 415);

  const sizeFailure = validateRequestSize(request);
  if (sizeFailure) await request.body?.cancel().catch(() => undefined);
  return sizeFailure;
};

type ParsedMcpMessage = { message: McpMessage } | { response: Response };
type ParsedMcpRequest = ParsedMcpMessage | { batch: ParsedMcpMessage[] };

// JSON.parse has already validated the grammar. Walk delimiters and strings
// only, and recover the final top-level id token without reinterpreting params.
const isExactNumericRequestId = (text: string, value: number): boolean => {
  if (!Number.isSafeInteger(value)) return false;
  let depth = 0;
  let idOffset = -1;
  const colon = /[ \t\r\n]*:[ \t\r\n]*/y;
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gs)) {
    const token = match[0];
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
    else if (depth === 1 && /^"(?:i|\\u0069)(?:d|\\u0064)"$/u.test(token)) {
      colon.lastIndex = match.index + token.length;
      if (colon.test(text)) idOffset = colon.lastIndex;
    }
  }
  if (idOffset < 0) return false;

  const number = /-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?/y;
  number.lastIndex = idOffset;
  const parts = number.exec(text);
  if (!parts) return false;
  const fraction = parts[2] ?? '';
  const digits = parts[1] + fraction;
  if (!/[1-9]/u.test(digits)) return true;

  const places = fraction.length - Number(parts[3] ?? '0');
  if (places <= 0) return true;
  if (places > digits.length) return false;
  for (let i = digits.length - places; i < digits.length; i++) {
    if (digits[i] !== '0') return false;
  }
  return true;
};

const parseMcpMessage = (message: unknown, text: string): ParsedMcpMessage => {
  if (!isRecord(message)) {
    return { response: rpcError(null, -32600, 'Invalid JSON-RPC request.', 400) };
  }
  if (Object.hasOwn(message, 'id') && typeof message.id === 'number' &&
      !isExactNumericRequestId(text, message.id)) {
    return { response: rpcError(null, -32600, 'Invalid JSON-RPC request ID.') };
  }
  return { message: message as McpMessage };
};

// Slice each element out of already-validated array text, so a batched numeric
// ID gets the same exact-literal check as the ID of a single message.
const batchElementTexts = (text: string): string[] => {
  const elements: string[] = [];
  let depth = 0;
  let start = 0;
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],]/gs)) {
    const token = match[0];
    if (token === '{' || token === '[') {
      depth++;
      if (depth === 1) start = match.index + 1;
      continue;
    }
    if (token === '}' || token === ']') depth--;
    if ((token === ',' && depth === 1) || (token === ']' && depth === 0)) {
      elements.push(text.slice(start, match.index));
      start = match.index + 1;
    }
  }
  return elements;
};

const parseMcpBatch = (request: Request, messages: unknown[], text: string): ParsedMcpRequest => {
  // Without a version header the transport's documented default is 2025-03-26.
  const version = (request.headers.get('MCP-Protocol-Version') ?? '').trim() || BATCH_PROTOCOL_VERSION;
  if (version !== BATCH_PROTOCOL_VERSION || messages.length === 0) {
    return { response: rpcError(null, -32600, 'Invalid JSON-RPC request.', 400) };
  }
  if (messages.length > MAX_BATCH_MESSAGES) {
    return { response: rpcError(null, -32600, `JSON-RPC batch exceeds ${MAX_BATCH_MESSAGES} messages.`, 400) };
  }
  const texts = batchElementTexts(text);
  const batch = messages.map((message, index) => parseMcpMessage(message, texts[index]));
  // A valid request or notification cannot declare a different revision than
  // the batch transport. Preserve per-member errors for malformed objects and
  // IDs, and check the whole envelope before quota reservation or dispatch.
  if (batch.some(member => {
    if ('response' in member) return false;
    const { message } = member;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (Object.hasOwn(message, 'id') && !isJsonRpcId(message.id))) return false;
    const params = isRecord(message.params) ? message.params : {};
    const metadata = isRecord(params._meta) ? params._meta : {};
    const declaredVersion = metadata[REQUEST_PROTOCOL_VERSION_META_KEY];
    return typeof declaredVersion === 'string' && declaredVersion.trim() !== '' &&
      declaredVersion.trim() !== BATCH_PROTOCOL_VERSION;
  })) {
    return { response: rpcError(null, -32600, 'Invalid JSON-RPC request.', 400) };
  }
  return { batch };
};

const parseMcpRequest = async (request: Request): Promise<ParsedMcpRequest> => {
  let text: string;
  try {
    text = await readBoundedRequestText(request);
  } catch (error) {
    const response = error instanceof McpRequestBodyTooLargeError
      ? rpcError(null, -32600, 'MCP request body exceeds 65,536 bytes.', 413)
      : rpcError(null, -32700, 'Unable to read a valid UTF-8 request body.', 400);
    return { response };
  }

  try {
    const message: unknown = JSON.parse(text);
    return Array.isArray(message) ? parseMcpBatch(request, message, text) : parseMcpMessage(message, text);
  } catch {
    return { response: rpcError(null, -32700, 'Parse error.', 400) };
  }
};

type RateLimitableMcpToolCall = { id: JsonRpcId; name: GithubReadToolName };

const getRateLimitableMcpToolCall = (
  request: Request,
  message: McpMessage,
): RateLimitableMcpToolCall | null => {
  // Do not reserve upstream quota for malformed JSON-RPC envelopes or IDs.
  if (message.jsonrpc !== '2.0' || message.method !== 'tools/call' ||
      !Object.hasOwn(message, 'id') || !isJsonRpcId(message.id)) return null;

  const id = message.id;
  const protocolMode = resolveMcpProtocolMode(request, message, id);
  if ('response' in protocolMode) return null;

  // Modern MCP routing and envelope checks must complete before quota is
  // reserved. handleJsonRpc repeats these pure validations before dispatch.
  if (protocolMode.mode === 'modern') {
    if (validateModernRequestEnvelope(message, id)) return null;
    if (validateModernRoutingHeaders(request, message, id)) return null;
  }

  const params = isRecord(message.params) ? message.params : {};
  // Only the four allowlisted read tools make upstream GitHub API requests.
  // Unknown tools and invalid arguments are rejected locally without quota.
  if (typeof params.name !== 'string' ||
      !AUTOPILOT_READ_TOOL_NAMES.has(params.name as GithubReadToolName)) return null;
  if ('error' in validateToolArguments(params.name, params.arguments)) return null;

  return { id, name: params.name as GithubReadToolName };
};

const enforceMcpToolRateLimit = async (
  request: Request,
  message: McpMessage,
  rateLimiter: GithubMcpRateLimiter | undefined,
): Promise<Response | null> => {
  const candidate = getRateLimitableMcpToolCall(request, message);
  let completion = false;
  if (message.jsonrpc === '2.0' && message.method === 'completion/complete' &&
      Object.hasOwn(message, 'id') && isJsonRpcId(message.id)) {
    const mode = resolveMcpProtocolMode(request, message, message.id);
    completion = 'mode' in mode && (mode.mode === 'legacy' || (
      !validateModernRequestEnvelope(message, message.id) &&
      !validateModernRoutingHeaders(request, message, message.id))) &&
      !('error' in validateCompletionParams(message.params));
  }
  if (!candidate && !completion) return null;
  const id = candidate ? candidate.id : message.id as JsonRpcId;
  if (!rateLimiter) {
    return rpcError(id, -32003, 'MCP rate-limit service is not configured.', 503);
  }
  // This route runs at the Cloudflare edge, not a Node socket. Use the
  // existing CF-Connecting-IP contract, never X-Forwarded-For or X-Real-IP.
  // Same-zone Worker subrequests are a trusted deployment boundary: their
  // CF-Connecting-IP can reflect X-Real-IP. Do not expose an untrusted proxy.
  // https://developers.cloudflare.com/fundamentals/reference/http-headers/
  const clientKey = request.headers.get('cf-connecting-ip')?.trim() || 'unknown-client';
  const key = completion ? `mcp-completion:${clientKey}` : clientKey;
  try {
    const result = await rateLimiter.limit({ key });
    return result.success
      ? null
      : jsonResponse({
          jsonrpc: '2.0',
          id,
          error: { code: -32029, message: completion ? 'MCP completion rate limit exceeded.' : 'MCP tool-call rate limit exceeded.' },
        }, 429, { 'Retry-After': '60' });
  } catch {
    return rpcError(id, -32003, 'MCP rate-limit service is unavailable.', 503);
  }
};

// This server never sends requests, so a JSON-RPC response has nothing to
// correlate with. The transport asks for 202 without a body, as for a notification.
const isJsonRpcReply = (message: McpMessage): boolean =>
  message.jsonrpc === '2.0' && !Object.hasOwn(message, 'method') &&
  (isJsonRpcId(message.id) || message.id === null) &&
  Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error');

const dispatchMcpMessage = async (
  request: Request,
  message: McpMessage,
  rateLimiter: GithubMcpRateLimiter | undefined,
  readToken?: string,
  fixtures?: McpConformanceFixtures,
): Promise<Response> => {
  if (isJsonRpcReply(message)) return emptyNotificationResponse();
  const rateLimitFailure = await enforceMcpToolRateLimit(request, message, rateLimiter);
  if (rateLimitFailure) return rateLimitFailure;
  return handleJsonRpc(request, message, readToken, fixtures);
};

const handleMcpBatch = async (
  request: Request,
  batch: ParsedMcpMessage[],
  rateLimiter: GithubMcpRateLimiter | undefined,
  readToken?: string,
  fixtures?: McpConformanceFixtures,
): Promise<Response> => {
  // Replies share one JSON array, so no member may open its own SSE stream.
  const headers = new Headers(request.headers);
  headers.set('Accept', 'application/json');
  const memberRequest = new Request(request.url, { method: 'POST', headers });
  const replies = await Promise.all(batch.map(async (member): Promise<unknown> => {
    if ('response' in member) return member.response.json();
    const { message } = member;
    // Each member passes the same quota and protocol checks as a single message.
    const response = message.method === 'initialize' && isJsonRpcId(message.id)
      ? rpcError(message.id, -32600, 'initialize must not be part of a JSON-RPC batch.')
      : await dispatchMcpMessage(memberRequest, message, rateLimiter, readToken, fixtures);
    return response.status === 202 ? undefined : response.json();
  }));
  const answered = replies.filter(reply => reply !== undefined);
  return answered.length === 0 ? emptyNotificationResponse() : jsonResponse(answered);
};

export const githubMcpRoute = async (
  request: Request,
  rateLimiter: GithubMcpRateLimiter | undefined,
  readToken?: string,
  fixtures?: McpConformanceFixtures,
): Promise<Response> => {
  const headerFailure = await validateMcpRequestHeaders(request);
  if (headerFailure) return headerFailure;

  const parsed = await parseMcpRequest(request);
  if ('response' in parsed) return parsed.response;
  return 'batch' in parsed
    ? handleMcpBatch(request, parsed.batch, rateLimiter, readToken, fixtures)
    : dispatchMcpMessage(request, parsed.message, rateLimiter, readToken, fixtures);
};
