import assert from 'node:assert/strict';
import test from 'node:test';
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
  globalThis.fetch = async (...args) => { calls.push(args); return new Response('{}'); };
  try {
    await import('./mcp-staging-fetch-guard.mjs?complete');
    assert.equal(process.env.MCP_STAGING_ACCESS_CLIENT_SECRET, undefined);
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
