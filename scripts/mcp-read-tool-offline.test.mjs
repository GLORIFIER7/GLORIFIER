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
    ['github_get_repository', null],
    ['github_get_repository', []],
    ['github_list_workflow_runs', 'ten'],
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

test('a missing resource is refused by name, never as an empty result', async () => {
  for (const uri of ['test://nonexistent-resource', 'glorifier://mcp/tools/unlisted_tool', 'file:///etc/passwd']) {
    const { status, body } = await postCatalog('resources/read', { uri }, uri);
    assert.equal(status, 400);
    assert.equal(body.id, 'resources/read');
    assert.equal(body.result, undefined);
    assert.deepEqual(body.error, { code: -32602, message: 'Resource not found.', data: { uri } });
  }
});

async function postCatalog(method, params = {}, name) {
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
    return { status: response.status, body: await response.json() };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function readCatalog(method, params = {}, name) {
  const { status, body } = await postCatalog(method, params, name);
  assert.equal(status, 200, JSON.stringify(body.error));
  assert.equal(body.id, method);
  assert.equal(body.result.resultType, 'complete');
  return body.result;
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

test('every 2025 revision is offered the same public catalog as 2026-07-28', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('the static catalog must not contact GitHub'));
  const keys = [];
  const limiter = { async limit({ key }) { keys.push(key); return { success: true }; } };
  const call = async (version, method, params = {}) => {
    const request = makeVersionedRequest(version, method, params);
    if (params.uri ?? params.name) request.headers.set('Mcp-Name', params.uri ?? params.name);
    const response = await githubMcpRoute(request, limiter);
    return { status: response.status, body: await response.json() };
  };
  const plain = ({ resultType: _type, _meta, ttlMs: _ttl, cacheScope: _scope, ...result }) => result;
  const modern = async (method, params) => plain((await call('2026-07-28', method, params)).body.result);
  const guide = { name: 'glorifier_tool_guide', arguments: { name: 'github_read_file' } };
  const completion = { ref: { type: 'ref/prompt', name: 'glorifier_tool_guide' }, argument: { name: 'name', value: 'github_read' } };
  const uris = (await modern('resources/list')).resources.map(resource => resource.uri);
  assert.equal(uris.length, 3);

  for (const version of ['2025-03-26', '2025-06-18', '2025-11-25']) {
    const handshake = await call(version, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.deepEqual(handshake.body.result.capabilities,
      { tools: { listChanged: false }, resources: {}, prompts: {}, completions: {} }, version);
    for (const [method, params] of [
      ['resources/list'], ['resources/templates/list'], ['prompts/get', guide], ['completion/complete', completion],
      ...[...uris, 'glorifier://mcp/tools/github_read_file'].map(uri => ['resources/read', { uri }]),
      ...['glorifier_access_scope', 'glorifier_public_media_guide'].map(name => ['prompts/get', { name }]),
    ]) {
      const answer = await call(version, method, params);
      assert.equal(answer.status, 200, `${version} ${method}`);
      // Exactly the shared part: no resultType, cache hint or _meta of a later revision.
      assert.deepEqual(answer.body.result, await modern(method, params), `${version} ${method}`);
    }

    // These clients cannot be asked for the argument, so the listing requires it.
    const listed = (await call(version, 'prompts/list')).body.result.prompts;
    assert.deepEqual(listed.map(prompt => prompt.name), (await modern('prompts/list')).prompts.map(prompt => prompt.name));
    assert.equal(listed.find(prompt => prompt.name === guide.name).arguments[0].required, true);

    const uri = 'glorifier://mcp/nope';
    for (const [method, params, error] of [
      ['prompts/get', { name: guide.name }, { code: -32602, message: 'Invalid prompt arguments.' }],
      ['prompts/get', { name: 'unknown' }, { code: -32602, message: 'Prompt not found.' }],
      ['resources/read', { uri }, { code: -32002, message: 'Resource not found.', data: { uri } }],
      ['resources/read', {}, { code: -32602, message: 'Resource uri is required.' }],
      ['resources/list', { cursor: 'bogus' }, { code: -32602, message: 'Invalid resource cursor.' }],
      ['completion/complete', {}, { code: -32602, message: 'Invalid completion reference or argument.' }],
      ['resources/subscribe', { uri: uris[0] }, { code: -32601, message: 'Method not found.' }],
    ]) {
      const refused = await call(version, method, params);
      assert.equal(refused.status, 200, 'an older transport reports it in the JSON-RPC body');
      assert.deepEqual(refused.body.error, error, `${version} ${method}`);
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(keys.length > 0 && keys.every(key => key === 'mcp-completion:unknown-client'), 'only valid completions use quota');
  assert.equal(keys.length, 6, 'an older client spends completion quota like a new one');

  const blocked = await githubMcpRoute(makeVersionedRequest('2025-11-25', 'completion/complete', completion),
    { async limit() { return { success: false }; } });
  assert.equal(blocked.status, 429);
});

// 2025-03-26 requires servers to receive JSON-RPC batches. Later revisions removed them.
const batchRequest = (body, version, extraHeaders = {}) => new Request('https://preview.example.test/mcp', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(version ? { 'MCP-Protocol-Version': version } : {}),
    ...extraHeaders,
  },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const ping = id => ({ jsonrpc: '2.0', id, method: 'ping' });
const pong = id => ({ jsonrpc: '2.0', id, result: {} });
const readCall = id => ({
  jsonrpc: '2.0', id, method: 'tools/call',
  params: { name: 'github_get_repository', arguments: {}, _meta: { progressToken: id } },
});

test('the negotiated 2025-03-26 revision answers a mixed batch in one JSON array', async (t) => {
  const limiter = { limit: t.mock.fn(async () => ({ success: true })) };
  for (const version of [undefined, '2025-03-26']) {
    const response = await githubMcpRoute(batchRequest([
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      ping('a'),
      { jsonrpc: '2.0', id: 'b', method: 'tools/list' },
      { jsonrpc: '2.0', id: 'server-side', result: {} },
      { jsonrpc: '2.0', id: 'c', method: 'missing/method' },
    ], version), limiter);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    const [first, second, third, ...rest] = await response.json();
    assert.deepEqual(first, pong('a'));
    assert.equal(second.id, 'b');
    assert.equal(second.result.tools.length, 4);
    assert.equal(third.id, 'c');
    assert.equal(third.error.code, -32601);
    assert.deepEqual(rest, [], 'notifications and responses get no reply');
  }
  assert.equal(limiter.limit.mock.callCount(), 0);
});

test('a batch of only notifications or responses is accepted without a body', async () => {
  for (const batch of [
    [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'notifications/cancelled' }],
    [{ jsonrpc: '2.0', id: 1, result: {} }, { jsonrpc: '2.0', id: 2, error: { code: -1, message: 'x' } }],
  ]) {
    const response = await githubMcpRoute(batchRequest(batch), rateLimiter);
    assert.equal(response.status, 202);
    assert.equal(await response.text(), '');
  }
});

test('a single JSON-RPC response is accepted without a body in every revision', async (t) => {
  // The transport wants 202 or an HTTP error, never 200 with a JSON-RPC error.
  const limiter = { limit: t.mock.fn(async () => ({ success: true })) };
  for (const version of [undefined, '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']) {
    for (const reply of [{ id: 1, result: {} }, { id: 'x', error: { code: -1, message: 'x' } }]) {
      const response = await githubMcpRoute(batchRequest({ jsonrpc: '2.0', ...reply }, version), limiter);
      assert.equal(response.status, 202);
      assert.equal(await response.text(), '');
    }
  }
  // A message that names a method is a request, whatever else it holds.
  const request = await (await githubMcpRoute(batchRequest({ ...ping(3), result: {} }), limiter)).json();
  assert.deepEqual(request, pong(3));
  const error = { code: -1, message: 'x' };
  assert.equal((await githubMcpRoute(batchRequest({ jsonrpc: '2.0', id: null, error }), limiter)).status, 202);
  for (const malformed of [{ id: 4 }, { result: {} }, { id: 4, result: {}, error }, { id: {}, result: {} }]) {
    const reply = await (await githubMcpRoute(batchRequest({ jsonrpc: '2.0', ...malformed }), limiter)).json();
    assert.equal(reply.error.code, -32600, JSON.stringify(malformed));
  }
  assert.equal(limiter.limit.mock.callCount(), 0);
});

test('batched tool calls each consume quota under the caller key and never open a stream', async (t) => {
  let remaining = 2;
  const limit = t.mock.fn(async () => ({ success: remaining-- > 0 }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ full_name: 'GLORIFIER7/GLORIFIER' }));
  const response = await githubMcpRoute(
    batchRequest([readCall('one'), readCall('two'), readCall('three')], undefined, { 'cf-connecting-ip': '192.0.2.10' }),
    { limit },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  const replies = await response.json();
  assert.deepEqual(replies.map(reply => reply.id), ['one', 'two', 'three']);
  assert.equal(replies.filter(reply => reply.result?.content).length, 2);
  assert.deepEqual(replies.filter(reply => reply.error).map(reply => reply.error.code), [-32029]);
  assert.deepEqual(limit.mock.calls.map(call => call.arguments[0]), Array(3).fill({ key: '192.0.2.10' }));
  assert.equal(fetch.mock.callCount(), 2, 'a limited member must not reach GitHub');

  const closed = await (await githubMcpRoute(batchRequest([ping(1), readCall(2)]), undefined)).json();
  assert.deepEqual(closed[0], pong(1));
  assert.equal(closed[1].error.code, -32003, 'a missing quota binding still fails closed');
  assert.equal(fetch.mock.callCount(), 2);
});

test('invalid batch members fail alone and keep exact request-ID checks', async () => {
  const response = await githubMcpRoute(batchRequest(
    '[7, {"jsonrpc":"2.0","id":1.0000000000000001,"method":"ping"}, {"jsonrpc":"2.0","id":null,"method":"ping"},'
    + '{"jsonrpc":"2.0","id":4,"method":"initialize"}, {"jsonrpc":"2.0","method":"ping","params":{"id":[1,"],{"]},"id":5}]',
  ), rateLimiter);
  assert.equal(response.status, 200);
  const replies = await response.json();
  assert.deepEqual(replies.map(reply => [reply.id, reply.error?.code]), [
    [null, -32600], [null, -32600], [null, -32600], [4, -32600], [5, undefined],
  ]);
});

test('batch revision is bound to every declared member before quota or upstream reads', async (t) => {
  const limiter = { limit: t.mock.fn(async () => ({ success: true })) };
  const upstream = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ full_name: 'GLORIFIER7/GLORIFIER', private: false }));
  const declared = version => ({
    ...readCall('declared'),
    params: { name: 'github_get_repository', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': version } },
  });
  for (const header of [undefined, '2025-03-26']) {
    for (const version of ['2025-06-18', '2025-11-25', '2026-07-28', 'unknown-version']) {
      const response = await githubMcpRoute(batchRequest([readCall('valid'), declared(version)], header), limiter);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, -32600);
    }
    const notification = {
      jsonrpc: '2.0', method: 'notifications/initialized',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
    };
    const response = await githubMcpRoute(batchRequest([readCall('valid'), notification], header), limiter);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, -32600);
  }
  assert.equal(limiter.limit.mock.callCount(), 0);
  assert.equal(upstream.mock.callCount(), 0);
  const accepted = await githubMcpRoute(batchRequest([declared('2025-03-26')]), limiter);
  assert.equal(accepted.status, 200);
  assert.equal(limiter.limit.mock.callCount(), 1);
  assert.equal(upstream.mock.callCount(), 1);
});

