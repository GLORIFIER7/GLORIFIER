import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const ENDPOINT = 'https://glorifier.pages.dev/mcp';
const VERSION = '2026-07-28';
const PROMPT = 'glorifier_tool_guide';
const TOOL = 'github_read_file';
const TOOLS = ['github_get_repository', 'github_list_open_pull_requests', 'github_list_workflow_runs', TOOL];
const META = 'io.modelcontextprotocol/serverInfo';
const FORM = { elicitation: { form: {} } };
const MAX_BYTES = 65536;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function readJson(response) {
  assert(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '', drained = false;
  try {
    assert.equal((response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase(), 'application/json');
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        drained = true;
        return JSON.parse(text + decoder.decode());
      }
      bytes += value.byteLength;
      assert(bytes <= MAX_BYTES);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    if (!drained) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function verifyLiveMrtr({ targetUrl = ENDPOINT, fetchImpl } = {}) {
  return verifyMrtr(targetUrl, fetchImpl, false);
}

async function verifyMrtr(targetUrl, fetchImpl, live) {
  assert.equal(targetUrl, ENDPOINT, 'Only the exact public GLORIFIER endpoint is permitted');
  assert.equal(typeof fetchImpl, 'function', 'An injected transport is required for offline verification');
  let id = 0;
  const checks = [];
  async function call(params = {}, capabilities = FORM, expectedStatus = 200, errorCode, method = 'prompts/get') {
    const requestId = ++id;
    const headers = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
      Origin: new URL(ENDPOINT).origin, 'MCP-Protocol-Version': VERSION, 'Mcp-Method': method };
    if (method === 'prompts/get') headers['Mcp-Name'] = PROMPT;
    const response = await fetchImpl(ENDPOINT, { method: 'POST', headers, redirect: 'manual', credentials: 'omit',
      signal: AbortSignal.timeout(15000), body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method,
        params: { ...(method === 'prompts/get' ? { name: PROMPT } : {}), ...params, _meta: {
          'io.modelcontextprotocol/protocolVersion': VERSION, 'io.modelcontextprotocol/clientCapabilities': capabilities,
        } } }) });
    if (response.status !== expectedStatus) {
      await response.body?.cancel().catch(() => {});
      assert.fail('Unexpected HTTP status');
    }
    const envelope = await readJson(response);
    assert(record(envelope));
    assert.equal(envelope.jsonrpc, '2.0');
    assert.equal(envelope.id, requestId);
    if (errorCode !== undefined) {
      assert(!Object.hasOwn(envelope, 'result'));
      assert(record(envelope.error));
      assert.equal(envelope.error.code, errorCode);
      return envelope.error;
    }
    assert(!Object.hasOwn(envelope, 'error'));
    assert(record(envelope.result));
    assert(record(envelope.result._meta?.[META]));
    return envelope.result;
  }
  const selection = content => ({ inputResponses: { tool_selection: { action: 'accept', content } } });
  function pending(result) {
    assert.equal(result.resultType, 'input_required');
    assert(!Object.hasOwn(result, 'requestState'));
    assert.deepEqual(Object.keys(result.inputRequests), ['tool_selection']);
    const request = result.inputRequests.tool_selection;
    assert.equal(request.method, 'elicitation/create');
    assert.equal(request.params.mode, 'form');
    assert.equal(typeof request.params.message, 'string');
    assert(request.params.message.length > 0);
    assert.equal(request.params.requestedSchema.type, 'object');
    assert.deepEqual(request.params.requestedSchema.required, ['name']);
    assert.equal(request.params.requestedSchema.properties.name.type, 'string');
    assert.deepEqual(request.params.requestedSchema.properties.name.enum, TOOLS);
  }
  function complete(result) {
    assert.equal(result.resultType, 'complete');
    assert(!Object.hasOwn(result, 'inputRequests'));
    assert(!Object.hasOwn(result, 'requestState'));
    assert(Array.isArray(result.messages));
  }
  function guide(result) {
    complete(result);
    const resource = result.messages.find(m => m.content?.type === 'resource')?.content.resource;
    assert(resource && typeof resource === 'object');
    assert.equal(resource.uri, `glorifier://mcp/tools/${TOOL}`);
    assert.equal(resource.mimeType, 'application/json');
    const schema = JSON.parse(resource.text);
    assert.equal(schema.name, TOOL);
    assert.equal(schema.annotations?.readOnlyHint, true);
    assert.equal(schema.annotations?.destructiveHint, false);
  }
  async function check(name, operation) {
    try { await operation(); checks.push({ name, passed: true }); }
    catch { checks.push({ name, passed: false, failureReason: 'verification_failed' }); }
  }
  await check('catalog_advertises_optional_selection', async () => {
    const result = await call({}, {}, 200, undefined, 'prompts/list');
    assert.equal(result.resultType, 'complete');
    const item = result.prompts.find(p => p.name === PROMPT);
    assert.equal(item?.arguments?.find(a => a.name === 'name')?.required, false);
  });
  await check('form_elicitation_and_retry', async () => {
    pending(await call());
    pending(await call({ inputResponses: {} }));
    guide(await call(selection({ name: TOOL })));
  });
  await check('named_guide_remains_compatible', async () => guide(await call({ arguments: { name: TOOL } }, {})));
  await check('missing_form_capability', async () => {
    for (const caps of [{}, { elicitation: { url: {} } }]) {
      const error = await call({}, caps, 400, -32021);
      assert.deepEqual(error.data?.requiredCapabilities, FORM);
    }
  });
  await check('decline_and_cancel', async () => {
    for (const action of ['decline', 'cancel']) {
      const result = await call({ inputResponses: { tool_selection: { action } } });
      complete(result);
      assert.equal(result.messages.length, 1);
      assert.equal(result.messages[0].content.type, 'text');
      assert.match(result.messages[0].content.text, /No tool was executed\./);
    }
  });
  // Keep malformed-input checks in local tests; production only checks the
  // bounded public prompt contract, without invoking tools or attaching credentials.
  if (!live) {
    await check('invalid_selection_rejected', async () => {
      for (const content of [{ name: 'not-a-public-tool' }, {}, { name: TOOL, extra: true }]) {
        await call(selection(content), FORM, 400, -32602);
      }
    });
    await check('unexpected_state_rejected', async () => {
      await call({ requestState: 'unexpected' }, FORM, 400, -32602);
      await call({ ...selection({ name: TOOL }), requestState: 'unexpected' }, FORM, 400, -32602);
    });
  }
  const passed = checks.filter(c => c.passed).length;
  return { endpoint: ENDPOINT, protocolVersion: VERSION, requests: id, checks, passed, failed: checks.length - passed,
    classification: live ? 'SCOPED_LIVE_MRTR_NOT_OFFICIAL_CONFORMANCE' : 'OFFLINE_MRTR_NOT_LIVE_EVIDENCE' };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [flag, endpoint, ...unexpected] = process.argv.slice(2);
  if (flag !== '--live' || endpoint !== ENDPOINT || unexpected.length) {
    console.error('MRTR live verification requires --live and the exact approved endpoint');
    process.exitCode = 1;
  } else {
    verifyMrtr(endpoint, globalThis.fetch, true).then(result => {
      console.log(JSON.stringify(result, null, 2));
      if (result.failed) process.exitCode = 1;
    }).catch(() => { console.error('MRTR verification failed before completion'); process.exitCode = 1; });
  }
}
