import assert from 'node:assert/strict';
import test from 'node:test';
import { validateMcpConformanceTarget, validateMcpStagingTarget } from './mcp-conformance-target.mjs';

const target = 'https://glorifier.pages.dev/mcp';
const allowed = 'glorifier.pages.dev';

test('accepts an HTTPS MCP endpoint on the exact allowlisted public hostname', () => {
  assert.equal(validateMcpConformanceTarget(target, allowed), target);
});

test('normalizes case and whitespace in an explicit hostname allowlist', () => {
  assert.equal(
    validateMcpConformanceTarget(target, ' GLORIFIER.PAGES.DEV\n'),
    target,
  );
});

test('rejects the account-protected direct Worker hostname even when allowlisted', () => {
  assert.throws(
    () => validateMcpConformanceTarget(
      'https://glorifier.glorifier.workers.dev/mcp',
      'glorifier.glorifier.workers.dev',
    ),
    /Cloudflare Access|public Pages/i,
  );
});

test('rejects a missing target or missing allowlist', () => {
  assert.throws(() => validateMcpConformanceTarget('', allowed), /URL/i);
  assert.throws(() => validateMcpConformanceTarget(target, ''), /allowlist/i);
});

test('rejects non-HTTPS schemes', () => {
  assert.throws(
    () => validateMcpConformanceTarget('http://glorifier.pages.dev/mcp', allowed),
    /HTTPS/i,
  );
});

test('rejects user information, non-default ports, noncanonical paths, queries and fragments', () => {
  for (const candidate of [
    'https://user:pass@glorifier.pages.dev/mcp',
    'https://glorifier.pages.dev:8443/mcp',
    'https://glorifier.pages.dev/other',
    'https://glorifier.pages.dev/mcp/',
    'https://glorifier.pages.dev/mcp?debug=1',
    'https://glorifier.pages.dev/mcp#fragment',
  ]) {
    assert.throws(() => validateMcpConformanceTarget(candidate, allowed));
  }
});

test('rejects hosts not explicitly allowlisted', () => {
  assert.throws(
    () => validateMcpConformanceTarget('https://attacker.example.net/mcp', allowed),
    /allowlist/i,
  );
});

test('rejects wildcard, IP, localhost and non-public hostnames in the allowlist', () => {
  for (const badAllowlist of [
    '*',
    '*.workers.dev',
    '127.0.0.1',
    'localhost',
    'service.internal',
    'service.local',
    'service.test',
    'service.example',
    'https://glorifier.pages.dev',
    'glorifier.pages.dev:443',
    'glorifier.pages.dev/mcp',
  ]) {
    assert.throws(() => validateMcpConformanceTarget(target, badAllowlist), badAllowlist);
  }
});

test('rejects IP literals and local-only target hosts even when allowlisted', () => {
  for (const host of ['127.0.0.1', '[::1]', 'localhost', 'host.internal', 'host.local']) {
    assert.throws(
      () => validateMcpConformanceTarget(`https://${host}/mcp`, host.replace(/^\[|\]$/g, '')),
    );
  }
});

test('rejects empty entries in comma- and newline-separated allowlists', () => {
  for (const invalid of [
    'glorifier.pages.dev,',
    'glorifier.pages.dev,,other.example.net',
    'glorifier.pages.dev\n\nother.example.net',
    ',,',
  ]) {
    assert.throws(() => validateMcpConformanceTarget(target, invalid), /empty entry/i);
  }
});

const stagingHost = 'glorifier-mcp-staging.glorifier.workers.dev';
const stagingTarget = `https://${stagingHost}/mcp`;

test('staging requires the explicit URL and the separate environment host pin', () => {
  assert.equal(validateMcpStagingTarget(stagingTarget, stagingHost), stagingTarget);
  assert.throws(() => validateMcpStagingTarget(stagingTarget, undefined));
  assert.throws(() => validateMcpStagingTarget(undefined, stagingHost));
  assert.throws(() => validateMcpStagingTarget(stagingTarget, `${stagingHost},glorifier.pages.dev`));
});

test('staging denies misconfigured production, preview and arbitrary aliases', () => {
  for (const host of [
    'glorifier.pages.dev',
    'pr-preview.glorifier.pages.dev',
    'glorifier.glorifier.workers.dev',
    '12345678-glorifier.glorifier.workers.dev',
    'glorifier.vercel.app',
    'arbitrary-staging.workers.dev',
    `${stagingHost}.example.net`,
  ]) {
    assert.throws(() => validateMcpStagingTarget(`https://${host}/mcp`, host), /staging/i);
    assert.throws(() => validateMcpStagingTarget(`https://${host}/mcp`, stagingHost), /staging/i);
  }
});

test('staging rejects alternate paths, credentials, normalization and query or fragment', () => {
  for (const url of [
    `http://${stagingHost}/mcp`,
    `https://${stagingHost}:443/mcp`,
    `https://${stagingHost}/foo/../mcp`,
    `https://user@${stagingHost}/mcp`,
    `${stagingTarget}/`,
    `${stagingTarget}?`,
    `${stagingTarget}#`,
  ]) {
    assert.throws(() => validateMcpStagingTarget(url, stagingHost), /staging/i);
  }
});

test('official runner preload sends only staging requests and never follows redirects', async () => {
  process.env.MCP_CONFORMANCE_URL = stagingTarget;
  // Offline placeholders: the preload now fails closed without both staging Access credentials.
  process.env.MCP_STAGING_ACCESS_CLIENT_ID = 'test-client-id';
  process.env.MCP_STAGING_ACCESS_CLIENT_SECRET = 'test-client-secret';
  const originalFetch = globalThis.fetch;
  const attempted = [];
  globalThis.fetch = async (request, options) => {
    attempted.push([request, options.redirect, new Headers(options.headers).get('cf-access-client-id')]);
    // The preload first asks for the Worker's own answer to a bare GET.
    if (attempted.length === 1) return new Response(null, { status: 405, headers: { allow: 'POST' } });
    return new Response(null, { status: 307, headers: { location: 'https://glorifier.pages.dev/mcp' } });
  };
  try {
    await import('./mcp-staging-fetch-guard.mjs');
    assert.equal(process.env.MCP_STAGING_ACCESS_CLIENT_ID, undefined);
    assert.equal(process.env.MCP_STAGING_ACCESS_CLIENT_SECRET, undefined);
    await assert.rejects(fetch('https://glorifier.pages.dev/mcp'), /outside/i);
    const request = new Request(stagingTarget, { redirect: 'follow' });
    await fetch(request, { redirect: 'follow' });
    assert.deepEqual(attempted, [
      [stagingTarget, 'manual', 'test-client-id'],
      [request, 'error', 'test-client-id'],
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.MCP_CONFORMANCE_URL;
    delete process.env.MCP_STAGING_ACCESS_CLIENT_ID;
    delete process.env.MCP_STAGING_ACCESS_CLIENT_SECRET;
  }
});
