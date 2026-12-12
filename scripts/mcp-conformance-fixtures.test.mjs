import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { githubMcpRoute } from '../src/lib/github-mcp.ts';
import { conformanceFixtures, issueRequestState, verifyRequestState } from './mcp-conformance-fixtures.mjs';
import { resolveHarnessProfile } from './mcp-local-conformance-server.mjs';

// Contract tests for the test-only reference fixture profile. They prove the
// production route is unchanged when no fixtures are passed, and that the
// fixtures never reach the network.
const rateLimiter = { async limit() { return { success: true }; } };
const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};
const rpc = (method, params, name, meta = modernMeta) => new Request('http://127.0.0.1:8787/mcp', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json',
    origin: 'http://127.0.0.1:8787',
    'MCP-Protocol-Version': '2026-07-28',
    'Mcp-Method': method,
    ...(name === undefined ? {} : { 'Mcp-Name': name }),
  },
  body: JSON.stringify({ jsonrpc: '2.0', id: 'fixture-contract', method, params: { ...params, _meta: meta } }),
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

const allCapabilities = { ...modernMeta, 'io.modelcontextprotocol/clientCapabilities': {
  sampling: {}, elicitation: {}, roots: { listChanged: true },
} };
const callFixture = async (name, extra = {}, meta = allCapabilities) => {
  const response = await githubMcpRoute(
    rpc('tools/call', { name, arguments: {}, ...extra }, name, meta),
    rateLimiter, undefined, conformanceFixtures,
  );
  return { status: response.status, body: await response.json() };
};
const accept = content => ({ action: 'accept', content });

test('without fixtures, multi-round sample names stay unknown', async () => {
  await withNoNetwork(async () => {
    const call = await githubMcpRoute(rpc('tools/call', {
      name: 'test_input_required_result_elicitation', arguments: {},
    }, 'test_input_required_result_elicitation', allCapabilities), rateLimiter);
    assert.equal(call.status, 400);
    assert.equal((await call.json()).error.code, -32602);
  });
});

test('an elicitation fixture asks, re-asks for missing keys and completes with the answer', async () => {
  await withNoNetwork(async () => {
    const first = await callFixture('test_input_required_result_elicitation');
    assert.equal(first.status, 200);
    assert.equal(first.body.result.resultType, 'input_required');
    assert.equal(first.body.result.inputRequests.user_name.method, 'elicitation/create');
    assert.ok(first.body.result._meta);

    const wrongKey = await callFixture('test_input_required_result_elicitation', {
      inputResponses: { wrong_key: accept({ data: 'x' }) },
    });
    assert.equal(wrongKey.body.result.resultType, 'input_required');

    const done = await callFixture('test_input_required_result_elicitation', {
      inputResponses: { user_name: accept({ name: 'Alice' }), extra: accept({ foo: 'bar' }) },
    });
    assert.equal(done.body.result.resultType, 'complete');
    assert.deepEqual(done.body.result.content, [{ type: 'text', text: 'Hello, Alice!' }]);
  });
});

test('malformed input responses are protocol errors, never completed calls', async () => {
  await withNoNetwork(async () => {
    for (const inputResponses of [null, 'text', [1]]) {
      const response = await callFixture('test_input_required_result_elicitation', { inputResponses });
      assert.equal(response.status, 400);
      assert.equal(response.body.error.code, -32602);
    }
    const wrongShape = await callFixture('test_input_required_result_elicitation', { inputResponses: { user_name: 12345 } });
    assert.equal(wrongShape.body.error.code, -32602);
    const numericState = await callFixture('test_input_required_result_request_state', { requestState: 7 });
    assert.equal(numericState.body.error.code, -32602);
  });
});

test('signed request state round-trips and rejects any altered byte', async () => {
  await withNoNetwork(async () => {
    const first = await callFixture('test_input_required_result_request_state');
    const { requestState, inputRequests } = first.body.result;
    assert.equal(typeof requestState, 'string');
    const key = Object.keys(inputRequests)[0];
    const done = await callFixture('test_input_required_result_request_state', {
      inputResponses: { [key]: accept({ ok: true }) }, requestState,
    });
    assert.match(done.body.result.content[0].text, /state-ok/);

    // Declining or cancelling ends the call normally instead of raising an error.
    for (const action of ['decline', 'cancel']) {
      const declined = await callFixture('test_input_required_result_request_state', {
        inputResponses: { [key]: { action } }, requestState,
      });
      assert.equal(declined.status, 200);
      assert.equal(declined.body.result.resultType, 'complete');
      assert.equal(declined.body.result.content[0].text, 'No input was provided.');
    }

    const tampered = await callFixture('test_input_required_result_tampered_state');
    const forged = await callFixture('test_input_required_result_tampered_state', {
      inputResponses: { confirmation: accept({ ok: true }) },
      requestState: `${tampered.body.result.requestState}-TAMPERED`,
    });
    assert.equal(forged.status, 400);
    assert.equal(forged.body.error.code, -32602);

    // State issued for one tool is not accepted by another.
    const crossTool = await callFixture('test_input_required_result_tampered_state', {
      inputResponses: { confirmation: accept({ ok: true }) }, requestState,
    });
    assert.equal(crossTool.body.error.code, -32602);
  });
});

