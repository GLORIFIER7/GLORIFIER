import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// Exercise the actual HTTP bridge with a controlled Fetch response boundary.
// A second request releases the last frame; no timer simulates tool progress.
const route = `
let release;
let cancelled = false;
export async function githubMcpRoute(request) {
  const path = new URL(request.url).pathname;
  if (path === '/release') { release?.(); return new Response('released'); }
  if (path === '/cancelled') return new Response(String(cancelled));
  if (path === '/empty') return new Response(null, { status: 204 });
  if (path === '/json') return Response.json({ ok: true });
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: first\\n\\n'));
      release = () => { controller.enqueue(encoder.encode('data: final\\n\\n')); controller.close(); };
    },
    cancel() { cancelled = true; }
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}`;

async function startHarness(t) {
  const directory = await mkdtemp(join(tmpdir(), 'glorifier-mcp-stream-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'scripts'), { recursive: true });
  await mkdir(join(directory, 'src/lib'), { recursive: true });
  await cp(fileURLToPath(new URL('./mcp-local-conformance-server.mjs', import.meta.url)),
    join(directory, 'scripts/mcp-local-conformance-server.mjs'));
  await writeFile(join(directory, 'src/lib/github-mcp.ts'), route);
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const child = spawn(process.execPath, ['--experimental-strip-types', join(directory, 'scripts/mcp-local-conformance-server.mjs')], {
    env: { ...process.env, MCP_LOCAL_CONFORMANCE_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', value => { errors += value; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Harness did not start: ${errors}`)), 5000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Harness exited ${code}: ${errors}`)); });
    child.stdout.on('data', value => {
      if (String(value).includes('conformance server listening')) { clearTimeout(timer); resolve(); }
    });
  });
  return `http://127.0.0.1:${port}`;
}

const boundedFetch = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(2000) });

test('sends the first SSE frame before the upstream response closes', async t => {
  const base = await startHarness(t);
  const response = await boundedFetch(`${base}/mcp`);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n');
  assert.equal(await (await boundedFetch(`${base}/release`)).text(), 'released');
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: final\n\n');
  assert.equal((await reader.read()).done, true);
});

test('client disconnect cancels the upstream stream', async t => {
  const base = await startHarness(t);
  const abort = new AbortController();
  const response = await fetch(`${base}/mcp`, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]) });
  assert.equal(new TextDecoder().decode((await response.body.getReader().read()).value), 'data: first\n\n');
  abort.abort();
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (await (await boundedFetch(`${base}/cancelled`)).text() === 'true') return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Upstream stream was not cancelled');
});

test('preserves ordinary JSON and empty responses', async t => {
  const base = await startHarness(t);
  assert.deepEqual(await (await boundedFetch(`${base}/json`)).json(), { ok: true });
  const empty = await boundedFetch(`${base}/empty`);
  assert.equal(empty.status, 204);
  assert.equal(await empty.text(), '');
});
