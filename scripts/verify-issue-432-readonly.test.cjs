const assert = require('node:assert/strict');
const test = require('node:test');
const {
  isJsonMediaType,
  parseBase,
  PROBE_PATHS,
  run,
  handleUnexpectedCliRejection,
} = require('./verify-issue-432-readonly.cjs');

const APPROVED_ORIGIN = 'https://glorifier.pages.dev';
const healthy = [
  { ok: true, status: 'worker-ready', layer: 'cloudflare-worker' },
  { ok: true, status: 'verified-for-probed-dependencies', checks: {
    worker: { ok: true }, assets: { ok: true }, database: { ok: true, source: 'neon-hyperdrive',
      probe: 'fixed-operational-exact-count-query', connectionRegistryRows: 0 },
  } },
  { ok: true, status: 'operational-data-observed', evidence: { source: 'neon-hyperdrive', exactRowCounts: true },
    summary: { connectionApprovals: 0, connectionEvents: 1, registeredConnections: 0,
      intelligenceAnalyses: 2, intelligenceEvidence: 3, intelligenceReports: 4 } },
  { ok: true, status: 'ready', identity: { ready: true, domainConfigured: true,
    emailConfigured: true, domainOwnedOrVerified: true, domainStatus: 'verified' } },
  { service: 'glorifier-neural', status: 'healthy', checks: { process: 'VERIFIED' } },
  { status: 'READY', checks: { providers: 'VERIFIED', database: 'VERIFIED',
    authentication: 'VERIFIED', rate_limit: 'VERIFIED' }, execution: { inference_performed: false } },
];
const validResponse = (index, status = 200) => response(status, JSON.stringify(healthy[index]));
const RECORDED_AT = '2026-11-02T05:00:00.000Z';

const response = (status = 200, body = JSON.stringify({ ok: true }), contentType = 'application/json') => {
  return new Response(body, {
    status,
    headers: { 'Content-Type': contentType },
  });
}

test('accepts the public Pages origin and preserves explicit direct Worker probes', () => {
  const direct = 'https://glorifier.glorifier.workers.dev';
  assert.equal(parseBase(direct).origin, direct);
  assert.equal(parseBase(APPROVED_ORIGIN).origin, APPROVED_ORIGIN);

  for (const rejected of [
    '',
    ' ',
    'http://glorifier.glorifier.workers.dev',
    'https://localhost',
    'https://127.0.0.1',
    'https://10.0.0.2',
    'https://169.254.169.254',
    'https://[::1]',
    'https://[fc00::1]',
    'https://[fe80::1]',
    'https://[::ffff:127.0.0.1]',
    'https://external.example',
    'https://glorifier.pages.dev.external.example',
    'https://glorifier.pages.dev/path',
    'https://glorifier.pages.dev:8443',
    'https://user:pass@glorifier.pages.dev',
    'https://glorifier.pages.dev?target=redirect',
    'https://glorifier.glorifier.workers.dev.evil.example',
    'https://user:pass@glorifier.glorifier.workers.dev',
    'https://glorifier.glorifier.workers.dev:444',
    'https://glorifier.glorifier.workers.dev/private',
    'https://glorifier.glorifier.workers.dev/?redirect=https://localhost',
  ]) {
    assert.throws(() => parseBase(rejected), /approved HTTPS origin/);
  }
});

test('runs all six probes with injected fetch and requires HTTP 2xx', async () => {
  const calls = [];
  const result = await run({
    base: APPROVED_ORIGIN,
    fetchImpl: (url, init) => {
      calls.push({ url: String(url), init });
      return validResponse(calls.length - 1);
    },
    now: () => new Date(RECORDED_AT),
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.results.length, PROBE_PATHS.length);
  assert.equal(calls.length, PROBE_PATHS.length);
  assert.ok(calls.every(({ init }) => init.method === 'GET'));
  assert.ok(calls.every(({ init }) => init.redirect === 'manual'));
  assert.ok(calls.every(({ init }) => init.signal instanceof AbortSignal));
  assert.deepEqual(
    calls.map(({ url }) => new URL(url).pathname + new URL(url).search),
    PROBE_PATHS,
  );
  assert.ok(result.results.every((item) => item.recordedAt === RECORDED_AT));
  assert.ok(result.results.every((item) => item.target === APPROVED_ORIGIN));
  assert.ok(result.results.every((item) => item.ok === true));
});

test('treats unexpected 4xx and 5xx responses as verification failures', async () => {
  const statuses = [200, 200, 200, 404, 429, 503];
  assert.equal(statuses.length, PROBE_PATHS.length, 'status fixtures must cover every probe');
  const result = await run({
    base: APPROVED_ORIGIN,
    fetchImpl: () => validResponse(PROBE_PATHS.length - statuses.length, statuses.shift()),
    now: () => new Date(RECORDED_AT),
  });

  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.results.map((item) => item.ok), [
    true, true, true, false, false, false,
  ]);
});

