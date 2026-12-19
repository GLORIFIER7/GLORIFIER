import assert from 'node:assert/strict';
import test from 'node:test';
import { MCP_STAGING_HOST } from './mcp-conformance-target.mjs';

const target = `https://${MCP_STAGING_HOST}/mcp`;
const originalFetch = globalThis.fetch;
process.env.MCP_CONFORMANCE_URL = target;

test('fails closed before network when the credential pair is incomplete', async () => {
  process.env.MCP_STAGING_ACCESS_CLIENT_ID = 'fake-id';
  delete process.env.MCP_STAGING_ACCESS_CLIENT_SECRET;
  await assert.rejects(import('./mcp-staging-fetch-guard.mjs?missing'), /credentials are required/);
  assert.equal(globalThis.fetch, originalFetch);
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
