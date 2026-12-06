import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { githubMcpRoute } from '../src/lib/github-mcp.ts';

// Offline contract tests for the real MCP route. Unlike a live anonymous
// api.github.com call, these do not depend on shared GitHub API rate limits.
const createToolRequest = (name = 'github_get_repository', args) => new Request('http://127.0.0.1:8787/mcp', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json',
    origin: 'http://127.0.0.1:8787',
    'MCP-Protocol-Version': '2026-07-28',
    'Mcp-Method': 'tools/call',
    'Mcp-Name': name,
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 'ci-read-only-repository',
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  }),
});

const rateLimiter = { async limit() { return { success: true }; } };

const withMockGithubFetch = async (upstreamStatus, callback) => {
  const originalFetch = globalThis.fetch;
  let upstreamRequests = 0;
  globalThis.fetch = async (input, init) => {
    upstreamRequests += 1;
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(url, 'https://api.github.com/repos/GLORIFIER7/GLORIFIER');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'manual');
    assert.equal(new Headers(init?.headers).has('authorization'), false,
      'CI must never forward a credential to code from a pull request');

    if (upstreamStatus === 403) {
      return Response.json({ message: 'API rate limit exceeded' }, { status: 403 });
    }
    return Response.json({ full_name: 'GLORIFIER7/GLORIFIER', private: false }, { status: 200 });
  };
  try {
    await callback();
    assert.equal(upstreamRequests, 1, 'MCP must perform exactly one read-only upstream request');
  } finally {
    globalThis.fetch = originalFetch;
  }
};

test('modern MCP tools/call returns a canonical repository from the pinned read-only GitHub endpoint', async () => {
  await withMockGithubFetch(200, async () => {
    const response = await githubMcpRoute(createToolRequest(), rateLimiter);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.jsonrpc, '2.0');
    assert.equal(payload.id, 'ci-read-only-repository');
    assert.equal(payload.error, undefined);
    assert.notEqual(payload.result?.isError, true);
    const text = payload.result?.content?.find((part) => part.type === 'text')?.text;
    assert.equal(typeof text, 'string');
    const repository = JSON.parse(text);
    assert.equal(repository.full_name, 'GLORIFIER7/GLORIFIER');
    assert.equal(repository.private, false);
  });
});

test('GitHub HTTP 403 is explicitly reported as an MCP tool error, not a successful repository read', async () => {
  await withMockGithubFetch(403, async () => {
    const response = await githubMcpRoute(createToolRequest(), rateLimiter);
    assert.equal(response.status, 200, 'tools/call errors are represented within the JSON-RPC result');
    const payload = await response.json();
    assert.equal(payload.id, 'ci-read-only-repository');
    assert.equal(payload.result?.isError, true);
    const text = payload.result?.content?.find((part) => part.type === 'text')?.text;
    assert.match(text, /^GitHub API request failed with HTTP 403\.$/);
    assert.doesNotMatch(text, /API rate limit exceeded/,
      'Do not expose upstream response bodies as evidence or tool errors');
  });
});

