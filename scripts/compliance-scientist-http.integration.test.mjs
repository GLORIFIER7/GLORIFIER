import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

// Distinct ephemeral test-only values; the child receives only these canaries,
// never credentials inherited from the parent environment.
const internalToken = randomBytes(32).toString('hex');
const brandScanSecret = randomBytes(32).toString('hex');

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function isolatedServerEnvironment(port, fixtureHome) {
  // Never inherit real provider or DB credentials through a name-pattern allowlist.
  const env = Object.fromEntries(['PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TZ'].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  return {
    ...env, HOME: fixtureHome,
    PORT: String(port),
    GLORIFIER_LOOPBACK_ONLY: 'true',
    NODE_ENV: 'production',
    GLORIFIER_INTERNAL_SERVICE_TOKEN: internalToken,
    BRAND_MONITOR_WEBHOOK_SECRET: brandScanSecret,
  };
}

async function waitForHealth(baseUrl, child, getOutput) {
  const deadline = Date.now() + 60_000;
  let lastError = 'health endpoint did not become ready';
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`server exited before becoming healthy: ${getOutput()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.status === 200) return;
      lastError = `health returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await delay(250);
  }
  throw new Error(`server did not become healthy: ${lastError}; output: ${getOutput()}`);
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit').catch(() => undefined);
  child.kill('SIGTERM');
  const stopped = await Promise.race([exit.then(() => true), delay(12_000).then(() => false)]);
  if (!stopped && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exit;
  }
}

