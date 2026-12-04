import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyLiveCapabilities } from './mcp-live-capabilities.mjs';

// Real public asset bytes from the reviewed multimedia patch; no network or
// production endpoint is contacted by these diagnostic-client unit tests.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAABmJLR0QA/wD/AP+gvaeTAAAF+UlEQVR4nO2bb0wTZxzHv8/T1jYwJ7RIUcDNoEHCCBgGrIIsZpsb7oUmZmYEhG0ke2GyTWMcbMuSabLMzUz2J/HVdE4xbCEuZjqXmJA5hHSoRImrSuZwE1FBWgSUFdresxdyUHq99q7X3g3k867PPc8939+3z/Pcc8+vJQhBYknVEsphPaPsZTA8CSANQHyoNppDyBAY+wcElwlHvncO/fsLHE3jotWDFZqLKtKgoztBUA1AFzOx6tBHCHvX2dpwGAALvCgwwLK6cgPjyGEAj6mhTjUYafYyw6Zh+36Xf/E0A8wlle+Akb0AqKri1OMydPqXXC3f9vAFkwZMfPNHMXuD5+libnfRYEfTEDARrLmoIm1i2M/24AEgk5hM+/kPDwM26HZhts350Gy0rKpaDwAksaRqCWGsGzN/tZfLVZehJ4dSjm3Aoxc8AKwwe9LWUEZQprUS7aCbKAOWaS1DO1ghJUCK1jI0g5An9Ihw9U9NtkCvC710eH0+9PY7I7m9Ov0wtkAvtw0hBAc+fhtrbXmS6recd6Dmw68x6h6T1U+cyYhvdr2FZwuyJdU/Zb+INz74CowJtvshkb3xSTYnSA4eAEqfzsah3dsQZzJKbhNnMuLQ7m2SgweAtbY8JJsTJNfnkW3APIP8J6YtN1OyCXzwttxM2f1Eok32FAhk49ZPcLv/nqCcUoo9O16bDIQ3oaquXnQ6BAve3tmFHXsOguM4Qf1FyQk4+sV7ivQrNqC3z4WeOwNBr1XV1U8LyJabidaG3fj17CV4fb7pQnQ6rCnMgdUyNYztnV0hDeOY0BS5KDYgFKPuMYEJVksCXi1bHbZtuOCjhew1YNzjC/k5EN6Eu64hyX3cdQ1JCl6ulmDIHgH9rns4Zb+ItbY8nLJfRL9LOP8DGXWPoaXDgY0vrAIAXO/tQ9uFK9PqFK/MwtJUKwCgpcMh6ZuPREsgsg1gjOH197+E1ZKIPueg5HY+39R8PXfpT9R+/t206/W1NZMG+NeNhRZ/Ij4AibTDWKBEy6NwAhSSOQO0FqA1cwZoLUBrYroTFIUQ5Bc/hyXLswAAN65dAUjQLF3MUd0ADwcMWlbixVdKJ8uy8gox6BmBhwMMKo/JqBhgMs7DlvJ1sFoWiNbJz3549PjHAIHXMF9w3WuYD8cAh7xkhvzsZfh0e7XovfqcQ9jXeBLuMdGkr2SiYsCW8nXYXr1eUt1bD8SH+q0HBHlgyEhPQUZ6+KPKvQePSdYoxtwiGI2b7Gs8CQAhp4AtdwUy0lOwOJ7h7+Hgo2Bx/MPzvL967sDeeVX0XvwUiAZRMcA9Nh52ONbX1iAjPQVPJTGcvTEiWAf0nhFkJ8UBADoc1wQvS7FC9aeAgQKJzgtoOHN92mOwsmQpDLRYbTka7QMYQ0dbMzramieLKotrNJHyyC+CcwZoLUBr5gzQWoDWRGyA1ZIYTR2KUKJFUXZYTkZWp5vyuiBnueBlpyBnedC6sdDij2wD/LPDfEY23KlsnMmI0vypTO/SVOvkEXgwSvOzEWcyhs0NRKIlEMXZ4XAZWT7hudAs/p4QyELzAknZZLlaghHTnWCwbG+f856k5KiUbHI0UGxAqtUMSoQDKTA9DoRPeAYaxpsQKj2uFGIu3ixr1UhPScLvjXtkdyQ126vkBxLPlO8QTdWLoTg7LAU5qW4+m2zv7JLdTyTaZBvAZ2Sl8ts5h+x5zJvQct4huU2k2WHZU4BnVvxMDoB+4j820p9REygN7H/SzzAFYz3h681ablEA7Vqr0JBuCg5NWqvQCsbYCeoy9jQDkP/Mmfl4iY8dpzh92ksoq9Najfqw/a72IzcpADjPNBwD8KPGitRkmFLsBPw2QjqDuxqA9J3HzIVjBJUDZxpuA34G3D3ddB86fRmAy5pJiz0cYWTrYOvh43yBIEn3uK3GrKfjPwB4XlVpsWeYEVIx2HrohH+hWK6aWEo2VzKGzzDz/1LjBcMBqmMf8cPen9C/S8l/05BkGi3jCCkHQxGARQBMMRIaLe4DuAmgmxHyM/H4fnK1H7kpVvk/7CBoLVdkC9YAAAAASUVORK5CYII=';
const wav = 'UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAACAgICBgYKCgoODfHx8e3t6enp5eYiIiImJioqKi4t0dHRzc3JycnFxkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwkJCQkJCQkJCQkHBwcHBwcHBwcHCQkJCQkJCQkJCQcHBwcHBwcHBwcJCQkJCQkJCQkJBwcHBwcHBwcHBwj4+Ojo6NjYyMjHV1dnZ2d3d4eHiHh4aGhoWFhISEfX1+fn5/f4CAgA==';
const scope = 'glorifier://mcp/scope';
const icon = 'glorifier://mcp/media/interoperability-icon.png';
const tone = 'glorifier://mcp/media/reference-tone.wav';
const name = 'github_get_repository';
const schema = `glorifier://mcp/tools/${name}`;
const tools = [name, 'github_list_open_pull_requests', 'github_list_workflow_runs', 'github_read_file'].map(name => ({ name, annotations: { readOnlyHint: true, destructiveHint: false } }));
const guideName = 'github_read_file';
const guideSchema = `glorifier://mcp/tools/${guideName}`;
const scopeText = 'Stateless, read-only access to the public GLORIFIER7/GLORIFIER repository.';
const media = [{ type: 'image', mimeType: 'image/png', data: png }, { type: 'audio', mimeType: 'audio/wav', data: wav }];
function boundary(options = {}) {
  return async (url, init) => {
    assert.equal(url, 'https://glorifier.pages.dev/mcp');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.method, 'POST');
    const { method, id, params } = JSON.parse(init.body);
    assert.equal(init.headers['Mcp-Method'], method);
    assert.equal(init.headers['MCP-Protocol-Version'], '2026-07-28');
    if (params.uri || params.name) assert.equal(init.headers['Mcp-Name'], params.uri || params.name);
    const result = { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'test boundary' } } };
    switch (method) {
      case 'tools/list': result.tools = tools; break;
      case 'resources/templates/list': result.resourceTemplates = [{ uriTemplate: 'glorifier://mcp/tools/{name}' }]; break;
      case 'resources/list': result.resources = [scope, icon, tone].map(uri => ({ uri })); break;
      case 'resources/read': {
        const contents = { [schema]: { mimeType: 'application/json', text: JSON.stringify(tools[0]) }, [scope]: { mimeType: 'text/plain', text: scopeText }, [icon]: { mimeType: 'image/png', blob: options.badPng ? 'AAAA' : png }, [tone]: { mimeType: 'audio/wav', blob: wav } };
        result.contents = [{ uri: params.uri, ...contents[params.uri] }]; break;
      }
      case 'prompts/list':
        result.prompts = ['glorifier_access_scope', 'glorifier_tool_guide', 'glorifier_public_media_guide'].map(name => ({
          name, ...(name === 'glorifier_tool_guide' ? { arguments: [{ name: 'name', required: false }] } : {}),
        }));
        break;
      case 'prompts/get': {
        if (params.name === 'glorifier_public_media_guide') {
          result.messages = media.map(content => ({ role: 'user', content }));
          break;
        }
        const response = params.inputResponses?.tool_selection;
        const caps = params._meta['io.modelcontextprotocol/clientCapabilities'];
        if (!params.arguments && !caps.elicitation?.form && !options.acceptsMissingCapability) {
          return Response.json({
            jsonrpc: '2.0', id, error: { code: options.wrongCapabilityError ? -32602 : -32021,
              message: 'PRIVATE server detail', data: { requiredCapabilities: { elicitation: { form: {} } } } },
          }, { status: 400 });
        }
        if (response?.action === 'decline' || response?.action === 'cancel') {
          result.messages = [{ role: 'user', content: { type: 'text', text: 'No tool was executed.' } }];
        } else if (params.arguments || response?.action === 'accept' || options.skipsElicitation ||
            (options.skipsRetry && params.inputResponses)) {
          const selected = params.arguments?.name ?? response?.content?.name;
          const tool = tools.find(tool => tool.name === selected);
          const uri = selected === name ? schema : guideSchema;
          result.messages = options.missingGuideResource && response ? [] : [{ role: 'user', content: { type: 'resource', resource: {
            uri: options.wrongSelectedGuide && response ? schema : uri,
            mimeType: 'application/json', text: JSON.stringify(tool),
          } } }];
        } else {
          result.resultType = 'input_required';
          result.inputRequests = { tool_selection: { method: 'elicitation/create', params: {
            mode: 'form', message: 'Choose a tool.',
            requestedSchema: { type: 'object', required: ['name'], properties: {
              name: { type: 'string', enum: tools.map(tool => tool.name) },
            } },
          } } };
        }
        break;
      }
      case 'completion/complete': result.completion = { values: [name] }; break;
      case 'tools/call': {
        result.content = [{ type: 'text', text: JSON.stringify({ full_name: 'GLORIFIER7/GLORIFIER' }) }, ...media, { type: 'resource', resource: { uri: scope, text: scopeText } }];
        if (options.noSse) return Response.json({ jsonrpc: '2.0', id, result });
        const token = options.wrongToken ? 'foreign' : params._meta.progressToken;
        const frames = [0, 1, 2].map(progress => ({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress, total: 2 } }));
        frames.push({ jsonrpc: '2.0', id, result });
        if (options.duplicateFinal) frames.push(frames.at(-1));
        return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      default: throw new Error('Unexpected diagnostic request');
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  };
}

