import { GITHUB_MCP_PATH, githubMcpRoute } from '../lib/github-mcp.ts';

// Isolated MCP staging Worker for the external conformance lane (#471).
// It serves only the stateless, read-only public-repository MCP route that
// production serves at /mcp. It has no assets, database, Hyperdrive, service
// bindings, cron triggers, inference or production secrets. The only binding
// is its own MCP_RATE_LIMITER namespace; tool calls fail closed without it.
// GITHUB_MCP_READ_TOKEN is optional and is never provisioned by this config.

const MCP_STAGING_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
});

const stripTrailingSlashes = (pathname) => {
  let end = pathname.length;
  while (end > 1 && pathname.charCodeAt(end - 1) === 47) end -= 1;
  return pathname.slice(0, end);
};

export const handleMcpStagingRequest = async (request, env = {}) => {
  const { pathname } = new URL(request.url);
  if (stripTrailingSlashes(pathname) === GITHUB_MCP_PATH) {
    return githubMcpRoute(request, env.MCP_RATE_LIMITER, env.GITHUB_MCP_READ_TOKEN);
  }
  return Response.json({ error: 'not_found' }, { status: 404, headers: MCP_STAGING_HEADERS });
};

export default {
  fetch: (request, env) => handleMcpStagingRequest(request, env),
};
