// Scoped, read-only verification of the actual GLORIFIER MCP catalog.
// Deliberately separate from the pinned official runner and its score.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ENDPOINT = 'https://glorifier.pages.dev/mcp';
const VERSION = '2026-07-28';
const SCOPE = 'glorifier://mcp/scope';
const PNG = 'glorifier://mcp/media/interoperability-icon.png';
const WAV = 'glorifier://mcp/media/reference-tone.wav';
const TOOL = 'github_get_repository';
const SCHEMA = `glorifier://mcp/tools/${TOOL}`;
const GUIDE = 'glorifier_tool_guide';
const GUIDE_TOOL = 'github_read_file';
const GUIDE_TOOLS = [TOOL, 'github_list_open_pull_requests', 'github_list_workflow_runs', GUIDE_TOOL];
const FORM = { elicitation: { form: {} } };
const META = 'io.modelcontextprotocol/serverInfo';
const MAX_BYTES = 2_000_000;
const PNG_HASH = '1950ab3dae9953a6fa14e2cae5444a8aab41f0e544db643c0e7b55d336cbf099';
const WAV_HASH = 'af3d5aad6de92ab10a264357ac494c7f353549f0fcb70719fd313007996f8ea3';

// Only emit fixed categories or numeric HTTP status; never serialize exception
// messages, response bodies, headers, credentials or assertion actual/expected.
class DiagnosticFailure extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
function requestFailure(error) {
  return new DiagnosticFailure(error instanceof DOMException &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
    ? 'request_timeout' : 'request_failed');
}
function failureReason(error) {
  if (error instanceof DiagnosticFailure) return error.reason;
  if (error instanceof assert.AssertionError) return 'assertion_failed';
  if (error instanceof SyntaxError || error instanceof TypeError) return 'malformed_response';
  return 'unexpected_failure';
}