test('compliance endpoint enforces authentication and fails closed over HTTP when providers are absent', { timeout: 90_000 }, async (t) => {
  assert.equal(existsSync(join(process.cwd(), '.env')), false, 'HTTP acceptance refuses a checkout containing a local .env');
  const fixtureHome = mkdtempSync(join(tmpdir(), 'glorifier-http-test-'));
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--import', 'tsx/esm', 'server.ts'], {
    cwd: process.cwd(),
    env: isolatedServerEnvironment(port, fixtureHome),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  const append = (chunk) => {
    output = (output + chunk.toString()).slice(-12_000);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  t.after(async () => {
    try { await stopServer(child); } finally { rmSync(fixtureHome, { recursive: true, force: true }); }
  });

  await waitForHealth(baseUrl, child, () => output);

  const integrationStatus = await fetch(`${baseUrl}/api/global-verification/status`, {
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(integrationStatus.status, 200);
  assert.deepEqual((await integrationStatus.json()).integrationControl, { available: false });

  const failedRead = await fetch(`${baseUrl}/api/control-plane/integrations`, {
    headers: { 'x-glorifier-internal-token': internalToken },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(failedRead.status, 503);

  const verification = await fetch(`${baseUrl}/api/global-verification/run`, {
    method: 'POST',
    headers: { 'x-glorifier-internal-token': internalToken },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(verification.status, 201);
  const verificationResult = (await verification.json()).verification;
  assert.deepEqual(verificationResult.integrationControl, { available: false });
  assert.ok(verificationResult.lastErrors.some(error =>
    error.startsWith('integration-control: Integration registry observation unavailable')));
  assert.equal((await fetch(`${baseUrl}/api/health`, {
    signal: AbortSignal.timeout(5_000),
  })).status, 200, 'all snapshot consumers leave the process healthy');

  await t.test('public status reads name failing stages without their error text', async () => {
    const publicVerification = await (await fetch(`${baseUrl}/api/global-verification/status`, {
      signal: AbortSignal.timeout(5_000),
    })).json();
    assert.deepEqual(
      publicVerification.lastErrors,
      verificationResult.lastErrors.map(error => error.split(': ', 1)[0]),
      'an anonymous reader sees which stages failed, and only an authorized run returns why',
    );

    const daemon = await (await fetch(`${baseUrl}/api/system/daemon`, {
      signal: AbortSignal.timeout(5_000),
    })).json();
    const failed = daemon.components.filter(component => component.failures > 0);
    assert.ok(failed.length > 0, 'without a database the daemon has failing components to report');
    for (const component of failed) {
      assert.match(component.lastError, /withheld/i, `${component.name} must not expose its error text`);
    }
  });

  await t.test('anonymous reads cannot start provider inference', async () => {
    for (const path of [
      '/api/runtime-verification?probeAi=true',
      '/api/intelligence/report?refresh=true',
      // No report exists yet, so returning one would mean generating it.
      '/api/intelligence/report',
    ]) {
      const response = await fetch(baseUrl + path, { signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, 401, `${path} must need an identity before a provider is contacted`);
    }

    const plainVerification = await fetch(`${baseUrl}/api/runtime-verification?probeAi=false`, {
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(plainVerification.status, 503, 'the read without a probe stays public and reports the missing database');
    assert.equal((await plainVerification.json()).checks.ai.status, 'not-probed');

    const dashboard = await fetch(`${baseUrl}/api/business-intelligence/report`, {
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(dashboard.status, 200);
    assert.equal((await dashboard.json()).generatedAt, null, 'the public dashboard reports a missing report instead of generating one');

    const authorizedProbe = await fetch(`${baseUrl}/api/runtime-verification?probeAi=true`, {
      headers: { 'x-glorifier-internal-token': internalToken },
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(authorizedProbe.status, 503);
    assert.equal((await authorizedProbe.json()).checks.ai.executed, false, 'an authorized probe still runs and fails closed without a provider');
  });

  await t.test('the platform totals are public, one tenant and the asset records are not', async () => {
    const status = async (path) => (await fetch(baseUrl + path, { signal: AbortSignal.timeout(5_000) })).status;
    assert.equal(await status('/api/work-units/summary'), 503, 'public, and reports the missing database');
    assert.equal(await status('/api/work-units/summary?tenantId=acme'), 401);
    assert.equal(await status('/api/assets/verification'), 401);
  });

  await t.test('an unexpected failure answers with a fixed text and no reason', async () => {
    const ask = async (path, body) => {
      const response = await fetch(baseUrl + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', 'x-glorifier-internal-token': internalToken },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      });
      return [response.status, await response.json()];
    };
    assert.deepEqual(await ask('/api/connections'), [503, { ok: false, error: 'Connection registry unavailable' }]);
    assert.deepEqual(await ask('/api/agents/registry'), [500, { ok: false, error: 'Failed to list registered agents' }]);
    assert.deepEqual(await ask('/api/ai/evaluate-offer', {}), [500, { ok: false, error: 'Evaluation failed' }]);
  });

  await t.test('PayPal reports without signing in, and an unconfirmed refund is refused without a reason', async () => {
    const send = (message) => fetch(`${baseUrl}/api/webhooks/paypal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: message,
      signal: AbortSignal.timeout(5_000),
    });
    const other = await send('{ "event_type": "CHECKOUT.ORDER.APPROVED" }');
    assert.equal(other.status, 200, 'the handler receives the text that PayPal signed, not parsed JSON');
    assert.deepEqual(await other.json(), { ok: true, booked: false });
    const refund = await send('{ "event_type": "PAYMENT.CAPTURE.REFUNDED" }');
    assert.equal(refund.status, 503, 'PayPal sends the message again after any answer but success');
    assert.deepEqual(await refund.json(), { ok: false, error: 'The PayPal message was not booked' });
  });

  await t.test('the scheduled brand scan needs only its own secret, which opens no other route', async () => {
    const send = async (path, headers) => (await fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{"observations":[]}',
      signal: AbortSignal.timeout(5_000),
    })).status;
    const scan = '/api/brand-monitor/scan';
    assert.equal(await send(scan, { 'x-brand-monitor-secret': brandScanSecret }), 200);
    assert.equal(await send(scan, { 'x-glorifier-internal-token': internalToken }), 200, 'the owner and the internal service need no second secret');
    assert.equal(await send(scan, { 'x-brand-monitor-secret': `${brandScanSecret}x` }), 401);
    assert.equal(await send(scan, {}), 401);
    assert.equal(await send('/api/brand-monitor/terms', { 'x-brand-monitor-secret': brandScanSecret }), 401);
    for (const term of ['a"b', 'a\\b', 'a\tb', 'x'.repeat(255), 42]) {
      const added = await fetch(baseUrl + '/api/brand-monitor/terms', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-glorifier-internal-token': internalToken },
        body: JSON.stringify({ term }), signal: AbortSignal.timeout(5_000),
      });
      assert.equal(added.status, 400, 'an authorized writer must not store an unscannable phrase');
    }
    const ingest = await fetch(`${baseUrl}${scan}`, { method:'POST', headers:{'content-type':'application/json','x-brand-monitor-secret':brandScanSecret}, body:'{"observations":[]}' });
    const receipt = await ingest.json();
    assert.equal(receipt.status, 'observations_ingested');
    assert.equal(receipt.cleanScanVerified, false);
    const invalid = await fetch(`${baseUrl}${scan}`, { method:'POST', headers:{'content-type':'application/json','x-brand-monitor-secret':brandScanSecret}, body:'{}' });
    assert.equal(invalid.status, 400);
    const invalidEntry = await fetch(`${baseUrl}${scan}`, { method:'POST', headers:{'content-type':'application/json','x-brand-monitor-secret':brandScanSecret}, body:JSON.stringify({observations:[{termId:'x',sourceUrl:'http://not-allowed.example',matchedText:'GLORIFIER'}]}) });
    assert.equal(invalidEntry.status, 400);
    for (const observedAt of [null, '2024-01-01', '2023-02-29T12:00:00Z', '2024-01-01T24:00:00Z', '2024-01-01T00:00:00+16:00', '2024-01-01T00:00:00-00:00']) {
      const invalidTimestamp = await fetch(`${baseUrl}${scan}`, { method:'POST', headers:{'content-type':'application/json','x-brand-monitor-secret':brandScanSecret},
        body:JSON.stringify({observations:[{termId:'x',sourceUrl:'https://example.invalid/',matchedText:'GLORIFIER',observedAt}]}) });
      assert.equal(invalidTimestamp.status, 400);
      assert.equal((await invalidTimestamp.json()).error, 'Invalid brand observation timestamp');
    }
  });

  const unauthenticated = await fetch(`${baseUrl}/api/ai/compliance-scientist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'HTTP integration test: do not contact a provider.' }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(unauthenticated.status, 401, 'an unauthenticated compliance request must be rejected before provider execution');

  const authenticatedButUnconfigured = await fetch(`${baseUrl}/api/ai/compliance-scientist`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-glorifier-internal-token': internalToken,
    },
    body: JSON.stringify({ prompt: 'HTTP integration test: no provider credentials are configured.' }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(authenticatedButUnconfigured.status, 503, 'a request with no configured provider must fail closed, not fabricate a response');

  const body = await authenticatedButUnconfigured.json();
  assert.equal(body.success, false);
  assert.match(body.error, /no analysis was generated/i);
  assert.doesNotMatch(JSON.stringify(body), /legal conclusion was reached|compliance verified|audit completed/i);
});
