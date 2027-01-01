import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runCli } from '../../scripts/glorifier-cli.mjs';

const token = randomBytes(24).toString('hex');
async function fixture(t, respond) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null });
    respond(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { GLORIFIER_CLI_ORIGIN: `http://127.0.0.1:${server.address().port}`, GLORIFIER_CLI_TOKEN: token };
  const invoke = async (args, settings = env) => {
    const out = [], err = [];
    const exit = await runCli(args, settings, value => out.push(value), value => err.push(value));
    return { exit, out, err };
  };
  return { calls, env, invoke };
}
const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

test('CLI uses existing governed mission routes; plan admits but cannot grant approval', async t => {
  const testServer = await fixture(t, (req, res) => json(res, req.method === 'POST' ? 201 : 200, { ok: true, accepted: true, executionStarted: false, duplicate: false, mission: { id: 'mission-test', idempotencyKey: 'key-1', objective: 'Inspect fixture' }, report: { missionId: 'mission-test' } }));
  for (const args of [['status'], ['missions'], ['report', 'mission-test'], ['plan', 'key-1', 'Inspect fixture'], ['cancel', 'mission-test', '  Stop test  ']]) {
    const result = await testServer.invoke(args);
    assert.equal(result.exit, 0);
    assert.equal(JSON.parse(result.out[0]).result.ok, true);
  }
  assert.deepEqual(testServer.calls.map(({ method, url, body }) => ({ method, url, body })), [
    { method: 'GET', url: '/api/autopilot/status', body: null },
    { method: 'GET', url: '/api/autopilot/missions', body: null },
    { method: 'GET', url: '/api/autopilot/missions/mission-test/report', body: null },
    { method: 'POST', url: '/api/autopilot/missions', body: { idempotencyKey: 'key-1', objective: 'Inspect fixture' } },
    { method: 'POST', url: '/api/autopilot/missions/mission-test/cancel', body: { reason: 'Stop test' } },
  ]);
  assert.ok(testServer.calls.every(call => call.auth === `Bearer ${token}`));
});

test('CLI rejects external origins, missing auth, path traversal and unsupported execution before dispatch', async t => {
  const testServer = await fixture(t, (_req, res) => json(res, 200, { ok: true }));
  for (const [args, settings] of [
    [['status'], { ...testServer.env, GLORIFIER_CLI_ORIGIN: 'https://example.invalid' }],
    [['status'], { ...testServer.env, GLORIFIER_CLI_ORIGIN: 'http://127.0.0.1:80@other.invalid' }],
    [['status'], {}], [['report', '../secret'], testServer.env], [['toString'], testServer.env], [['__proto__'], testServer.env], [['status', 'extra'], testServer.env], [['run', 'command'], testServer.env], [['plan', 'key', ''], testServer.env], [['plan', 'k'.repeat(129), 'objective'], testServer.env],
  ]) assert.equal((await testServer.invoke(args, settings)).exit, 1);
  assert.equal((await testServer.invoke(['--help'], {})).exit, 0);
  assert.equal(testServer.calls.length, 0);
});

test('CLI refuses redirects, failure bodies, false JSON and echoed credentials without retry', async t => {
  const replies = [
    res => { res.writeHead(302, { Location: '/different' }); res.end(); },
    res => json(res, 503, { ok: false, error: token }),
    res => json(res, 200, { ok: false }),
    res => json(res, 200, { ok: true, secret: token }),
    res => json(res, 200, { ok: true, long: 'x'.repeat(1024 * 1024) }),
  ];
  const testServer = await fixture(t, (_req, res) => replies.shift()(res));
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await testServer.invoke(['status']);
    assert.equal(result.exit, 1);
    assert.deepEqual(result.out, []);
    assert.ok(!result.err.join('').includes(token));
  }
  assert.equal(testServer.calls.length, 5);
});

test('CLI reads a full page of large missions, and still bounds every other answer', async t => {
  // One page of the server: 50 missions, each with the longest objective in a three-byte script.
  const missions = Array.from({ length: 50 }, (_, index) => ({ id: `mission-${index}`, objective: 'ກ'.repeat(20_000) }));
  const testServer = await fixture(t, (_req, res) => json(res, 200, { ok: true, missions }));
  const listed = await testServer.invoke(['missions']);
  assert.equal(listed.exit, 0, listed.err.join(''));
  assert.deepEqual(JSON.parse(listed.out[0]).result.missions, missions);
  const refused = await testServer.invoke(['status']);
  assert.equal(refused.exit, 1);
  assert.match(refused.err[0], /exceeded the size limit/);
});

test('CLI rejects a misleading admission receipt and is runnable through an npm-bin symlink', async t => {
  const testServer = await fixture(t, (_req, res) => json(res, 201, { ok: true, accepted: true, executionStarted: true, mission: { id: 'mission-test' } }));
  assert.equal((await testServer.invoke(['plan', 'key-1', 'Inspect fixture'])).exit, 1);
  if (process.platform !== 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'glorifier-cli-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const link = join(dir, 'glorifier');
    symlinkSync(fileURLToPath(new URL('../../scripts/glorifier-cli.mjs', import.meta.url)), link);
    const result = spawnSync(process.execPath, [link, '--help'], { encoding: 'utf8', env: {} });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /governed mission CLI/);
  }
});


test('CLI binds admission and report receipts to the requested scope', async t => {
  const replies = [
    [201, { ok: true, accepted: true, duplicate: false, executionStarted: false, mission: { id: 'mission-test', idempotencyKey: 'wrong', objective: 'Inspect fixture' } }],
    [201, { ok: true, accepted: true, duplicate: false, executionStarted: false, mission: { id: 'mission-test', idempotencyKey: 'key-1', objective: 'different' } }],
    [200, { ok: true, accepted: true, duplicate: false, executionStarted: false, mission: { id: 'mission-test', idempotencyKey: 'key-1', objective: 'Inspect fixture' } }],
    [200, { ok: true, accepted: true, duplicate: true, executionStarted: false, mission: { id: 'mission-test', idempotencyKey: 'key-1', objective: 'Inspect fixture' } }],
    [200, { ok: true, report: { missionId: 'different' } }],
  ];
  const testServer = await fixture(t, (_req, res) => json(res, ...replies.shift()));
  const plan = ['plan', 'key-1', '  Inspect fixture  '];
  for (let attempt = 0; attempt < 3; attempt++) assert.equal((await testServer.invoke(plan)).exit, 1);
  assert.equal((await testServer.invoke(plan)).exit, 0);
  assert.equal((await testServer.invoke(['report', 'mission-test'])).exit, 1);
  assert.equal(testServer.calls.length, 5);
});