async function boundedText(response) {
  assert(response.body, 'Missing response body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', bytes = 0;
  function decodeBody(value, options) {
    try { return decoder.decode(value, options); }
    catch (error) {
      if (error instanceof TypeError || error instanceof DOMException) {
        throw new DiagnosticFailure('malformed_response');
      }
      throw error;
    }
  }
  try {
    while (true) {
      let chunk;
      try { chunk = await reader.read(); }
      catch (error) { throw requestFailure(error); }
      const { done, value } = chunk;
      if (done) return text + decodeBody();
      bytes += value.byteLength;
      assert(bytes <= MAX_BYTES, 'Response exceeds diagnostic byte limit');
      text += decodeBody(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseFrames(text) {
  return text.split(/\r?\n\r?\n/).flatMap(event => {
    const lines = event.split(/\r?\n/).filter(line => line.startsWith('data:'));
    return lines.length ? [JSON.parse(lines.map(line => line.slice(5).replace(/^ /, '')).join('\n'))] : [];
  });
}

function verifyBytes(value, expectedHash, mime, expectedMime) {
  assert.equal(mime, expectedMime);
  assert(typeof value === 'string' && value.length > 0 && value.length < 20_000, 'Invalid media encoding');
  const bytes = Buffer.from(value, 'base64');
  assert.equal(bytes.toString('base64'), value, 'Noncanonical base64');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedHash, 'Unexpected media digest');
  if (expectedMime === 'image/png') {
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), 64);
    assert.equal(bytes.readUInt32BE(20), 64);
  } else {
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
    assert.equal(bytes.readUInt16LE(20), 1);
    assert.equal(bytes.readUInt32LE(24), 8000);
  }
  return bytes.length;
}

export async function verifyLiveCapabilities({ targetUrl = ENDPOINT, fetchImpl = globalThis.fetch } = {}) {
  assert.equal(targetUrl, ENDPOINT, 'Only the exact public GLORIFIER MCP endpoint is permitted');
  const checks = [];
  let id = 0;
  async function rpc(method, params = {}, {
    stream = false, progressToken, capabilities = {}, resultType = 'complete',
    expectedStatus = 200, expectedErrorCode,
  } = {}) {
    const requestId = ++id;
    const metadata = {
      'io.modelcontextprotocol/protocolVersion': VERSION,
      'io.modelcontextprotocol/clientCapabilities': capabilities,
      ...(progressToken === undefined ? {} : { progressToken }),
    };
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': VERSION, 'Mcp-Method': method, Origin: new URL(ENDPOINT).origin };
    if (typeof params.name === 'string') headers['Mcp-Name'] = params.name;
    else if (typeof params.uri === 'string') headers['Mcp-Name'] = params.uri;
    let response;
    try {
      response = await fetchImpl(ENDPOINT, { method: 'POST', headers, redirect: 'manual',
        signal: AbortSignal.timeout(15_000), body: JSON.stringify({ jsonrpc: '2.0', id: requestId,
          method, params: { ...params, _meta: metadata } }) });
    } catch (error) {
      throw requestFailure(error);
    }
    if (response.status !== expectedStatus) {
      const status = response.status;
      await response.body?.cancel().catch(() => {});
      throw new DiagnosticFailure(Number.isInteger(status) && status >= 100 && status <= 599
        ? `http_${status}` : 'invalid_http_status');
    }
    const type = (response.headers.get('content-type') || '').split(';')[0].trim();
    const raw = await boundedText(response);
    if (stream) assert.equal(type, 'text/event-stream', 'Expected SSE transport');
    assert(['application/json', 'text/event-stream'].includes(type), 'Unexpected response type');
    const frames = type === 'text/event-stream' ? parseFrames(raw) : [JSON.parse(raw)];
    assert(frames.every(frame => frame?.jsonrpc === '2.0'), 'Invalid JSON-RPC frame');
    const matching = frames.filter(frame => frame.id === requestId);
    assert.equal(matching.length, 1, 'Missing or duplicate final response ID');
    const final = matching[0];
    if (expectedErrorCode !== undefined) {
      assert.equal(type, 'application/json');
      assert(!Object.hasOwn(final, 'result'));
      assert.equal(final.error?.code, expectedErrorCode);
      assert.equal(typeof final.error.message, 'string');
      return { error: final.error };
    }
    assert.equal(final.error, undefined, `JSON-RPC failure: ${method}`);
    const result = final.result;
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new DiagnosticFailure('invalid_result');
    }
    assert.equal(result.resultType, resultType);
    assert(result._meta?.[META], 'Missing server identity');
    assert.notEqual(result.isError, true, `Tool returned error: ${method}`);
    return { result, frames };
  }
  async function check(name, operation) {
    try { await operation(); checks.push({ name, passed: true }); }
    catch (error) { checks.push({ name, passed: false, failureReason: failureReason(error) }); }
  }
  await check('catalog_and_schema_template', async () => {
    const { result } = await rpc('tools/list');
    assert.deepEqual(result.tools.map(tool => tool.name), GUIDE_TOOLS);
    assert(result.tools.every(tool => tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint === false));
    const template = (await rpc('resources/templates/list')).result.resourceTemplates;
    assert(template.some(item => item.uriTemplate === 'glorifier://mcp/tools/{name}'));
    const schema = (await rpc('resources/read', { uri: SCHEMA })).result.contents[0];
    assert.equal(schema.uri, SCHEMA);
    assert.equal(schema.mimeType, 'application/json');
    assert.deepEqual(JSON.parse(schema.text), result.tools[0]);
  });
  await check('text_resource_and_catalog', async () => {
    const { result } = await rpc('resources/list');
    assert.deepEqual(result.resources.map(resource => resource.uri), [SCOPE, PNG, WAV]);
    const { contents } = (await rpc('resources/read', { uri: SCOPE })).result;
    assert.equal(contents[0].uri, SCOPE);
    assert.equal(contents[0].mimeType, 'text/plain');
    assert.match(contents[0].text, /read-only access to the public GLORIFIER7\/GLORIFIER repository/i);
  });
  await check('binary_png_resource', async () => {
    const resource = (await rpc('resources/read', { uri: PNG })).result.contents[0];
    assert.equal(resource.uri, PNG);
    verifyBytes(resource.blob, PNG_HASH, resource.mimeType, 'image/png');
  });
  await check('binary_wav_resource', async () => {
    const resource = (await rpc('resources/read', { uri: WAV })).result.contents[0];
    assert.equal(resource.uri, WAV);
    verifyBytes(resource.blob, WAV_HASH, resource.mimeType, 'audio/wav');
  });
  await check('prompts_and_completion', async () => {
    const { prompts } = (await rpc('prompts/list')).result;
    assert.deepEqual(prompts.map(prompt => prompt.name), ['glorifier_access_scope', 'glorifier_tool_guide', 'glorifier_public_media_guide']);
    const media = (await rpc('prompts/get', { name: 'glorifier_public_media_guide' })).result.messages.map(message => message.content);
    verifyBytes(media.find(block => block.type === 'image')?.data, PNG_HASH, media.find(block => block.type === 'image')?.mimeType, 'image/png');
    verifyBytes(media.find(block => block.type === 'audio')?.data, WAV_HASH, media.find(block => block.type === 'audio')?.mimeType, 'audio/wav');
    const guide = (await rpc('prompts/get', { name: 'glorifier_tool_guide', arguments: { name: TOOL } })).result.messages;
    assert(guide.some(message => message.content?.type === 'resource' && message.content.resource?.uri === SCHEMA));
    const complete = (await rpc('completion/complete', { ref: { type: 'ref/prompt', name: 'glorifier_tool_guide' }, argument: { name: 'name', value: 'github_get' } })).result.completion;
    assert.deepEqual(complete.values, [TOOL]);
  });
  // Exercise the stateless prompt interaction without executing the selected tool.
  await check('prompt_input_roundtrip', async () => {
    const { prompts } = (await rpc('prompts/list')).result;
    const catalog = prompts.find(prompt => prompt.name === GUIDE);
    assert.equal(catalog?.arguments?.find(argument => argument.name === 'name')?.required, false);

    const guide = async (params, resultType = 'complete') => (await rpc('prompts/get',
      { name: GUIDE, ...params }, { capabilities: FORM, resultType })).result;
    const verifyPending = (result) => {
      assert(!Object.hasOwn(result, 'requestState'), 'Expected a stateless prompt');
      assert.deepEqual(Object.keys(result.inputRequests), ['tool_selection']);
      const selection = result.inputRequests.tool_selection;
      assert.equal(selection.method, 'elicitation/create');
      assert.equal(selection.params.mode, 'form');
      assert.equal(selection.params.requestedSchema.type, 'object');
      assert.deepEqual(selection.params.requestedSchema.required, ['name']);
      assert.deepEqual(selection.params.requestedSchema.properties.name,
        { type: 'string', enum: GUIDE_TOOLS });
    };
    const verifyStatelessCompletion = (result) => {
      assert(!Object.hasOwn(result, 'inputRequests'));
      assert(!Object.hasOwn(result, 'requestState'));
      assert(Array.isArray(result.messages));
    };

    const { error } = await rpc('prompts/get', { name: GUIDE }, {
      expectedStatus: 400, expectedErrorCode: -32021,
    });
    assert.deepEqual(error.data?.requiredCapabilities, FORM);

    verifyPending(await guide({}, 'input_required'));
    verifyPending(await guide({ inputResponses: {} }, 'input_required'));
    const accepted = await guide({
      inputResponses: { tool_selection: { action: 'accept', content: { name: GUIDE_TOOL } } },
    });
    verifyStatelessCompletion(accepted);
    const resource = accepted.messages.find(message => message.content?.type === 'resource')?.content.resource;
    assert(resource, 'Missing selected guide resource');
    assert.equal(resource.uri, `glorifier://mcp/tools/${GUIDE_TOOL}`);
    assert.equal(resource.mimeType, 'application/json');
    const schema = JSON.parse(resource.text);
    assert.equal(schema.name, GUIDE_TOOL);
    assert.equal(schema.annotations?.readOnlyHint, true);
    assert.equal(schema.annotations?.destructiveHint, false);

    const { result: namedGuide } = await rpc('prompts/get', {
      name: GUIDE, arguments: { name: GUIDE_TOOL },
    });
    verifyStatelessCompletion(namedGuide);
    assert.deepEqual(namedGuide.messages, accepted.messages);

    for (const action of ['decline', 'cancel']) {
      const stopped = await guide({ inputResponses: { tool_selection: { action } } });
      verifyStatelessCompletion(stopped);
      assert.equal(stopped.messages.length, 1);
      const content = stopped.messages[0].content;
      assert.equal(content.type, 'text');
      assert.match(content.text, /No tool was executed\./);
    }
  });
  await check('mixed_media_and_request_scoped_sse_progress', async () => {
    const token = 'glorifier-live-capability-probe';
    const { result, frames } = await rpc('tools/call', { name: TOOL, arguments: { public_context: 'mixed' } }, { stream: true, progressToken: token });
    assert.deepEqual(result.content.map(block => block.type), ['text', 'image', 'audio', 'resource']);
    assert.equal(JSON.parse(result.content[0].text).full_name, 'GLORIFIER7/GLORIFIER');
    verifyBytes(result.content[1].data, PNG_HASH, result.content[1].mimeType, 'image/png');
    verifyBytes(result.content[2].data, WAV_HASH, result.content[2].mimeType, 'audio/wav');
    assert.equal(result.content[3].resource.uri, SCOPE);
    assert.match(result.content[3].resource.text, /read-only access/i);
    const progress = frames.slice(0, -1);
    assert.equal(progress.length, 3);
    assert(progress.every(frame => frame.method === 'notifications/progress' && frame.params.progressToken === token && frame.params.total === 2 && !Object.hasOwn(frame, 'id')));
    assert.deepEqual(progress.map(frame => frame.params.progress), [0, 1, 2]);
    assert.equal(frames.at(-1).result, result);
  });
  return { endpoint: ENDPOINT, protocolVersion: VERSION, requests: id, checks,
    passed: checks.filter(check => check.passed).length, failed: checks.filter(check => !check.passed).length,
    classification: 'SCOPED_PRODUCT_CAPABILITY_CHECKS_NOT_OFFICIAL_CONFORMANCE' };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyLiveCapabilities().then(result => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.failed) process.exitCode = 1;
  }).catch(() => {
    process.stderr.write('Scoped MCP capability diagnostic failed before completion.\n');
    process.exitCode = 1;
  });
}
