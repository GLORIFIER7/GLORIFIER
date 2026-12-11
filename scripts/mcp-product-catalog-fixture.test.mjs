// Offline product-catalog coverage. This is not the official reference fixture.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubMcpRoute } from '../src/lib/github-mcp.ts';

const version = '2026-07-28';
const tool = 'github_get_repository';
const guide = 'glorifier_tool_guide';
const repoApi = 'https://api.github.com/repos/GLORIFIER7/GLORIFIER';

function fixture(t, { expectedReads = 0, expectedQuota = expectedReads } = {}) {
  const quota = t.mock.fn(async () => ({ success: true }));
  const upstream = t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.ok(expectedReads > 0, 'operation must not use upstream');
    const request = new Request(input, init);
    assert.equal(request.url, repoApi);
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.has('Authorization'), false);
    return Response.json({ name: 'GLORIFIER', full_name: 'GLORIFIER7/GLORIFIER' });
  });
  t.after(() => {
    assert.equal(upstream.mock.callCount(), expectedReads, 'upstream read count');
    assert.equal(quota.mock.callCount(), expectedQuota, 'quota allocation count');
  });
  let seq = 0;
  return async (method, params = {}, capabilities = {}, status = 200) => {
    const id = 'catalog-' + ++seq;
    const headers = new Headers({
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'MCP-Protocol-Version': version,
      'Mcp-Method': method,
      'CF-Connecting-IP': '192.0.2.1',
    });
    if (params.name ?? params.uri) headers.set('Mcp-Name', params.name ?? params.uri);
    const response = await githubMcpRoute(new Request('https://catalog.example.test/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': capabilities,
        },
      } }),
    }), { limit: quota });
    assert.equal(response.status, status);
    assert.match(response.headers.get('Content-Type'), /^application\/json\b/);
    const envelope = await response.json();
    assert.equal(envelope.jsonrpc, '2.0');
    assert.equal(envelope.id, id);
    assert.notEqual(Object.hasOwn(envelope, 'error'), Object.hasOwn(envelope, 'result'));
    return envelope;
  };
}

test('discover and list the fixed read-only catalog, then call one actual tool', async t => {
  const rpc = fixture(t, { expectedReads: 1 });
  const discovery = (await rpc('server/discover')).result;
  assert.ok(discovery.supportedVersions.includes(version));
  assert.deepEqual(Object.keys(discovery.capabilities).sort(), ['completions', 'prompts', 'resources', 'tools']);
  const listed = (await rpc('tools/list')).result.tools;
  assert.deepEqual(listed.map(entry => entry.name), [
    tool, 'github_list_open_pull_requests', 'github_list_workflow_runs', 'github_read_file',
  ]);
  assert.ok(listed.every(entry => entry.annotations.readOnlyHint && !entry.annotations.destructiveHint));
  const call = (await rpc('tools/call', { name: tool, arguments: { public_context: 'mixed' } })).result;
  assert.equal(call.resultType, 'complete');
  assert.notEqual(call.isError, true);
  assert.deepEqual(call.content.map(entry => entry.type), ['text', 'image', 'audio', 'resource']);
  assert.equal(JSON.parse(call.content[0].text).full_name, 'GLORIFIER7/GLORIFIER');
});

test('listed resources return original text and binary representations', async t => {
  const rpc = fixture(t);
  const { resources } = (await rpc('resources/list')).result;
  assert.deepEqual(resources.map(entry => entry.mimeType).sort(), ['audio/wav', 'image/png', 'text/plain']);
  for (const { uri, mimeType } of resources) {
    const [entry] = (await rpc('resources/read', { uri })).result.contents;
    assert.equal(entry.uri, uri);
    assert.equal(entry.mimeType, mimeType);
    if (mimeType === 'text/plain') {
      assert.ok(entry.text.length > 0);
    } else {
      const bytes = Buffer.from(entry.blob, 'base64');
      if (mimeType === 'image/png') assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      else assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WAVE');
    }
  }
});

test('resource template and prompt completions use the real catalog', async t => {
  // Completion consumes local quota by design, but must not call upstream.
  const rpc = fixture(t, { expectedQuota: 2 });
  const { resourceTemplates } = (await rpc('resources/templates/list')).result;
  assert.ok(resourceTemplates.length > 0, 'catalog must expose at least one resource template');
  const [template] = resourceTemplates;
  const uri = template.uriTemplate.replace('{name}', tool);
  const [item] = (await rpc('resources/read', { uri })).result.contents;
  assert.equal(JSON.parse(item.text).name, tool);
  const listed = (await rpc('prompts/list')).result.prompts;
  assert.equal(listed.find(p => p.name === guide)?.arguments?.[0]?.name, 'name');
  for (const ref of [{ type: 'ref/resource', uri: template.uriTemplate }, { type: 'ref/prompt', name: guide }]) {
    const params = { ref, argument: { name: 'name', value: 'github_get_' } };
    assert.deepEqual((await rpc('completion/complete', params)).result.completion,
      { values: [tool], total: 1, hasMore: false });
  }
});

test('prompt needs actual elicitation capability, then accepts a form selection', async t => {
  const rpc = fixture(t);
  const params = { name: guide };
  const denied = (await rpc('prompts/get', params, {}, 400)).error;
  assert.equal(denied.code, -32021);
  assert.deepEqual(denied.data.requiredCapabilities, { elicitation: { form: {} } });
  const client = { elicitation: { form: {} } };
  const pending = (await rpc('prompts/get', params, client)).result;
  assert.equal(pending.resultType, 'input_required');
  assert.equal(pending.inputRequests.tool_selection.method, 'elicitation/create');
  assert.ok(pending.inputRequests.tool_selection.params.requestedSchema.properties.name.enum.includes(tool));
  const accepted = (await rpc('prompts/get', {
    ...params, inputResponses: { tool_selection: { action: 'accept', content: { name: tool } } },
  }, client)).result;
  assert.equal(accepted.resultType, 'complete');
  assert.ok(accepted.messages.some(msg => msg.content.type === 'resource' &&
    JSON.parse(msg.content.resource.text).name === tool));
  const declined = (await rpc('prompts/get', {
    ...params, inputResponses: { tool_selection: { action: 'decline' } },
  }, client)).result;
  assert.equal(declined.resultType, 'complete');
  assert.match(declined.messages[0].content.text, /no tool was executed/i);
});

test('unknown tool is a correlated protocol error, not an execution result', async t => {
  const rpc = fixture(t);
  const { error } = await rpc('tools/call', { name: 'unlisted_fixture_tool', arguments: {} }, {}, 400);
  assert.equal(error.code, -32602);
});
