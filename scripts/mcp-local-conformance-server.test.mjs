import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  createHarnessErrorEnvelope,
  isFetchUnsupportedMethod,
  toLoopbackRequestUrl,
} from './mcp-local-conformance-server.mjs';

test('absolute-form request targets are pinned to the local loopback origin', () => {
  const target = toLoopbackRequestUrl('http://attacker.example/mcp?query=1');
  assert.equal(target.origin, 'http://127.0.0.1:8787');
  assert.equal(target.pathname, '/mcp');
  assert.equal(target.search, '?query=1');
});

test('harness failures preserve JSON-RPC error envelopes for oversized and internal failures', () => {
  assert.deepEqual(createHarnessErrorEnvelope(413), {
    jsonrpc: '2.0',
    id: null,
    error: {
      code: -32600,
      message: 'Local MCP conformance request exceeds the 1,048,576-byte harness safety limit.',
    },
  });
  assert.deepEqual(createHarnessErrorEnvelope(500), {
    jsonrpc: '2.0',
    id: null,
    error: {
      code: -32603,
      message: 'Local MCP conformance adapter failed.',
    },
  });
});

test('CONNECT requests receive an explicit 405 response before Fetch Request construction', async () => {
  const source = await readFile(new URL('./mcp-local-conformance-server.mjs', import.meta.url), 'utf8');
  const serverDeclaration = source.indexOf('const server = createServer');
  const connectHandler = source.indexOf("server.on('connect'");
  assert.ok(serverDeclaration >= 0 && connectHandler > serverDeclaration, 'CONNECT handler must be registered after the HTTP server is initialized');
  assert.match(source, /server\.on\('connect',[\s\S]*?405 Method Not Allowed[\s\S]*?Allow: POST/);
});

test('Fetch-forbidden request methods are rejected before constructing Request objects', () => {
  for (const method of ['TRACE', 'CONNECT', 'TRACK']) {
    assert.equal(isFetchUnsupportedMethod(method), true);
  }
  assert.equal(isFetchUnsupportedMethod('POST'), false);
  assert.equal(isFetchUnsupportedMethod('GET'), false);
});

test('the PR-controlled MCP conformance job does not receive a GitHub credential', async () => {
  const workflow = await readFile(new URL('../.github/workflows/interoperability-linux.yml', import.meta.url), 'utf8');
  const start = workflow.indexOf('  mcp-local-conformance:');
  assert.notEqual(start, -1);
  const tail = workflow.slice(start);
  const nextJob = tail.search(/\n  [a-z0-9_-]+:\s*$/m);
  const job = nextJob === -1 ? tail : tail.slice(0, nextJob);
  assert.match(job, /contents:\s*read/);
  assert.doesNotMatch(job, /GITHUB_MCP_READ_TOKEN|github\.token|pull-requests:\s*read|actions:\s*read/);
});

test('versioned loopback runs cover their scoped scenarios and preserve failures', async () => {
  const workflow = await readFile(new URL('../.github/workflows/interoperability-linux.yml', import.meta.url), 'utf8');
  assert.match(workflow, /MCP_CONFORMANCE_URL: http:\/\/127\.0\.0\.1:8787\/mcp/);
  const legacyStart = workflow.indexOf('for scenario in server-initialize ping tools-list; do');
  const modernStart = workflow.indexOf('for scenario in tools-list dns-rebinding-protection http-header-validation prompts-list resources-list; do');
  const fixtureStep = workflow.indexOf('- name: Run official MCP 2026-07-28 reference-fixture scenarios', modernStart);
  const fixtureStart = workflow.indexOf('for scenario in tools-call-simple-text', fixtureStep);
  const end = workflow.indexOf('- name: Check the staging expected-failures list against the production catalog', fixtureStart);
  assert.ok(legacyStart >= 0 && modernStart > legacyStart && fixtureStep > modernStart &&
    fixtureStart > fixtureStep && end > fixtureStart);
  // Scenarios that call the suite's named samples are never scored against the
  // read-only production catalog, and the fixture loop never targets it. The
  // step after these loops runs them there only to see them fail as listed.
  for (const loop of [workflow.slice(legacyStart, modernStart), workflow.slice(modernStart, fixtureStep)]) {
    assert.doesNotMatch(loop, /tools-call-|resources-read-|resources-templates-read|prompts-get-|completion-complete/);
    assert.ok(loop.includes('--url "$MCP_CONFORMANCE_URL"'));
  }
  const fixtureLoop = workflow.slice(fixtureStart, end);
  assert.ok(fixtureLoop.includes('--url "$MCP_FIXTURE_CONFORMANCE_URL"'));
  assert.doesNotMatch(fixtureLoop, /--url "\$MCP_CONFORMANCE_URL"/);
  assert.match(workflow, /MCP_FIXTURE_CONFORMANCE_URL: http:\/\/127\.0\.0\.1:8788\/mcp/);
  assert.match(workflow, /MCP_LOCAL_CONFORMANCE_PROFILE=fixtures MCP_LOCAL_CONFORMANCE_PORT=8788/);
  for (const [start, stop, version, resultDir] of [
    [legacyStart, modernStart, '2025-11-25', '2025-11-25'],
    [modernStart, fixtureStep, '2026-07-28', '2026-07-28'],
    [fixtureStart, end, '2026-07-28', '2026-07-28-fixtures'],
  ]) {
    const loop = workflow.slice(start, stop);
    assert.match(loop, /if node dist\/index\.js server/);
    assert.ok(loop.includes('--spec-version ' + version));
    assert.ok(loop.includes('mcp-local-conformance-results/' + resultDir + '"'));
    assert.match(loop, /failures\+=\("\$scenario"\)/);
    assert.match(loop, /MCP conformance scenarios failed/);
    assert.match(loop, /exit 1/);
    assert.doesNotMatch(loop, /--requirements|continue-on-error/);
  }
});

test('GitHub MCP tool arguments have one shared validation boundary', async () => {
  const source = await readFile(new URL('../src/lib/github-mcp.ts', import.meta.url), 'utf8');
  const toolStart = source.indexOf('const listPullRequestsTool');
  const validatorStart = source.indexOf('const getToolArgumentError');
  const toolSection = source.slice(toolStart, validatorStart);
  assert.ok(toolStart >= 0 && validatorStart > toolStart);
  assert.doesNotMatch(toolSection, /isValidPerPage|state !==|per_page must be|path is required|ref must be a string/);
  assert.match(source, /const callTool =[\s\S]*?validateToolArguments\(name, args\)/);
  assert.match(source, /const getRateLimitableMcpToolCall =[\s\S]*?validateToolArguments\(params\.name, params\.arguments\)/);
});
