import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleMcpStagingRequest } from '../src/staging/mcp-staging-worker.mjs';
import { MCP_STAGING_HOST } from './mcp-conformance-target.mjs';

const target = `https://${MCP_STAGING_HOST}/mcp`;
const originalFetch = globalThis.fetch;
process.env.MCP_CONFORMANCE_URL = target;

test('fails closed before network when the credential pair is incomplete', async () => {
  const cases = [
    ['missing-secret', 'fake-id', undefined],
    ['missing-id', undefined, 'fake-secret'],
    ['blank-id', '  ', 'fake-secret'],
    ['blank-secret', 'fake-id', '\n'],
  ];
  for (const [name, id, secret] of cases) {
    if (id === undefined) delete process.env.MCP_STAGING_ACCESS_CLIENT_ID;
    else process.env.MCP_STAGING_ACCESS_CLIENT_ID = id;
    if (secret === undefined) delete process.env.MCP_STAGING_ACCESS_CLIENT_SECRET;
    else process.env.MCP_STAGING_ACCESS_CLIENT_SECRET = secret;
    await assert.rejects(import(`./mcp-staging-fetch-guard.mjs?${name}`), /credentials are required/, name);
    assert.equal(globalThis.fetch, originalFetch, name);
    assert.equal(process.env.MCP_STAGING_ACCESS_CLIENT_ID, undefined, name);
    assert.equal(process.env.MCP_STAGING_ACCESS_CLIENT_SECRET, undefined, name);
  }
});

test('adds scoped headers, preserves request headers, and forbids redirects', async () => {
  process.env.MCP_STAGING_ACCESS_CLIENT_ID = 'fake-id';
  process.env.MCP_STAGING_ACCESS_CLIENT_SECRET = 'fake-secret';
  const calls = [];
  globalThis.fetch = async (...args) => { calls.push(args); return handleMcpStagingRequest(new Request(...args)); };
  try {
    await import('./mcp-staging-fetch-guard.mjs?complete');
    assert.equal(process.env.MCP_STAGING_ACCESS_CLIENT_SECRET, undefined);
    // The real staging Worker accepts the one GET that proves it was reached.
    const [[reachedUrl, reachedOptions]] = calls.splice(0);
    assert.equal(reachedUrl, target);
    assert.equal(reachedOptions.redirect, 'manual');
    assert.equal(new Headers(reachedOptions.headers).get('cf-access-client-secret'), 'fake-secret');
    await globalThis.fetch(new Request(target, { headers: { accept: 'application/json' } }), { redirect: 'follow' });
    assert.equal(calls[0][1].headers.get('accept'), 'application/json');
    assert.equal(calls[0][1].headers.get('cf-access-client-id'), 'fake-id');
    assert.equal(calls[0][1].headers.get('cf-access-client-secret'), 'fake-secret');
    assert.equal(calls[0][1].redirect, 'error');
    for (const url of [target+'?q=1', target+'/other', 'https://glorifier.pages.dev/mcp']) {
      await assert.rejects(globalThis.fetch(url), /refused/);
    }
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// What Cloudflare Access sent to every request of runs 52109754701 and 52111325919,
// and what else can stand between the runner and the Worker.
const notTheWorker = [
  ['access-refused', 401, { 'content-type': 'text/html' }],
  ['access-forbidden', 403, { 'content-type': 'text/html' }],
  ['access-login', 302, { location: 'https://login.example/' }],
  ['no-worker', 404, { 'content-type': 'text/html' }],
  ['worker-crashed', 500, {}],
  ['open-door', 200, { 'content-type': 'application/json' }],
  ['other-405', 405, { allow: 'GET' }],
];

test('stops before any check when something other than the staging Worker answers', async () => {
  for (const [name, status, headers] of notTheWorker) {
    process.env.MCP_STAGING_ACCESS_CLIENT_ID = 'fake-id';
    process.env.MCP_STAGING_ACCESS_CLIENT_SECRET = 'fake-secret';
    let requests = 0;
    const answer = async () => { requests += 1; return new Response('<title>Error</title>', { status, headers }); };
    globalThis.fetch = answer;
    try {
      await assert.rejects(import(`./mcp-staging-fetch-guard.mjs?${name}`), (error) => {
        assert.match(error.message, new RegExp(`not reached, so no check ran: HTTP ${status} `), name);
        assert.match(error.message, /Cloudflare Access refused the service token/, name);
        assert.doesNotMatch(error.message, /fake-|<title>/, name);
        return true;
      });
      assert.equal(requests, 1, name);
      assert.equal(globalThis.fetch, answer, name);
      assert.equal(process.env.MCP_STAGING_ACCESS_CLIENT_SECRET, undefined, name);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test('a refused token keeps the preloaded runner from starting', () => {
  const run = (response) => spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(`globalThis.fetch = async () => ${response};`)}`,
    '--import', './scripts/mcp-staging-fetch-guard.mjs',
    '--eval', "console.log('runner started')",
  ], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      MCP_CONFORMANCE_URL: target,
      MCP_STAGING_ACCESS_CLIENT_ID: 'fake-id',
      MCP_STAGING_ACCESS_CLIENT_SECRET: 'fake-secret',
    },
  });

  const refused = run("new Response('<title>Error</title>', { status: 401 })");
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /no check ran: HTTP 401 /);
  assert.doesNotMatch(refused.stderr, /fake-/);

  const reached = run("new Response(null, { status: 405, headers: { allow: 'POST' } })");
  assert.equal(reached.status, 0, reached.stderr);
  assert.equal(reached.stdout, 'runner started\n');
});