test('rejects successful HTTP responses that do not contain valid JSON', async () => {
  const responses = [
    response(200, '<html>unexpected login page</html>', 'text/html'),
    response(200, 'not-json'),
    ...PROBE_PATHS.slice(2).map((_, index) => validResponse(index + 2)),
  ];
  const result = await run({
    base: APPROVED_ORIGIN,
    fetchImpl: () => responses.shift(),
    now: () => new Date(RECORDED_AT),
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.results[0].responseShape, 'non-json');
  assert.equal(result.results[1].responseShape, 'invalid-json');
  assert.ok(result.results.slice(2).every((item) => item.ok === true));
});

test('continues every probe after network failures and returns a nonzero result', async () => {
  let attempts = 0;
  const result = await run({
    base: APPROVED_ORIGIN,
    fetchImpl: () => {
      attempts += 1;
      throw new Error('simulated network failure');
    },
    now: () => new Date(RECORDED_AT),
  });

  assert.equal(attempts, PROBE_PATHS.length);
  assert.equal(result.exitCode, 1);
  assert.equal(result.results.length, PROBE_PATHS.length);
  assert.ok(result.results.every((item) => item.ok === false));
  assert.ok(result.results.every((item) => item.error === 'Error'));
});

test('matches JSON media types exactly and case-insensitively', () => {
  for (const accepted of [
    'application/json',
    'application/json; charset=utf-8',
    'Application/JSON',
    'application/problem+json',
  ]) {
    assert.equal(isJsonMediaType(accepted), true, accepted);
  }
  for (const rejected of [
    'text/html',
    'text/plain; note=application/json',
    'text/html; profile=+json',
    'unknown',
    undefined,
  ]) {
    assert.equal(isJsonMediaType(rejected), false, String(rejected));
  }
});

test('treats redirects as verification failures', async () => {
  const result = await run({
    base: APPROVED_ORIGIN,
    fetchImpl: () => new Response(null, {
      status: 302,
      headers: { Location: 'https://external.example/' },
    }),
    now: () => new Date(RECORDED_AT),
  });

  assert.equal(result.exitCode, 1);
  assert.ok(result.results.every((item) => item.ok === false && item.status === 302));
});

test('CLI entrypoint handles promise completion without the void anti-pattern', () => {
  const source = require('node:fs').readFileSync(
    require.resolve('./verify-issue-432-readonly.cjs'),
    'utf8',
  );

  assert.doesNotMatch(source, /\bvoid\s+main\s*\(/);
  assert.match(source, /main\(\)\.catch\(/);
});

test('CLI reports usage and exits with code 2 when no base URL is provided', async () => {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const execute = promisify(execFile);

  await assert.rejects(
    () => execute(process.execPath, [require.resolve('./verify-issue-432-readonly.cjs')]),
    (error) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /Usage:/);
      return true;
    },
  );
});

test('unexpected CLI rejection writes a safe error to stderr and sets exit code 1', () => {
  const writes = [];
  const processStub = {
    stderr: { write: (message) => writes.push(message) },
    exitCode: 0,
  };

  handleUnexpectedCliRejection(new Error('unexpected failure'), processStub);

  assert.deepEqual(writes, ['ERROR: unexpected failure\n']);
  assert.equal(processStub.exitCode, 1);
});

test('unexpected non-Error rejection uses a generic message', () => {
  const writes = [];
  const processStub = {
    stderr: { write: (message) => writes.push(message) },
    exitCode: 0,
  };

  handleUnexpectedCliRejection('untrusted rejection value', processStub);

  assert.deepEqual(writes, ['ERROR: verification failed\n']);
  assert.equal(processStub.exitCode, 1);
});

test('a generic HTTP 200 JSON envelope proves none of the six contracts', async () => {
  const result = await run({
    base: APPROVED_ORIGIN,
    fetchImpl: () => response(200, JSON.stringify({ ok: true, details: 'private-fixture' })),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.results.length, 6);
  assert.ok(result.results.every(item => !item.ok && item.responseShape === 'json' && item.status === 200));
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
});

test('read-only acceptance requires complete identity evidence even when a probe claims readiness', async () => {
  for (const identity of [{ ready: true }, { ...healthy[3].identity, domainOwnedOrVerified: false }]) {
    let index = 0;
    const result = await run({
      base: APPROVED_ORIGIN,
      fetchImpl: () => {
        const probe = index++;
        return probe === 3 ? response(200, JSON.stringify({ ...healthy[3], identity })) : validResponse(probe);
      },
    });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.results.filter(item => !item.ok).map(item => item.path), ['/api/identity']);
  }
});