test('malformed batch members cannot assert a protocol revision for valid siblings', async (t) => {
  const limiter = { limit: t.mock.fn(async () => ({ success: true })) };
  const upstream = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ full_name: 'GLORIFIER7/GLORIFIER', private: false }));
  const conflicting = message => ({
    ...message,
    params: { ...message.params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
  });
  const malformed = [
    conflicting({ ...readCall('bad-jsonrpc'), jsonrpc: '1.0' }),
    conflicting({ ...readCall('bad-method'), method: 1 }),
    conflicting(readCall(null)),
  ];
  // The number rounds to a safe integer in JSON.parse; the exact source token
  // still makes it an invalid request ID and ineligible to assert a revision.
  const fractionalId = JSON.stringify(conflicting(readCall('fractional-id')))
    .replace('"id":"fractional-id"', '"id":1.0000000000000001');
  // Even an accepted response with stray metadata is not a client request.
  const reply = conflicting({ jsonrpc: '2.0', id: 'server-reply', result: {} });
  for (const header of [undefined, '2025-03-26']) {
    const body = `[${[...malformed.map(message => JSON.stringify(message)), fractionalId,
      JSON.stringify(reply), JSON.stringify(readCall('valid'))].join(',')}]`;
    const response = await githubMcpRoute(batchRequest(body, header), limiter);
    assert.equal(response.status, 200);
    const replies = await response.json();
    assert.deepEqual(replies.map(message => [message.id, message.error?.code]), [
      ['bad-jsonrpc', -32600], ['bad-method', -32600], [null, -32600], [null, -32600],
      ['valid', undefined],
    ]);
    assert.notEqual(replies.at(-1).result?.isError, true);
    assert.ok(replies.at(-1).result?.content);
  }
  assert.equal(limiter.limit.mock.callCount(), 2);
  assert.equal(upstream.mock.callCount(), 2);
});

