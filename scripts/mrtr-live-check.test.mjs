import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyLiveMrtr } from './mrtr-live-check.mjs';

const endpoint = 'https://glorifier.pages.dev/mcp';
const prompt = 'glorifier_tool_guide';
const tool = 'github_read_file';
const names = ['github_get_repository', 'github_list_open_pull_requests', 'github_list_workflow_runs', tool];
const meta = { 'io.modelcontextprotocol/serverInfo': { name: 'GLORIFIER GitHub Read-Only', version: '1.1.0' } };
const capabilities = { elicitation: { form: {} } };

function boundary(calls, options = {}) {
  return async (url, init) => {
    assert.equal(url, endpoint);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert(!new Headers(init.headers).has('authorization'));
    assert(!new Headers(init.headers).has('cookie'));
    const { id, method, params } = JSON.parse(init.body);
    calls.push({ id, method, params });
    assert.equal(init.headers['Mcp-Method'], method);
    assert.equal(init.headers['MCP-Protocol-Version'], '2026-07-28');
    assert.equal(params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
    assert.equal(init.headers.Origin, new URL(endpoint).origin);
    if (method === 'prompts/get') assert.equal(init.headers['Mcp-Name'], prompt);
    if (options.redirect) return new Response(null, { status: 302, headers: { Location: 'https://example.com' } });
    if (options.oversize) return new Response('x'.repeat(65537), { headers: { 'Content-Type': 'application/json' } });
    if (options.transport) throw new Error('PRIVATE transport content');
    const reply = (result, status = 200) => Response.json({ jsonrpc: '2.0', id: options.wrongId ? id + 1 : id, ...result }, { status });
    const complete = value => reply({ result: { resultType: 'complete', _meta: meta, ...value } });
    const error = (code, data) => reply({ error: { code, data, message: 'PRIVATE error detail' } }, 400);
    if (method === 'prompts/list') return complete({ prompts: [{ name: prompt, arguments: [{ name: 'name', required: Boolean(options.oldCatalog) }] }] });
    assert.equal(method, 'prompts/get');
    const caps = params._meta['io.modelcontextprotocol/clientCapabilities'];
    const answer = params.inputResponses?.tool_selection;
    const direct = params.arguments?.name;
    if (params.requestState !== undefined && !options.acceptUnexpectedState) return error(-32602);
    if (!direct && !caps.elicitation?.form && !options.ignoreCapability) return error(-32021, { requiredCapabilities: capabilities });
    if (!direct && !answer) return reply({ result: { resultType: options.oldHandler ? 'complete' : 'input_required', _meta: meta,
      ...(options.unexpectedState ? { requestState: 'unexpected' } : {}), inputRequests: { tool_selection: {
        method: 'elicitation/create', params: { mode: 'form', message: 'Select a public tool', requestedSchema: {
          type: 'object', required: ['name'], properties: { name: { type: 'string', enum: options.wrongEnum ? [...names, 'unsafe'] : names } },
        } },
      } } } });
    if (answer && ['cancel', 'decline'].includes(answer.action)) return complete({ messages: [{ role: 'user', content: {
      type: 'text', text: options.wrongCancel ? 'Tool executed.' : 'No public tool was selected. No tool was executed.',
    } }] });
    if (!direct && (!answer?.content || Object.keys(answer.content ?? {}).length !== 1 || !names.includes(answer.content.name)) && !options.acceptInvalid) return error(-32602);
    return complete({ messages: [{ role: 'user', content: { type: 'resource', resource: {
      uri: `glorifier://mcp/tools/${options.wrongTool ? 'github_get_repository' : tool}`, mimeType: 'application/json',
      text: JSON.stringify({ name: tool, annotations: { readOnlyHint: true, destructiveHint: false } }),
    } } }] });
  };
}

test('all seven independent checks pass only for a complete public prompt round-trip', async () => {
  const calls = [];
  const result = await verifyLiveMrtr({ fetchImpl: boundary(calls) });
  assert.equal(result.passed, 7);
  assert.equal(result.failed, 0);
  assert.equal(result.requests, 14);
  assert.equal(new Set(calls.map(c => c.id)).size, 14);
  assert(calls.every(c => ['prompts/list', 'prompts/get'].includes(c.method)));
  assert.equal(result.classification, 'OFFLINE_MRTR_NOT_LIVE_EVIDENCE');
});

for (const [option, check] of [
  ['oldCatalog', 'catalog_advertises_optional_selection'], ['oldHandler', 'form_elicitation_and_retry'],
  ['unexpectedState', 'form_elicitation_and_retry'], ['wrongEnum', 'form_elicitation_and_retry'],
  ['wrongTool', 'named_guide_remains_compatible'], ['ignoreCapability', 'missing_form_capability'],
  ['wrongCancel', 'decline_and_cancel'], ['acceptInvalid', 'invalid_selection_rejected'],
  ['acceptUnexpectedState', 'unexpected_state_rejected'],
]) {
  test(`fails closed: ${option}`, async () => {
    const evidence = await verifyLiveMrtr({ fetchImpl: boundary([], { [option]: true }) });
    assert(evidence.failed >= 1);
    assert.equal(evidence.checks.find(c => c.name === check)?.passed, false);
    assert(!JSON.stringify(evidence).includes('PRIVATE'));
  });
}

for (const option of ['redirect', 'oversize', 'transport', 'wrongId']) {
  test(`rejects all checks on ${option}`, async () => {
    const evidence = await verifyLiveMrtr({ fetchImpl: boundary([], { [option]: true }) });
    assert.equal(evidence.passed, 0);
    assert.equal(evidence.failed, 7);
    assert(!JSON.stringify(evidence).includes('PRIVATE'));
  });
}

test('rejects alternate targets before any request', async () => {
  await assert.rejects(verifyLiveMrtr({ targetUrl: 'https://example.com/mcp', fetchImpl: () => assert.fail('unexpected network') }), /exact public/);
});

test('rejects implicit transport without reaching fetch', async () => {
  await assert.rejects(verifyLiveMrtr(), /injected transport is required/);
});

test('the CLI rejects missing or incorrect live opt-in without network', () => {
  const script = fileURLToPath(new URL('./mrtr-live-check.mjs', import.meta.url));
  for (const args of [[], ['--live'], ['--live', 'https://example.com/mcp'], ['--live', endpoint, '--extra']]) {
    const out = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 3000 });
    assert.equal(out.status, 1, out.error?.message);
    assert.equal(out.stdout, '');
    assert.match(out.stderr, /requires --live and the exact approved endpoint/);
  }
});

