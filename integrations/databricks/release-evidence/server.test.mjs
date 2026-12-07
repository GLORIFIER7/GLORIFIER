import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createPreviewServer, getListenOptions } from './server.mjs';

test('ordinary runs bind to loopback and Databricks uses its managed port', () => {
  assert.deepEqual(getListenOptions({}), { host: '127.0.0.1', port: 8000 });
  assert.deepEqual(getListenOptions({ PORT: '9000' }), { host: '127.0.0.1', port: 9000 });
  assert.deepEqual(getListenOptions({ DATABRICKS_APP_PORT: '9001', PORT: 'invalid' }),
    { host: '0.0.0.0', port: 9001 });
  for (const value of ['', '0', '-1', '1.5', '65536', 'invalid']) {
    assert.throws(() => getListenOptions({ DATABRICKS_APP_PORT: value }), /Invalid app port/);
  }
});

test('preview serves only public, read-only evidence', { timeout: 10000 }, async (t) => {
  const server = createPreviewServer();
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
    });
  });
  const listening = once(server, 'listening');
  server.listen({ ...getListenOptions({}), port: 0 });
  await listening;
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const root = 'http://127.0.0.1:' + port;
  const health = await fetch(root + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', scope: 'release-evidence-preview' });
  const evidence = await fetch(root);
  assert.equal(evidence.status, 200);
  assert.equal((await evidence.json()).repository, 'https://github.com/GLORIFIER7/GLORIFIER');
  const post = await fetch(root, { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');
  assert.equal((await fetch(root + '/missing')).status, 404);
});