test('all seven scoped capability checks pass on a valid controlled HTTP boundary', async () => {
  const result = await verifyLiveCapabilities({ fetchImpl: boundary() });
  assert.equal(result.passed, 7);
  assert.equal(result.failed, 0);
  assert.equal(result.checks.find(check => check.name === 'prompt_input_roundtrip')?.passed, true);
  assert.equal(result.classification, 'SCOPED_PRODUCT_CAPABILITY_CHECKS_NOT_OFFICIAL_CONFORMANCE');
});
for (const [option, check] of [['badPng', 'binary_png_resource'], ['wrongToken', 'mixed_media_and_request_scoped_sse_progress'], ['noSse', 'mixed_media_and_request_scoped_sse_progress'], ['duplicateFinal', 'mixed_media_and_request_scoped_sse_progress']]) {
  test(`fails closed for ${option}`, async () => {
    const result = await verifyLiveCapabilities({ fetchImpl: boundary({ [option]: true }) });
    assert.equal(result.failed, 1);
    assert.equal(result.checks.find(item => item.name === check)?.passed, false);
  });
}
test('rejects a nonallowlisted target before making a request', async () => {
  await assert.rejects(verifyLiveCapabilities({ targetUrl: 'https://example.com/mcp', fetchImpl: () => assert.fail('unexpected network request') }), /exact public/);
});
test('redirects and HTTP errors cannot produce passing capability evidence', async () => {
  const result = await verifyLiveCapabilities({ fetchImpl: async () => new Response(null, { status: 301, headers: { Location: 'https://example.com' } }) });
  assert.equal(result.passed, 0);
  assert.equal(result.failed, 7);
});

