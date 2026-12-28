import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runMcpLiveSmoke } from './mcp-live-smoke.mjs';

const targetUrl = 'https://glorifier.pages.dev/mcp';
const serverInfo = { name: 'GLORIFIER GitHub Read-Only', version: '1.1.0' };
const tools = [
  'github_get_repository',
  'github_list_open_pull_requests',
  'github_list_workflow_runs',
  'github_read_file',
].map((name) => ({
  name,
  description: `Read-only ${name}`,
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
}));

function reverseObjectKeys(value) {
  if (Array.isArray(value)) return value.map(reverseObjectKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).reverse().map(([key, nested]) => [key, reverseObjectKeys(nested)]),
    );
  }
  return value;
}

function fixtureFetch(calls, options = {}) {
  let toolsListCount = 0;
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), init, body });
    let result;
    if (body.method === 'server/discover') {
      result = {
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
      };
    } else if (body.method === 'tools/list') {
      toolsListCount += 1;
      const responseTools = options.reorderToolObjectKeys && toolsListCount === 2
        ? tools.map(reverseObjectKeys)
        : tools;
      result = {
        resultType: 'complete',
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
        tools: responseTools,
      };
    } else if (body.method === 'tools/call' && options.toolError !== undefined) {
      result = {
        resultType: 'complete',
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
        isError: true,
        content: [{ type: 'text', text: options.toolError }],
      };
    } else if (body.method === 'tools/call') {
      result = {
        resultType: 'complete',
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
        ...(options.invalidIsError ? { isError: 'true' } : {}),
        content: [{ type: 'text', text: JSON.stringify({
          full_name: 'GLORIFIER7/GLORIFIER',
          name: 'GLORIFIER',
          default_branch: 'main',
        }) }],
      };
    } else {
      throw new Error(`Unexpected MCP method: ${body.method}`);
    }
    const envelope = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
    if (options.sseMethods?.includes(body.method)) {
      return new Response(`event: message\r\ndata: ${envelope}\r\n\r\n`, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return new Response(envelope, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

test('runs modern discovery, deterministic tool-list, and one read-only repository tool call', async () => {
  const calls = [];
  const result = await runMcpLiveSmoke({
    targetUrl,
    allowedHosts: 'glorifier.pages.dev',
    fetchImpl: fixtureFetch(calls),
  });

  assert.equal(result.protocolVersion, '2026-07-28');
  assert.equal(result.discovery, true);
  assert.equal(result.toolCount, 4);
  assert.equal(result.deterministicList, true);
  assert.equal(result.readOnlyTool, 'github_get_repository');
  assert.equal(result.repository, 'GLORIFIER7/GLORIFIER');
  assert.equal(calls.length, 4);
  assert(calls.every((entry) => entry.init.headers.Accept === 'application/json, text/event-stream'));

  const call = calls.find((entry) => entry.body.method === 'tools/call');
  assert.equal(call.body.params.name, 'github_get_repository');
  assert.equal(call.init.headers['Mcp-Name'], 'github_get_repository');
  assert.equal(call.init.headers['Mcp-Method'], 'tools/call');
  assert.equal(call.init.headers['MCP-Protocol-Version'], '2026-07-28');
  assert.equal(call.body.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  assert.deepEqual(call.body.params.arguments, {});
});

test('fails closed when a live MCP request returns an HTTP error', async () => {
  await assert.rejects(
    runMcpLiveSmoke({
      targetUrl,
      allowedHosts: 'glorifier.pages.dev',
      fetchImpl: async () => new Response('unavailable', { status: 503 }),
    }),
    /HTTP 503/,
  );
});

test('fails closed when the server returns a JSON-RPC error envelope', async () => {
  await assert.rejects(
    runMcpLiveSmoke({
      targetUrl,
      allowedHosts: 'glorifier.pages.dev',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        return new Response(JSON.stringify({
          jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found.' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    }),
    /JSON-RPC error/,
  );
});

test('accepts Streamable HTTP SSE responses for the fixed read-only requests', async () => {
  const calls = [];
  const result = await runMcpLiveSmoke({
    targetUrl,
    allowedHosts: 'glorifier.pages.dev',
    fetchImpl: fixtureFetch(calls, {
      sseMethods: ['server/discover', 'tools/list', 'tools/call'],
    }),
  });

  assert.equal(result.repository, 'GLORIFIER7/GLORIFIER');
  assert.equal(calls.length, 4);
  assert(calls.every((entry) => entry.init.headers.Accept === 'application/json, text/event-stream'));
});

test('compares deterministic tool contents independently of JSON object key order', async () => {
  const calls = [];
  const result = await runMcpLiveSmoke({
    targetUrl,
    allowedHosts: 'glorifier.pages.dev',
    fetchImpl: fixtureFetch(calls, { reorderToolObjectKeys: true }),
  });

  assert.equal(result.deterministicList, true);
});

test('rejects a malformed non-boolean MCP isError flag', async () => {
  await assert.rejects(
    runMcpLiveSmoke({
      targetUrl,
      allowedHosts: 'glorifier.pages.dev',
      fetchImpl: fixtureFetch([], { invalidIsError: true }),
    }),
    /isError/i,
  );
});


test('external conformance workflow is isolated staging only, with no production fallback', async () => {
  const workflow = await readFile(new URL('../.github/workflows/external-mcp-conformance.yml', import.meta.url), 'utf8');
  assert.match(workflow, /staging_target:\s*description: [^\n]+\s*required: true\s*type: string/);
  assert.ok(workflow.includes("github.ref == 'refs/heads/main'"));
  assert.ok(workflow.includes('environment: mcp-conformance-staging'));
  assert.ok(workflow.includes('GLORIFIER_MCP_STAGING_TARGET: ${{ inputs.staging_target }}'));
  assert.ok(workflow.includes('GLORIFIER_MCP_STAGING_HOST: ${{ vars.GLORIFIER_MCP_STAGING_HOST }}'));
  assert.ok(workflow.includes('mcp-conformance-target.mjs --staging'));
  assert.equal(workflow.includes('pages.dev'), false);
  assert.equal(workflow.includes('vars.GLORIFIER_MCP_CONFORMANCE_URL'), false);
  // The modern smoke and both pinned TCK processes load the staging-only Access guard.
  assert.equal(workflow.match(/--import \.\/scripts\/mcp-staging-fetch-guard\.mjs/g)?.length, 3);
  assert.ok(workflow.includes('node --import ./scripts/mcp-staging-fetch-guard.mjs scripts/mcp-live-smoke.mjs'));
  assert.equal(workflow.match(/MCP_STAGING_ACCESS_CLIENT_ID: \$\{\{ secrets\.MCP_STAGING_ACCESS_CLIENT_ID \}\}/g)?.length, 3);
  assert.equal(workflow.match(/MCP_STAGING_ACCESS_CLIENT_SECRET: \$\{\{ secrets\.MCP_STAGING_ACCESS_CLIENT_SECRET \}\}/g)?.length, 3);
});

test('legacy official MCP scenario requires both target validation and runner build success', async () => {
  const workflow = await readFile(new URL('../.github/workflows/external-mcp-conformance.yml', import.meta.url), 'utf8');
  const lines = workflow.split(/\r?\n/);
  const stepIndex = lines.findIndex((line) =>
    line.trim() === '- name: Run official MCP legacy tools-list scenario (2025-11-25)',
  );

  assert.notEqual(stepIndex, -1, 'legacy MCP scenario step must exist');
  assert.equal(lines[stepIndex + 1]?.trim(), 'id: official_mcp_legacy');
  assert.equal(
    lines[stepIndex + 2]?.trim(),
    "if: ${{ always() && !inputs.diagnostic_smoke_only && steps.validate_target.outcome == 'success' && steps.build_official_runner.outcome == 'success' }}",
  );
});


test('modern read-only smoke runs before the exhaustive MCP TCK to avoid rate-limit contamination', async () => {
  const workflow = await readFile(new URL('../.github/workflows/external-mcp-conformance.yml', import.meta.url), 'utf8');
  const smokeStep = workflow.indexOf('- name: Run modern stateless read-only smoke (2026-07-28)');
  const officialTckStep = workflow.indexOf('- name: Run official MCP 2026-07-28 frozen server requirements');
  const legacyTckStep = workflow.indexOf('- name: Run official MCP legacy tools-list scenario (2025-11-25)');

  assert.notEqual(smokeStep, -1, 'modern read-only smoke step must exist');
  assert.notEqual(officialTckStep, -1, 'official MCP TCK step must exist');
  assert.notEqual(legacyTckStep, -1, 'legacy MCP compatibility step must exist');
  assert.ok(smokeStep < officialTckStep, 'smoke must run before the high-volume TCK suite');
  assert.ok(smokeStep < legacyTckStep, 'smoke must run before the legacy TCK scenario');
  const officialStep = workflow.slice(officialTckStep, officialTckStep + 320);
  assert.ok(officialStep.includes('if: ${{ always()'), 'official TCK must still run when the earlier smoke fails');
});


test('stable MCP object keys use an explicit locale-aware comparison', async () => {
  const source = await readFile(new URL('./mcp-live-smoke.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes("Object.keys(value).sort((left, right) => left.localeCompare(right, 'en'))"));
});


test('reports the allowlisted upstream HTTP status and still fails the smoke', async () => {
  for (const status of [403, 429, 502]) {
    await assert.rejects(runMcpLiveSmoke({
      targetUrl,
      allowedHosts: 'glorifier.pages.dev',
      fetchImpl: fixtureFetch([], { toolError: `GitHub API request failed with HTTP ${status}.` }),
    }), new RegExp(`GitHub API HTTP ${status}\\b`));
  }
});

test('a GitHub refusal names the Worker secret that decides it, and other statuses do not', async () => {
  const messageFor = async (status) => {
    let message;
    await assert.rejects(runMcpLiveSmoke({
      targetUrl,
      allowedHosts: 'glorifier.pages.dev',
      fetchImpl: fixtureFetch([], { toolError: `GitHub API request failed with HTTP ${status}.` }),
    }), (error) => {
      message = error.message;
      return true;
    });
    return message;
  };
  for (const status of [401, 403, 429]) {
    const message = await messageFor(status);
    assert.match(message, new RegExp(`GitHub API HTTP ${status}\\b`));
    assert.match(message, /the request did reach the Worker/);
    assert.match(message, /Worker secret GITHUB_MCP_READ_TOKEN/);
  }
  for (const status of [404, 500, 502]) {
    assert.equal(await messageFor(status), `MCP github_get_repository tool call failed (GitHub API HTTP ${status}).`);
  }
});

test('fails closed without echoing an arbitrary tool error body', async () => {
  for (const toolError of ['example-private-value', 'GitHub API request failed with HTTP 403. example-private-value']) {
    await assert.rejects(runMcpLiveSmoke({
      targetUrl,
      allowedHosts: 'glorifier.pages.dev',
      fetchImpl: fixtureFetch([], { toolError }),
    }), (error) => error.message === 'MCP github_get_repository tool call returned isError=true.');
  }
});


const readStagingList = async () => {
  const text = await readFile(new URL('./mcp-conformance-staging-expected-failures.yml', import.meta.url), 'utf8');
  const [section, ...lines] = text.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith('#'));
  assert.equal(section, 'server:', 'the list holds server entries only');
  return lines.map((line) => {
    const match = /^  - ([a-z0-9-]+:[A-Za-z0-9-]+)$/.exec(line);
    assert.ok(match, `an entry names one check as <scenario>:<check-id>: ${line}`);
    return match[1];
  });
};

// The pinned runner's rule (src/expected-failures.ts, evaluateBaseline): with a
// list, a warning fails like a failure, and a listed check that passes is stale.
const judge = (scenarios, entries) => {
  const listed = new Set(entries);
  const unexpected = [];
  const seen = new Map();
  for (const [scenario, checks] of Object.entries(scenarios)) {
    for (const [id, status] of Object.entries(checks)) {
      const entry = `${scenario}:${id}`;
      seen.set(entry, status);
      if ((status === 'FAILURE' || status === 'WARNING') && !listed.has(entry)) unexpected.push(entry);
    }
  }
  return {
    unexpected,
    stale: entries.filter((entry) => seen.get(entry) === 'SUCCESS'),
    unknown: entries.filter((entry) => !seen.has(entry)),
  };
};

test('the staging expected-failures list matches what the official runner recorded', async () => {
  const entries = await readStagingList();
  assert.equal(new Set(entries).size, entries.length, 'entries are unique');
  const { scenarios } = JSON.parse(await readFile(
    new URL('./fixtures/mcp-product-catalog-checks-2026-12-11.json', import.meta.url), 'utf8'));
  // The runner ignores an id that it never emits, so a typing error would go
  // unnoticed there. The recorded run has the same catalog and the same runner.
  assert.deepEqual(judge(scenarios, entries), {
    // Recorded before resources/read named the missing URI. It passes now
    // (mcp-read-tool-offline.test.mjs), so it must not be listed.
    unexpected: ['sep-2164-resource-not-found:sep-2164-data-uri'],
    stale: [],
    unknown: [],
  });
});

test('only the 2026-07-28 staging step and its loopback check use the expected-failures list', async () => {
  const stepsUsingList = async (name) => {
    const workflow = await readFile(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
    return workflow.split(/^      - name: /m).slice(1)
      .filter((step) => step.includes('--expected-failures'))
      .map((step) => step.slice(0, step.indexOf('\n')));
  };
  assert.deepEqual(await stepsUsingList('external-mcp-conformance.yml'), [
    'Run official MCP 2026-07-28 frozen server requirements',
  ]);
  assert.deepEqual(await stepsUsingList('interoperability-linux.yml'), [
    'Check the staging expected-failures list against the production catalog',
  ]);
});


test('staging smoke-only mode does not prepare or execute the official suites', async () => {
  const workflow = await readFile(new URL('../.github/workflows/external-mcp-conformance.yml', import.meta.url), 'utf8');
  assert.match(workflow, /diagnostic_smoke_only:\s*description: [^\n]+\s*required: true\s*type: boolean\s*default: false/);
  const steps = new Map(workflow.split(/^      - name: /m).slice(1).map(block => {
    const line = block.indexOf('\n');
    return [block.slice(0, line), block.slice(line + 1)];
  }));
  for (const name of ['Checkout pinned official MCP conformance runner', 'Install and build official conformance runner']) {
    assert.match(steps.get(name), /if: \$\{\{ !inputs\.diagnostic_smoke_only \}\}/);
  }
  for (const name of ['Run official MCP legacy tools-list scenario (2025-11-25)', 'Run official MCP 2026-07-28 frozen server requirements']) {
    assert.match(steps.get(name), /if: \$\{\{ always\(\) && !inputs\.diagnostic_smoke_only && steps\.validate_target\.outcome == 'success' && steps\.build_official_runner\.outcome == 'success' \}\}/);
  }
  assert.match(steps.get('Run modern stateless read-only smoke (2026-07-28)'), /if: \$\{\{ always\(\) && steps\.validate_target\.outcome == 'success' \}\}/);
  assert.match(steps.get('Upload conformance evidence'), /inputs\.diagnostic_smoke_only && 'mcp-diagnostic-smoke' \|\| 'mcp-conformance'/);
});

test('remote-controlled smoke failures never echo arbitrary diagnostic text', async () => {
  const marker = 'example-private-value';
  const rpc = (id, fields) => new Response(JSON.stringify({ jsonrpc: '2.0', id, ...fields }), {
    headers: { 'content-type': 'application/json' },
  });
  const discovery = {
    resultType: 'complete',
    supportedVersions: ['2026-07-28'],
    capabilities: { tools: {} },
    _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
  };
  const scenarios = [
    ['numeric RPC code', async () => rpc(1, { error: { code: -32601, message: marker } }),
      'MCP server/discover returned JSON-RPC error -32601.'],
    ['malformed code', async () => rpc(1, { error: { code: marker, message: marker } }),
      'MCP server/discover returned JSON-RPC error.'],
    ['nonstandard numeric code', async () => rpc(1, { error: { code: 123456789, message: marker } }),
      'MCP server/discover returned JSON-RPC error.'],
    ['transport', async () => { throw new Error(marker); },
      'MCP server/discover request failed.'],
    ['content type', async () => new Response('{}', { headers: { 'content-type': marker } }),
      'MCP server/discover returned unsupported content type: unexpected.'],
    ['unexpected catalog', async (_url, init) => {
      const { method, id } = JSON.parse(init.body);
      return rpc(id, { result: method === 'server/discover' ? discovery : { ...discovery, tools: [{ name: marker }] } });
    }, 'MCP tools/list did not return the expected fixed read-only tool set and order.'],
    ['SSE read', async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(marker)); } }),
      { headers: { 'content-type': 'text/event-stream' } }),
      'MCP server/discover SSE response could not be read.'],
    ['malformed error with result', async () => rpc(1, { result: discovery, error: null }),
      'MCP server/discover returned JSON-RPC error.'],
  ];
  for (const [name, fetchImpl, expected] of scenarios) {
    await assert.rejects(runMcpLiveSmoke({ targetUrl, allowedHosts: 'glorifier.pages.dev', fetchImpl }),
      error => error.message === expected && !error.message.includes(marker), name);
  }
});