test('arguments outside the advertised tool schemas are rejected before upstream quota', async (t) => {
  const limit = t.mock.fn(async () => ({ success: false }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected upstream request');
  });
  for (const [name, args] of [
    ['github_get_repository', { extra: true }],
    ['github_list_open_pull_requests', { state: 'open', unknown: 1 }],
    ['github_list_workflow_runs', { per_page: 1, other: true }],
    ['github_read_file', { path: 'README.md', other: true }],
  ]) {
    const response = await githubMcpRoute(createToolRequest(name, args), { limit });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.id, 'ci-read-only-repository');
    assert.equal(payload.result?.isError, true);
  }
  assert.equal(limit.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

// Follow advertised resources/prompts, not the reference server's fixture
// names. This tests the endpoint's catalog without calling public services.
test('a stateless client can resolve every advertised public resource', async () => {
  const caps = await readCatalog('server/discover');
  assert.ok(Object.hasOwn(caps.capabilities, 'resources'));
  const { resources } = await readCatalog('resources/list');
  assert.ok(resources.length > 0);
  for (const resource of resources) {
    const { contents } = await readCatalog('resources/read', { uri: resource.uri }, resource.uri);
    assert.equal(contents.length, 1);
    assert.equal(contents[0].uri, resource.uri);
    assert.equal(contents[0].mimeType, resource.mimeType);
    if (resource.mimeType === 'text/plain') {
      assert.ok(contents[0].text.length > 0);
    } else {
      const bytes = Buffer.from(contents[0].blob, 'base64');
      assert.ok(bytes.length > 0);
      assert.equal(bytes.toString('base64'), contents[0].blob);
    }
  }

  const { resourceTemplates } = await readCatalog('resources/templates/list');
  const { tools } = await readCatalog('tools/list');
  assert.equal(resourceTemplates.length, 1);
  for (const tool of tools) {
    const uri = resourceTemplates[0].uriTemplate.replace('{name}', tool.name);
    const { contents } = await readCatalog('resources/read', { uri }, uri);
    assert.equal(contents[0].uri, uri);
    assert.deepEqual(JSON.parse(contents[0].text), tool);
  }
});

test('advertised public prompts and completion agree with the actual tool catalog', async () => {
  const caps = await readCatalog('server/discover');
  assert.ok(Object.hasOwn(caps.capabilities, 'prompts'));
  assert.ok(Object.hasOwn(caps.capabilities, 'completions'));
  const { prompts } = await readCatalog('prompts/list');
  const { tools } = await readCatalog('tools/list');
  const toolNames = tools.map(tool => tool.name).sort();
  assert.ok(toolNames.length > 0);
  const guide = prompts.find(prompt => prompt.arguments?.some(argument => argument.name === 'name'));
  assert.ok(guide);
  const { completion } = await readCatalog('completion/complete', {
    ref: { type: 'ref/prompt', name: guide.name }, argument: { name: 'name', value: '' },
  });
  assert.deepEqual(completion, { values: toolNames, total: toolNames.length, hasMore: false });
  for (const prompt of prompts) {
    const resolved = await readCatalog('prompts/get', {
      name: prompt.name, ...(prompt.name === guide.name ? { arguments: { name: completion.values[0] } } : {}),
    }, prompt.name);
    assert.equal(resolved.description, prompt.description);
    assert.ok(resolved.messages.length > 0);
  }
});

async function readCatalog(method, params = {}, name) {
  const request = new Request('http://127.0.0.1:8787/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json',
      'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method,
      ...(name ? { 'Mcp-Name': name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: method, method,
      params: { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      } },
    }),
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail('Static MCP catalog requests must not call network services.');
  try {
    const response = await githubMcpRoute(request, rateLimiter);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body.error));
    assert.equal(body.id, method);
    assert.equal(body.result.resultType, 'complete');
    return body.result;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function readWranglerConfig() {
  return JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
}

// This fixture models a single edge location and a deterministic time window.
// Cloudflare's distributed counter is approximate; this is not a live edge test.
test('preview MCP limits separate edge client keys and reset after the configured window', async (t) => {
  const config = readWranglerConfig();
  const [preview] = config.previews.ratelimits;
  const [production] = config.ratelimits;
  let now = 0;
  const counters = new Map();
  const fixture = ({ namespace_id: namespace, simple }) => ({
    async limit({ key }) {
      const scoped = JSON.stringify([namespace, key, Math.floor(now / simple.period)]);
      const count = (counters.get(scoped) ?? 0) + 1;
      counters.set(scoped, count);
      return { success: count <= simple.limit };
    },
  });
  const previewLimiter = fixture(preview);
  const productionLimiter = fixture(production);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'https://api.github.com/repos/GLORIFIER7/GLORIFIER');
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return Response.json({ full_name: 'GLORIFIER7/GLORIFIER', private: false });
  });
  const call = (ip, limiter) => {
    const request = createToolRequest('github_get_repository', {});
    request.headers.set('cf-connecting-ip', ip);
    return githubMcpRoute(request, limiter);
  };
  const clientA = '192.0.2.10';
  const clientB = '192.0.2.11';
  const burst = await Promise.all(Array.from({ length: preview.simple.limit + 2 },
    () => call(clientA, previewLimiter)));
  assert.equal(burst.filter((response) => response.status === 200).length, preview.simple.limit);
  const limited = burst.filter((response) => response.status === 429);
  assert.equal(limited.length, 2);
  for (const response of limited) {
    assert.equal(response.headers.get('retry-after'), '60');
    assert.equal((await response.json()).error.code, -32029);
  }
  assert.equal(fetch.mock.callCount(), preview.simple.limit, 'limited requests must not reach GitHub');
  assert.equal((await call(clientB, previewLimiter)).status, 200, 'distinct edge key');
  assert.equal((await call(clientA, productionLimiter)).status, 200, 'same key, distinct namespace');
  now = preview.simple.period - 1;
  assert.equal((await call(clientA, previewLimiter)).status, 429);
  now += 1;
  assert.equal((await call(clientA, previewLimiter)).status, 200);
  assert.equal(fetch.mock.callCount(), preview.simple.limit + 3);
});

