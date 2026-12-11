import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { githubMcpRoute } from '../src/lib/github-mcp.ts';
import { conformanceFixtures } from './mcp-conformance-fixtures.mjs';
import { resolveHarnessProfile } from './mcp-local-conformance-server.mjs';

// Contract tests for the test-only reference fixture profile. They prove the
// production route is unchanged when no fixtures are passed, and that the
// fixtures never reach the network.
const rateLimiter = { async limit() { return { success: true }; } };
const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};
const rpc = (method, params, name) => new Request('http://127.0.0.1:8787/mcp', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json',
    origin: 'http://127.0.0.1:8787',
    'MCP-Protocol-Version': '2026-07-28',
    'Mcp-Method': method,
    ...(name === undefined ? {} : { 'Mcp-Name': name }),
  },
  body: JSON.stringify({ jsonrpc: '2.0', id: 'fixture-contract', method, params: { ...params, _meta: modernMeta } }),
});

const withNoNetwork = async (callback) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('reference fixtures must not use the network'); };
  try {
    await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
};

test('the harness profile defaults to production and rejects unknown profiles', () => {
  assert.equal(resolveHarnessProfile(undefined), 'production');
  assert.equal(resolveHarnessProfile(''), 'production');
  assert.equal(resolveHarnessProfile('fixtures'), 'fixtures');
  assert.throws(() => resolveHarnessProfile('staging'), /Unknown MCP_LOCAL_CONFORMANCE_PROFILE/);
});

test('the deployed Worker never passes reference fixtures to the MCP route', async () => {
  const worker = await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(worker, /conformance-fixtures|McpConformanceFixtures|conformanceFixtures/);
  const calls = worker.match(/githubMcpRoute\([^)]*\)/g) ?? [];
  assert.deepEqual(calls, ['githubMcpRoute(request, env.MCP_RATE_LIMITER, env.GITHUB_MCP_READ_TOKEN)']);
});

test('without fixtures, sample names stay unknown on the production route', async () => {
  await withNoNetwork(async () => {
    const list = await (await githubMcpRoute(rpc('tools/list', {}), rateLimiter)).json();
    assert.equal(list.result.tools.some(tool => tool.name.startsWith('test_')), false);

    const call = await githubMcpRoute(rpc('tools/call', { name: 'test_simple_text', arguments: {} }, 'test_simple_text'), rateLimiter);
    assert.equal(call.status, 400);
    assert.deepEqual((await call.json()).error, { code: -32602, message: 'Unknown public tool name.' });

    const read = await (await githubMcpRoute(rpc('resources/read', { uri: 'test://static-text' }, 'test://static-text'), rateLimiter)).json();
    assert.equal(read.error.code, -32602);

    const prompt = await (await githubMcpRoute(rpc('prompts/get', { name: 'test_simple_prompt' }, 'test_simple_prompt'), rateLimiter)).json();
    assert.equal(prompt.error.code, -32602);
  });
});

test('with fixtures, the route serves sample content without network access', async () => {
  await withNoNetwork(async () => {
    const list = await (await githubMcpRoute(rpc('tools/list', {}), rateLimiter, undefined, conformanceFixtures)).json();
    const names = list.result.tools.map(tool => tool.name);
    assert.ok(names.includes('github_get_repository'), 'production tools stay listed');
    assert.ok(names.includes('test_simple_text'));

    const text = await (await githubMcpRoute(
      rpc('tools/call', { name: 'test_simple_text', arguments: {} }, 'test_simple_text'),
      rateLimiter, undefined, conformanceFixtures,
    )).json();
    assert.deepEqual(text.result.content, [{ type: 'text', text: 'This is a simple text response for testing.' }]);

    const failed = await (await githubMcpRoute(
      rpc('tools/call', { name: 'test_error_handling', arguments: {} }, 'test_error_handling'),
      rateLimiter, undefined, conformanceFixtures,
    )).json();
    assert.equal(failed.result.isError, true);

    const template = await (await githubMcpRoute(
      rpc('resources/read', { uri: 'test://template/123/data' }, 'test://template/123/data'),
      rateLimiter, undefined, conformanceFixtures,
    )).json();
    assert.match(template.result.contents[0].text, /123/);

    const prompt = await (await githubMcpRoute(
      rpc('prompts/get', { name: 'test_prompt_with_arguments', arguments: { arg1: 'a', arg2: 'b' } }, 'test_prompt_with_arguments'),
      rateLimiter, undefined, conformanceFixtures,
    )).json();
    assert.equal(prompt.result.messages[0].content.text, "Prompt with arguments: arg1='a', arg2='b'");
  });
});

test('fixture prompts reject unexpected arguments and foreign resource schemes', () => {
  const byName = name => conformanceFixtures.prompts.find(fixture => fixture.prompt.name === name);
  assert.equal(byName('test_prompt_with_arguments').get({ arg1: 'a', arg2: 'b', extra: 'c' }), null);
  assert.equal(byName('test_prompt_with_embedded_resource').get({ resourceUri: 'https://example.com/' }), null);
  assert.equal(byName('test_simple_prompt').get({ unexpected: true }), null);
  const template = conformanceFixtures.resourceTemplates[0];
  assert.equal(template.read('test://template/../../etc/data'), null);
  assert.equal(conformanceFixtures.complete({ type: 'ref/prompt', name: 'glorifier_tool_guide' }, { name: 'arg1', value: '' }), null);
});