test('batches stay bounded and stay invalid outside the 2025-03-26 revision', async (t) => {
  const limiter = { limit: t.mock.fn(async () => ({ success: true })) };
  const upTo = count => Array.from({ length: count }, (_, index) => ping(index));
  assert.equal((await githubMcpRoute(batchRequest(upTo(10)), limiter)).status, 200);
  const rejected = [
    batchRequest([]), batchRequest(upTo(11)),
    ...['2025-06-18', '2025-11-25', '2026-07-28'].map(version => batchRequest([readCall('x')], version)),
  ];
  for (const request of rejected) {
    const response = await githubMcpRoute(request, limiter);
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.id, null);
    assert.equal(body.error.code, -32600);
  }
  // Modern requests need their own headers, so a batch cannot smuggle one in.
  const smuggled = await githubMcpRoute(batchRequest([{
    ...readCall('modern'),
    params: { name: 'github_get_repository', _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
  }]), limiter);
  assert.equal(smuggled.status, 400);
  assert.equal((await smuggled.json()).error.code, -32600);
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

test('closing a progress SSE stream aborts the underlying GitHub read', async (t) => {
  for (const [name, args] of [
    ['github_get_repository', {}],
    ['github_list_open_pull_requests', {}],
    ['github_list_workflow_runs', {}],
    ['github_read_file', { path: 'README.md' }],
  ]) {
    let observedSignal;
    let resolveFetch;
    let rejectFetch;
    const pending = new Promise((resolve, reject) => { resolveFetch = resolve; rejectFetch = reject; });
    const fetchMock = t.mock.method(globalThis, 'fetch', (_input, init) => {
      observedSignal = init.signal;
      observedSignal.addEventListener('abort', () => rejectFetch(observedSignal.reason), { once: true });
      return pending;
    });
    try {
      const request = makeVersionedRequest('2026-07-28', 'tools/call', { name, arguments: args });
      const envelope = await request.json();
      envelope.params._meta.progressToken = 'cancel-test';
      const response = await githubMcpRoute(new Request(request.url, {
        method: 'POST', headers: request.headers, body: JSON.stringify(envelope),
      }), rateLimiter);
      assert.match(response.headers.get('content-type'), /^text\/event-stream/);
      const reader = response.body.getReader();
      assert.match(new TextDecoder().decode((await reader.read()).value), /notifications\/progress/);
      assert.equal(fetchMock.mock.callCount(), 1);
      assert.equal(observedSignal.aborted, false);
      await reader.cancel();
      assert.equal(observedSignal.aborted, true, name);
    } finally {
      resolveFetch(Response.json({}));
      fetchMock.mock.restore();
    }
  }
});

test('cancelling one progress response keeps another GitHub read active', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', (_input, init) => new Promise((resolve, reject) => {
    requests.push({ signal: init.signal, resolve });
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  }));
  const open = async token => {
    const request = makeVersionedRequest('2026-07-28', 'tools/call', {
      name: 'github_get_repository', arguments: {},
    });
    const envelope = await request.json();
    envelope.params._meta.progressToken = token;
    return githubMcpRoute(new Request(request.url, {
      method: 'POST', headers: request.headers, body: JSON.stringify(envelope),
    }), rateLimiter);
  };
  const [first, second] = await Promise.all([open('first'), open('second')]);
  const reader = first.body.getReader();
  await reader.read();
  try {
    await reader.cancel();
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests[1].signal.aborted, false);
    requests[1].resolve(Response.json({ full_name: 'GLORIFIER7/GLORIFIER' }));
    const result = await second.text();
    assert.match(result, /"progressToken":"second"/);
    assert.match(result, /GLORIFIER7\/GLORIFIER/);
    assert.doesNotMatch(result, /"isError":true/);
  } finally {
    for (const request of requests) request.resolve(Response.json({}));
  }
});