test('request state is bound to its tool, round and expiry', () => {
  const now = 1_000_000;
  const state = issueRequestState('tool_a', 1, now);
  assert.equal(verifyRequestState(state, 'tool_a', now), 1);
  assert.equal(verifyRequestState(state, 'tool_b', now), null);
  assert.equal(verifyRequestState(state, 'tool_a', now + 5 * 60_000 + 1), null);
  const [payload, mac] = state.split('.');
  const flipped = `${payload.slice(0, -1)}${payload.endsWith('A') ? 'B' : 'A'}.${mac}`;
  assert.equal(verifyRequestState(flipped, 'tool_a', now), null);
  assert.equal(verifyRequestState('a.b.c', 'tool_a', now), null);
  assert.equal(verifyRequestState('x'.repeat(2000), 'tool_a', now), null);
});

test('multi-round state changes each round and multiple inputs complete together', async () => {
  await withNoNetwork(async () => {
    const r1 = await callFixture('test_input_required_result_multi_round');
    const r2 = await callFixture('test_input_required_result_multi_round', {
      inputResponses: { step1: accept({ name: 'Alice' }) }, requestState: r1.body.result.requestState,
    });
    assert.equal(r2.body.result.resultType, 'input_required');
    assert.notEqual(r2.body.result.requestState, r1.body.result.requestState);
    const r3 = await callFixture('test_input_required_result_multi_round', {
      inputResponses: { step2: accept({ color: 'blue' }) }, requestState: r2.body.result.requestState,
    });
    assert.equal(r3.body.result.resultType, 'complete');
    // Replaying the first round's state with round-two answers asks again.
    const replay = await callFixture('test_input_required_result_multi_round', {
      inputResponses: { step2: accept({ color: 'blue' }) }, requestState: r1.body.result.requestState,
    });
    assert.equal(replay.body.result.resultType, 'input_required');

    const many = await callFixture('test_input_required_result_multiple_inputs');
    const methods = Object.values(many.body.result.inputRequests).map(request => request.method).sort();
    assert.deepEqual(methods, ['elicitation/create', 'roots/list', 'sampling/createMessage']);
    const all = await callFixture('test_input_required_result_multiple_inputs', {
      requestState: many.body.result.requestState,
      inputResponses: {
        user_name: accept({ name: 'Alice' }),
        greeting: { role: 'assistant', content: { type: 'text', text: 'Hi!' }, model: 'm', stopReason: 'endTurn' },
        client_roots: { roots: [{ uri: 'file:///test/root', name: 'Test Root' }] },
      },
    });
    assert.equal(all.body.result.resultType, 'complete');
  });
});

test('fixtures ask only through declared client capabilities', async () => {
  await withNoNetwork(async () => {
    const samplingOnly = { ...modernMeta, 'io.modelcontextprotocol/clientCapabilities': { sampling: {} } };
    const asked = await callFixture('test_input_required_result_capabilities', {}, samplingOnly);
    assert.deepEqual(Object.values(asked.body.result.inputRequests).map(request => request.method), ['sampling/createMessage']);

    const missing = await callFixture('test_missing_capability', {}, modernMeta);
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, -32021);
    assert.deepEqual(missing.body.error.data, { requiredCapabilities: { sampling: {} } });
    const served = await callFixture('test_missing_capability', {}, samplingOnly);
    assert.equal(served.body.result.resultType, 'complete');

    const logging = await callFixture('test_logging_tool', {}, modernMeta);
    assert.equal(logging.body.result.resultType, 'complete');
  });
});

test('a fixture prompt asks before it returns messages', async () => {
  await withNoNetwork(async () => {
    const get = async params => (await githubMcpRoute(
      rpc('prompts/get', { name: 'test_input_required_result_prompt', ...params }, 'test_input_required_result_prompt', allCapabilities),
      rateLimiter, undefined, conformanceFixtures,
    )).json();
    const first = await get({});
    assert.equal(first.result.resultType, 'input_required');
    const done = await get({ inputResponses: { user_context: accept({ context: 'test context' }) } });
    assert.equal(done.result.resultType, 'complete');
    assert.match(done.result.messages[0].content.text, /test context/);
    const malformed = await get({ inputResponses: null });
    assert.equal(malformed.error.code, -32602);
  });
});

test('list endpoints never answer with an input-required result', async () => {
  await withNoNetwork(async () => {
    for (const method of ['tools/list', 'prompts/list']) {
      const body = await (await githubMcpRoute(rpc(method, {}, undefined, allCapabilities), rateLimiter, undefined, conformanceFixtures)).json();
      assert.notEqual(body.result.resultType, 'input_required');
    }
  });
});
