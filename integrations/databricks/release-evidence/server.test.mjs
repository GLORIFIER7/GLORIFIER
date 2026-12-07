import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';

test('preview uses supplied port and serves only public, read-only evidence', { timeout: 10000 }, async () => {
  const holder = createServer();
  holder.listen(0, '127.0.0.1');
  await once(holder, 'listening');
  const { port } = holder.address();
  await new Promise((resolve, reject) => holder.close((err) => err ? reject(err) : resolve()));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: { DATABRICKS_APP_PORT: String(port), PORT: 'invalid-precedence-test' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      once(child, 'exit').then(([code]) => { throw new Error('Preview exited: ' + code); }),
    ]);
    const root = 'http://127.0.0.1:' + port;
    const health = await fetch(root + '/healthz');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok', scope: 'release-evidence-preview' });
    const evidence = await fetch(root);
    assert.equal(evidence.status, 200);
    assert.equal((await evidence.json()).repository, 'https://github.com/GLORIFIER7/GLORIFIER');
    assert.equal((await fetch(root, { method: 'POST' })).status, 405);
    assert.equal((await fetch(root + '/missing')).status, 404);
  } finally {
    child.kill();
  }
});
