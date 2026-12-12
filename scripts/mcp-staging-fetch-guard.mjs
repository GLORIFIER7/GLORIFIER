import { MCP_STAGING_HOST, validateMcpStagingTarget } from './mcp-conformance-target.mjs';

// Preloaded only in the pinned official TCK process. Reject redirects before
// fetch follows them, including redirects from the approved server to production.
const validatedTarget = validateMcpStagingTarget(process.env.MCP_CONFORMANCE_URL, MCP_STAGING_HOST);
const allowedOrigin = new URL(validatedTarget).origin;
const fetchStaging = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, options) => {
  const requestUrl = new URL(input instanceof Request ? input.url : String(input));
  if (requestUrl.origin !== allowedOrigin || requestUrl.username || requestUrl.password) {
    throw new Error('MCP conformance fetch refused outside its authorized staging origin.');
  }
  return fetchStaging(input, { ...options, redirect: 'error' });
};