test('legacy 2025-11-25 disconnect does not abort the underlying read', async (t) => {
  let upstreamSignal;
  let finish;
  t.mock.method(globalThis, 'fetch', (_input, init) => {
    upstreamSignal = init.signal;
    return new Promise(resolve => { finish = resolve; });
  });
  const disconnect = new AbortController();
  const request = makeVersionedRequest('2025-11-25', 'tools/call', {
    name: 'github_get_repository', arguments: {}, _meta: { progressToken: 'legacy' },
  });
  const response = await githubMcpRoute(new Request(request, { signal: disconnect.signal }), rateLimiter);
  const reader = response.body.getReader();
  try {
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    assert.match(new TextDecoder().decode((await reader.read()).value), /notifications\/progress/);
    disconnect.abort();
    assert.equal(upstreamSignal.aborted, false);
    await reader.cancel();
    assert.equal(upstreamSignal.aborted, false);
  } finally {
    finish(Response.json({ full_name: 'GLORIFIER7/GLORIFIER' }));
  }
});

test('modern request abort before body cancellation aborts work and closes without a result', async (t) => {
  let upstreamSignal;
  let finish;
  t.mock.method(globalThis, 'fetch', (_input, init) => {
    upstreamSignal = init.signal;
    return new Promise((resolve, reject) => {
      finish = resolve;
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
  });
  const disconnect = new AbortController();
  const request = makeVersionedRequest('2026-07-28', 'tools/call', {
    name: 'github_get_repository', arguments: {},
  });
  const envelope = await request.json();
  envelope.params._meta.progressToken = 'modern-disconnect';
  const response = await githubMcpRoute(new Request(request.url, {
    method: 'POST', headers: request.headers, body: JSON.stringify(envelope), signal: disconnect.signal,
  }), rateLimiter);
  const reader = response.body.getReader();
  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /notifications\/progress/);
    const pending = reader.read();
    disconnect.abort();
    assert.equal(upstreamSignal.aborted, true);
    assert.deepEqual(await pending, { done: true, value: undefined });
    await reader.cancel();
  } finally {
    finish(Response.json({ full_name: 'GLORIFIER7/GLORIFIER' }));
  }
});

