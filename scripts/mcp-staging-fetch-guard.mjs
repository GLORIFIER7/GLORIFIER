import { MCP_STAGING_HOST, validateMcpStagingTarget } from './mcp-conformance-target.mjs';

// Preload only in staging smoke and pinned TCK processes. Credentials must
// never leave the exact approved endpoint, including via redirects.
const target = validateMcpStagingTarget(process.env.MCP_CONFORMANCE_URL, MCP_STAGING_HOST);
const clientId = process.env.MCP_STAGING_ACCESS_CLIENT_ID;
const clientSecret = process.env.MCP_STAGING_ACCESS_CLIENT_SECRET;
delete process.env.MCP_STAGING_ACCESS_CLIENT_ID;
delete process.env.MCP_STAGING_ACCESS_CLIENT_SECRET;
if (!clientId?.trim() || !clientSecret?.trim()) {
  throw new Error('Both MCP staging Access credentials are required.');
}
const fetchStaging = globalThis.fetch.bind(globalThis);

// Cloudflare Access answers before the Worker does. When it refuses the token,
// the suites would score its answer as well over a hundred protocol failures.
// Only the Worker answers a bare GET with 405 and Allow: POST, and that costs no
// tool call. Anything else stops the process here, before a check runs.
const reached = await fetchStaging(target, {
  headers: { 'CF-Access-Client-Id': clientId, 'CF-Access-Client-Secret': clientSecret },
  redirect: 'manual',
  signal: AbortSignal.timeout(15_000),
});
await reached.body?.cancel();
if (reached.status !== 405 || reached.headers.get('allow') !== 'POST') {
  throw new Error(`The MCP staging Worker was not reached, so no check ran: HTTP ${reached.status} instead of its own 405. `
    + 'HTTP 401, 403 or a redirect means that Cloudflare Access refused the service token. '
    + 'Check that the token has not expired, that a Service Auth policy of the staging application still names it, '
    + 'and that both MCP_STAGING_ACCESS secrets of the mcp-conformance-staging environment match it.');
}

globalThis.fetch = async (input, options) => {
  const requestUrl = new URL(input instanceof Request ? input.url : String(input));
  if (requestUrl.href !== target || requestUrl.username || requestUrl.password) {
    throw new Error('MCP conformance fetch refused outside its authorized staging endpoint.');
  }
  const headers = new Headers(options?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set('CF-Access-Client-Id', clientId);
  headers.set('CF-Access-Client-Secret', clientSecret);
  return fetchStaging(input, { ...options, headers, redirect: 'error' });
};
