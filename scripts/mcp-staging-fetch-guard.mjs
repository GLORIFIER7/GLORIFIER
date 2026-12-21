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