test('modern JSON tool requests cancel on disconnect without affecting concurrent or legacy reads', async (t) => {
  const requests = new Map();
  let allStarted;
  const started = new Promise(resolve => { allStarted = resolve; });
  t.mock.method(globalThis, 'fetch', (input, init) => new Promise((resolve, reject) => {
    requests.set(new URL(input).pathname, { signal: init.signal, resolve });
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    if (requests.size === 3) allStarted();
  }));
  const controls = [new AbortController(), new AbortController(), new AbortController()];
  const calls = controls.map((control, index) => {
    const request = makeVersionedRequest(index === 2 ? '2025-11-25' : '2026-07-28', 'tools/call', {
      name: ['github_get_repository', 'github_list_open_pull_requests', 'github_list_workflow_runs'][index],
      arguments: {},
    });
    // No progress token: this path returns JSON, not a progress SSE stream.
    return githubMcpRoute(new Request(request, { signal: control.signal }), rateLimiter);
  });
  try {
    await started;
    controls[0].abort();
    controls[2].abort();
    assert.equal(requests.get('/repos/GLORIFIER7/GLORIFIER').signal.aborted, true, 'modern JSON disconnect must abort its upstream read');
    assert.equal(requests.get('/repos/GLORIFIER7/GLORIFIER/pulls').signal.aborted, false, 'a separate modern read must remain active');
    assert.equal(requests.get('/repos/GLORIFIER7/GLORIFIER/actions/runs').signal.aborted, false, 'legacy disconnect does not cancel its upstream read');
  } finally {
    for (const request of requests.values()) request.resolve(Response.json({ full_name: 'GLORIFIER7/GLORIFIER' }));
    await Promise.all(calls);
  }
  const [cancelled, active, legacy] = await Promise.all(calls.map(async call => (await call).json()));
  assert.equal(cancelled.result.isError, true);
  assert.equal(cancelled.result.content[0].text, 'MCP request was cancelled.');
  assert.notEqual(active.result.isError, true);
  assert.notEqual(legacy.result.isError, true);
});

