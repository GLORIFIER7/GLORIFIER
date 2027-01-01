import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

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

function isolatedServerEnvironment(port, fixtureHome, settings) {
  // Never inherit real provider or DB credentials through a name-pattern allowlist.
  const env = Object.fromEntries(['PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TZ'].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  return {
    ...env, HOME: fixtureHome,
    PORT: String(port),
    GLORIFIER_LOOPBACK_ONLY: 'true',
    NODE_ENV: 'production',
    ...settings,
  };
}

const isRunning = (child) => child.exitCode === null && child.signalCode === null;

/** Resolves to nothing once the health check answers as expected, and to what it answered until then. */
async function healthProblem(baseUrl, healthStatus) {
  try {
    const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2_000) });
    return response.status === healthStatus ? '' : `health returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`;
  } catch (error) {
    return String(error);
  }
}

async function waitForHealth(baseUrl, child, getOutput, healthStatus) {
  const deadline = Date.now() + 60_000;
  let problem = 'health endpoint did not become ready';
  while (problem && Date.now() < deadline) {
    assert.ok(isRunning(child), `server exited before becoming healthy: ${getOutput()}`);
    problem = await healthProblem(baseUrl, healthStatus);
    if (problem) await delay(250);
  }
  assert.equal(problem, '', `server did not become healthy; output: ${getOutput()}`);
}

async function stopServer(child) {
  if (!isRunning(child)) return;
  const exit = once(child, 'exit').catch(() => undefined);
  child.kill('SIGTERM');
  await Promise.race([exit, delay(12_000)]);
  if (isRunning(child)) {
    child.kill('SIGKILL');
    await exit;
  }
}

/** Starts the real server in production mode with these settings alone, and stops it when the test ends. */
export async function startIsolatedServer(t, settings, { healthStatus = 200 } = {}) {
  assert.equal(existsSync(join(process.cwd(), '.env')), false, 'HTTP acceptance refuses a checkout containing a local .env');
  const fixtureHome = mkdtempSync(join(tmpdir(), 'glorifier-http-test-'));
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--import', 'tsx/esm', 'server.ts'], {
    cwd: process.cwd(),
    env: isolatedServerEnvironment(port, fixtureHome, settings),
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

  await waitForHealth(baseUrl, child, () => output, healthStatus);
  return { baseUrl, output: () => output };
}
