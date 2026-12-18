import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { githubMcpRoute } from '../lib/github-mcp.ts';
import { MCP_STAGING_HOST } from '../../scripts/mcp-conformance-target.mjs';
import worker, { handleMcpStagingRequest } from './mcp-staging-worker.mjs';

const ORIGIN = `https://${MCP_STAGING_HOST}`;
const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};

const mcpRequest = (method, params = {}, path = '/mcp', name) => new Request(`${ORIGIN}${path}`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json',
    origin: ORIGIN,
    'MCP-Protocol-Version': '2026-07-28',
    'Mcp-Method': method,
    ...(name ? { 'Mcp-Name': name } : {}),
  },
  body: JSON.stringify({ jsonrpc: '2.0', id: `staging-${method}`, method, params: { ...params, _meta: META } }),
});

const allowAll = { async limit() { return { success: true }; } };

const withMockGithubFetch = async (callback) => {
  const originalFetch = globalThis.fetch;
  const upstream = [];
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    upstream.push({ url, init });
    assert.equal(new Headers(init?.headers).has('authorization'), false,
      'staging must not forward a credential it was never given');
    return Response.json({ full_name: 'GLORIFIER7/GLORIFIER', private: false }, { status: 200 });
  };
  try {
    await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
  return upstream;
};

test('serves the same tools/list answer as the production MCP route', async () => {
  const staged = await worker.fetch(mcpRequest('tools/list'), { MCP_RATE_LIMITER: allowAll });
  const direct = await githubMcpRoute(mcpRequest('tools/list'), allowAll);
  assert.equal(staged.status, 200);
  assert.equal(staged.status, direct.status);
  const stagedBody = await staged.json();
  assert.deepEqual(stagedBody, await direct.json());
  assert.deepEqual(stagedBody.result.tools.map((tool) => tool.name).sort(), [
    'github_get_repository',
    'github_list_open_pull_requests',
    'github_list_workflow_runs',
    'github_read_file',
  ]);
});

test('accepts the trailing-slash form of /mcp like production', async () => {
  const response = await handleMcpStagingRequest(mcpRequest('tools/list', {}, '/mcp/'), { MCP_RATE_LIMITER: allowAll });
  assert.equal(response.status, 200);
});

test('routes a read-only tool call to the pinned public GitHub API only', async () => {
  let response;
  const upstream = await withMockGithubFetch(async () => {
    response = await handleMcpStagingRequest(
      mcpRequest('tools/call', { name: 'github_get_repository', arguments: {} }, '/mcp', 'github_get_repository'),
      { MCP_RATE_LIMITER: allowAll },
    );
  });
  assert.equal(response.status, 200);
  assert.equal(upstream.length, 1);
  assert.equal(upstream[0].url, 'https://api.github.com/repos/GLORIFIER7/GLORIFIER');
  assert.equal(upstream[0].init?.method, 'GET');
});

test('fails closed on tool calls when its rate limiter binding is missing', async () => {
  const upstream = await withMockGithubFetch(async () => {
    const response = await handleMcpStagingRequest(
      mcpRequest('tools/call', { name: 'github_get_repository', arguments: {} }, '/mcp', 'github_get_repository'),
      {},
    );
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, -32003);
  });
  assert.equal(upstream.length, 0);
});

test('returns 429 with Retry-After and no upstream call when its rate limit is exhausted', async () => {
  const exhausted = { async limit() { return { success: false }; } };
  const upstream = await withMockGithubFetch(async () => {
    const response = await handleMcpStagingRequest(
      mcpRequest('tools/call', { name: 'github_get_repository', arguments: {} }, '/mcp', 'github_get_repository'),
      { MCP_RATE_LIMITER: exhausted },
    );
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '60');
    assert.equal((await response.json()).error.code, -32029);
  });
  assert.equal(upstream.length, 0);
});

test('fails closed with 503 and no upstream call when its rate limiter throws', async () => {
  const broken = { async limit() { throw new Error('rate-limit namespace unavailable'); } };
  const upstream = await withMockGithubFetch(async () => {
    const response = await handleMcpStagingRequest(
      mcpRequest('tools/call', { name: 'github_get_repository', arguments: {} }, '/mcp', 'github_get_repository'),
      { MCP_RATE_LIMITER: broken },
    );
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.code, -32003);
    assert.doesNotMatch(JSON.stringify(body), /namespace unavailable/, 'limiter errors must not leak to callers');
  });
  assert.equal(upstream.length, 0);
});

test('exposes no application, A2A or API surface besides /mcp', async () => {
  for (const path of ['/', '/api/health', '/.well-known/agent-card.json', '/a2a', '/mcp/tools', '/auth/login']) {
    const response = await handleMcpStagingRequest(new Request(`${ORIGIN}${path}`), { MCP_RATE_LIMITER: allowAll });
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});

test('Wrangler config deploys only the pinned, isolated MCP staging Worker', () => {
  const config = JSON.parse(readFileSync(new URL('../../wrangler.mcp-staging.jsonc', import.meta.url), 'utf8'));
  const production = JSON.parse(readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8'));

  assert.equal(`${config.name}.glorifier.workers.dev`, MCP_STAGING_HOST);
  assert.equal(config.main, 'src/staging/mcp-staging-worker.mjs');
  assert.equal(config.workers_dev, true);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(Object.keys(config).sort(), [
    '$schema', 'compatibility_date', 'main', 'name', 'observability', 'preview_urls', 'ratelimits', 'workers_dev',
  ]);
  assert.deepEqual(config.observability, { enabled: false });

  assert.equal(config.ratelimits.length, 1);
  const [limiter] = config.ratelimits;
  assert.equal(limiter.name, 'MCP_RATE_LIMITER');
  assert.deepEqual(limiter.simple, { limit: 10, period: 60 });
  const productionNamespaces = [...production.ratelimits, ...(production.previews?.ratelimits ?? [])]
    .map((entry) => entry.namespace_id);
  assert.equal(productionNamespaces.includes(limiter.namespace_id), false,
    'staging must not share a rate-limit namespace with production or previews');
});