test('the preview binds the existing limiter without inheriting production bindings', () => {
  const config = readWranglerConfig();
  const production = { name: 'MCP_RATE_LIMITER', namespace_id: '2026110101',
    simple: { limit: 10, period: 60 } };
  assert.deepEqual(config.ratelimits, [production]);
  assert.deepEqual(config.previews.ratelimits, [{ ...production, namespace_id: '2026120601' }]);
  assert.deepEqual(Object.keys(config.previews).sort(), ['ratelimits', 'vars']);
  for (const key of ['GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS', 'GLORIFIER_ENABLE_INFERENCE',
    'GLORIFIER_PAID_INFERENCE_AUTHORIZED']) {
    assert.equal(config.previews.vars[key], 'false');
  }
});

test('missing or failed quota binding never sends an upstream request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    assert.fail('must not contact GitHub when the limiter is unavailable');
  });
  const unavailable = t.mock.fn(async () => { throw new Error('private upstream details'); });
  for (const limiter of [undefined, { limit: unavailable }]) {
    const response = await githubMcpRoute(createToolRequest('github_get_repository', {}), limiter);
    assert.equal(response.status, 503);
    const payload = await response.json();
    assert.equal(payload.error.code, -32003);
    assert.doesNotMatch(payload.error.message, /private upstream details/);
  }
  assert.equal(unavailable.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
});

test('both revisions report unknown tools and malformed call envelopes as protocol errors', async (t) => {
  const limiter = { limit: t.mock.fn(async () => ({ success: true })) };
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    assert.fail('unknown or malformed calls must not reach GitHub');
  });
  for (const version of ['2025-11-25', '2026-07-28']) {
    for (const params of [{ name: 'not_an_advertised_tool', arguments: {} }, {},
      { name: 'github_get_repository', arguments: null },
      { name: 'github_get_repository', arguments: [] },
      { name: 'github_list_workflow_runs', arguments: 'ten' }]) {
      const response = await githubMcpRoute(makeVersionedRequest(version, 'tools/call', params), limiter);
      const body = await response.json();
      assert.equal(response.status, version === '2026-07-28' ? 400 : 200, version);
      assert.equal(body.id, 'rpc-envelope', version);
      assert.equal(body.error?.code, -32602, version);
      assert.equal(Object.hasOwn(body, 'result'), false);
    }
  }
  assert.equal(limiter.limit.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test('both revisions return method errors for ID-bearing notification-named requests', async (t) => {
  const limiter = { limit: t.mock.fn(async () => ({ success: true })) };
  for (const version of ['2025-11-25', '2026-07-28']) {
    const method = 'notifications/initialized';
    const response = await githubMcpRoute(makeVersionedRequest(version, method), limiter);
    assert.equal(response.status, version === '2026-07-28' ? 404 : 200, version);
    assert.deepEqual(await response.json(), {
      jsonrpc: '2.0', id: 'rpc-envelope', error: { code: -32601, message: 'Method not found.' },
    });
    const notification = await githubMcpRoute(makeVersionedRequest(version, method, {}, false), limiter);
    assert.equal(notification.status, 202);
    assert.equal(await notification.text(), '');
  }
  assert.equal(limiter.limit.mock.callCount(), 0);
});

function makeVersionedRequest(version, method, params = {}, withId = true) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': version,
  };
  if (version === '2026-07-28') {
    headers['Mcp-Method'] = method;
    if (typeof params.name === 'string') headers['Mcp-Name'] = params.name;
    params = { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientCapabilities': {},
    } };
  }
  return new Request('https://preview.example.test/mcp', {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', ...(withId ? { id: 'rpc-envelope' } : {}), method, params }),
  });
}