test('a modern request disconnected while waiting for quota never starts a GitHub fetch', async t => {
  const disconnect = new AbortController();
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const request = makeVersionedRequest('2026-07-28', 'tools/call', {
    name: 'github_get_repository', arguments: {},
  });
  const limiter = { async limit() { disconnect.abort(); return { success: true }; } };
  const result = await githubMcpRoute(new Request(request, { signal: disconnect.signal }), limiter);
  const payload = await result.json();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(payload.result.isError, true);
  assert.equal(payload.result.content[0].text, 'MCP request was cancelled.');
});

test('tools/list refuses cursor values it never issued in all advertised revisions', async () => {
  for (const version of ['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']) {
    const modern = version === '2026-07-28';
    const makeRequest = (params) => new Request('http://127.0.0.1:8787/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'MCP-Protocol-Version': version,
        ...(modern ? { 'Mcp-Method': 'tools/list' } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 'tool-cursor', method: 'tools/list',
        params: {
          ...params,
          ...(modern ? { _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientCapabilities': {},
          } } : {}),
        },
      }),
    });
    const initial = await githubMcpRoute(makeRequest({}), undefined);
    assert.equal(initial.status, 200);
    const first = await initial.json();
    assert.equal(first.result.tools.length, 4);
    assert.equal(first.result.nextCursor, undefined);
    for (const cursor of ['unknown-cursor', '', null, 0]) {
      const response = await githubMcpRoute(makeRequest({ cursor }), undefined);
      const body = await response.json();
      assert.equal(response.status, modern ? 400 : 200, `${version} cursor ${String(cursor)}`);
      assert.equal(body.id, 'tool-cursor');
      assert.equal(body.error?.code, -32602, `${version} cursor ${String(cursor)}`);
      assert.equal(body.result, undefined);
    }
  }
});

test('legacy list methods distinguish omitted parameters from malformed objects without I/O', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  for (const version of ['2025-03-26','2025-06-18','2025-11-25']) {
    for (const method of ['resources/list','resources/templates/list','prompts/list','tools/list']) {
      const request = params => new Request('http://127.0.0.1:8787/mcp', {
        method: 'POST',
        headers: {'content-type':'application/json', accept:'application/json', 'MCP-Protocol-Version': version},
        body: JSON.stringify({ jsonrpc:'2.0', method, id:17, params }),
      });
      for (const params of [undefined, {}, {_meta:{}}]) {
        const body = await (await githubMcpRoute(request(params))).json();
        assert.ok(body.result, method);
        assert.equal(body.result.nextCursor, undefined);
      }
      for (const params of [null, false, 1, 'bad', [], {_meta:[]}, {_meta:null}, {cursor:null}]) {
        const response = await githubMcpRoute(request(params));
        const body = await response.json();
        assert.equal(response.status, 200);
        assert.equal(body.id, 17);
        assert.equal(body.error?.code, -32602, version+' '+method+' '+JSON.stringify(params));
        assert.equal(body.result, undefined);
      }
    }
  }
  assert.equal(fetch.mock.callCount(),0);
});
