import assert from 'node:assert/strict';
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