for (const bodyCase of ['drained', 'oversize', 'wrong media']) {
  test(`releases response reader on ${bodyCase}, canceling only early exits`, async () => {
    const responses = [];
    const evidence = await verifyLiveMrtr({ fetchImpl: async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      const answer = params.inputResponses?.tool_selection;
      const capability = params._meta['io.modelcontextprotocol/clientCapabilities'];
      const rejectsInput = params.requestState !== undefined ||
        (answer?.action === 'accept' && answer?.content?.name !== tool) ||
        (answer?.action === 'accept' && Object.keys(answer.content ?? {}).length !== 1);
      const status = rejectsInput || (method === 'prompts/get' && !params.arguments && !capability.elicitation?.form) ? 400 : 200;
      let cancels = 0;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(bodyCase === 'oversize' ? ' '.repeat(65537) : '{'));
          if (bodyCase === 'drained') controller.close();
        },
        cancel() { cancels++; },
      });
      responses.push({ body, cancels: () => cancels });
      return new Response(body, {
        status,
        headers: { 'Content-Type': bodyCase === 'wrong media' ? 'text/plain' : 'application/json' },
      });
    } });
    assert.equal(evidence.passed, 0);
    assert(responses.length > 0);
    assert(responses.every(({ body, cancels }) => !body.locked && cancels() === (bodyCase === 'drained' ? 0 : 1)));
  });
}