test('failure evidence distinguishes assertion, HTTP, transport, timeout and invalid result without leaking input', async () => {
  const secret = 'SECRET-response-body-and-token';
  const cases = [
    [boundary({ badPng: true }), 'binary_png_resource', 'assertion_failed'],
    [async () => new Response(secret, { status: 503 }), 'catalog_and_schema_template', 'http_503'],
    [async () => { throw new Error(secret); }, 'catalog_and_schema_template', 'request_failed'],
    [async () => { throw new DOMException(secret, 'TimeoutError'); }, 'catalog_and_schema_template', 'request_timeout'],
    [async () => new Response(secret, { headers: { 'content-type': 'application/json' } }), 'catalog_and_schema_template', 'malformed_response'],
    ...[null, false, [], 'secret', undefined].map(value => [async (_url, init) => Response.json({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: value }), 'catalog_and_schema_template', 'invalid_result']),
  ];
  for (const [fetchImpl, check, reason] of cases) {
    const evidence = await verifyLiveCapabilities({ fetchImpl });
    assert.equal(evidence.checks.find(item => item.name === check)?.failureReason, reason);
    assert(!JSON.stringify(evidence).includes(secret));
  }
});

// The first body fragment is delivered after headers, then the transport fails.
for (const [label, makeError, reason] of [
  ['connection reset', () => new TypeError('PRIVATE transport detail'), 'request_failed'],
  ['timeout', () => new DOMException('PRIVATE timeout detail', 'TimeoutError'), 'request_timeout'],
  ['abort', () => new DOMException('PRIVATE abort detail', 'AbortError'), 'request_timeout'],
]) {
  test(`classifies post-header ${label} without exposing transport details`, async () => {
    const fetchImpl = async () => {
      let first = true;
      return new Response(new ReadableStream({
        pull(controller) {
          if (first) {
            first = false;
            controller.enqueue(new TextEncoder().encode('{"jsonrpc":'));
          } else {
            controller.error(makeError());
          }
        },
      }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json' } });
    };
    const evidence = await verifyLiveCapabilities({ fetchImpl });
    assert.equal(evidence.failed, 7);
    assert(evidence.checks.every(check => check.failureReason === reason));
    assert(!JSON.stringify(evidence).includes('PRIVATE'));
  });
}

test('invalid UTF-8 and invalid JSON remain malformed response failures', async () => {
  for (const body of [new Uint8Array([0xff]), '{"invalid":']) {
    const evidence = await verifyLiveCapabilities({ fetchImpl: async (_url, init) => {
      const streaming = JSON.parse(init.body).method === 'tools/call';
      return new Response(streaming && typeof body === 'string' ? `data: ${body}\n\n` : body, {
        headers: { 'content-type': streaming ? 'text/event-stream' : 'application/json' },
      });
    } });
    assert.equal(evidence.failed, 7);
    assert(evidence.checks.every(check => check.failureReason === 'malformed_response'));
  }
});

for (const option of ['skipsElicitation', 'skipsRetry', 'wrongSelectedGuide', 'acceptsMissingCapability', 'wrongCapabilityError', 'missingGuideResource']) {
  test(`reports a failed prompt round-trip for ${option} without calling a tool`, async () => {
    let toolCalls = 0;
    const mock = boundary({ [option]: true });
    const result = await verifyLiveCapabilities({ fetchImpl: (url, init) => {
      if (JSON.parse(init.body).method === 'tools/call') toolCalls++;
      return mock(url, init);
    } });
    assert.equal(result.checks.find(check => check.name === 'prompt_input_roundtrip')?.passed, false);
    assert.equal(result.failed, 1);
    assert.equal(result.checks.find(check => check.name === 'prompt_input_roundtrip')?.failureReason,
      option === 'acceptsMissingCapability' ? 'http_200' : 'assertion_failed');
    assert(!JSON.stringify(result).includes('PRIVATE server detail'));
    assert.equal(toolCalls, 1, 'only the existing multimedia check calls a tool');
  });
}
