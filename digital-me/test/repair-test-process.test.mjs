import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { runRepairTests } from '../src/repair-test-process.mjs';

const proof = 'digital-me/test/proof.test.mjs';
function fixture(t, code) {
  const cwd = mkdtempSync(join(tmpdir(), 'repair-proof-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'digital-me/test'), { recursive: true });
  writeFileSync(join(cwd, proof), code);
  return cwd;
}

test('proof runner keeps the TAP exit code and only permits scoped test paths and bounded settings', async t => {
  const cwd = fixture(t, `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('red proof', () => assert.fail('évidence'));
  `);
  const result = await runRepairTests(cwd, [proof]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^not ok 1 - red proof/m);
  assert.match(result.stdout, /évidence/);
  for (const paths of [[], Array(1), ['--help'], ['../proof.test.mjs'], ['digital-me/test/../proof.test.mjs']]) {
    await assert.rejects(runRepairTests(cwd, paths), /REPAIR_TEST_PROCESS_FAILED/);
  }
  for (const options of [{ timeout: 0 }, { timeout: 90_001 }, { maxBuffer: 4_194_305 }]) {
    await assert.rejects(runRepairTests(cwd, [proof], options), /REPAIR_TEST_PROCESS_FAILED/);
  }
  await assert.rejects(runRepairTests(join(cwd, 'missing'), [proof]), /REPAIR_TEST_PROCESS_FAILED/);
});

test('proof output overflow is never a red or green proof', async t => {
  const cwd = fixture(t, "console.log('a'.repeat(64 * 1024));");
  await assert.rejects(runRepairTests(cwd, [proof], { maxBuffer: 1024 }), /REPAIR_TEST_PROCESS_FAILED/);
});

test('a proof that cannot start for want of file handles fails without ending the supervisor',
  { skip: process.platform === 'win32', timeout: 15_000 }, async t => {
    const cwd = fixture(t, '');
    const module = new URL('../src/repair-test-process.mjs', import.meta.url).href;
    writeFileSync(join(cwd, 'supervisor.mjs'), `
      import { closeSync, openSync } from 'node:fs';
      import { setTimeout as pause } from 'node:timers/promises';
      import { runRepairTests } from ${JSON.stringify(module)};
      const held = [];
      try {
        for (;;) held.push(openSync('/dev/null'));
      } catch (error) {
        if (error.code !== 'EMFILE') throw error;
      }
      let reason;
      try {
        await runRepairTests(process.cwd(), [${JSON.stringify(proof)}], { timeout: 200 });
      } catch (error) {
        reason = error.message;
      }
      held.forEach(handle => closeSync(handle));
      await pause(400); // Past the proof's own deadline.
      process.exitCode = reason === 'REPAIR_TEST_PROCESS_FAILED' && process.listenerCount('SIGTERM') === 0 ? 0 : 1;
    `);
    // Only a shell can lower the limit that Node raises for itself. The command is fixed text.
    const supervisor = spawn('/bin/sh', ['-c', 'ulimit -n 128 && exec "$NODE" supervisor.mjs'],
      { cwd, env: { NODE: process.execPath }, stdio: 'ignore' });
    assert.deepEqual(await once(supervisor, 'close'), [0, null]);
  });

// The helper ignores SIGTERM and has no inherited pipes. Its own finite lifetime
// keeps even a regressed test bounded. A parent-only kill leaves a marker behind.
for (const mode of ['timeout', 'successful exit', 'output overflow']) {
  test(`POSIX proof group stops the helper on ${mode}`, { skip: process.platform === 'win32' }, async t => {
    const cwd = fixture(t, `
      import { spawn } from 'node:child_process';
      import { existsSync } from 'node:fs';
      import { setTimeout as pause } from 'node:timers/promises';
      process.on('SIGTERM', () => {});
      const child = spawn(process.execPath, ['-e', \`
        process.on('SIGTERM', () => {});
        const fs = require('node:fs');
        fs.writeFileSync('ready', '');
        setInterval(() => {
          if (fs.existsSync('returned')) fs.writeFileSync('leaked', '');
        }, 20);
        setTimeout(() => process.exit(), 8000);
      \`], { stdio: 'ignore' });
      while (!existsSync('ready')) await pause(10);
      if ('${mode}' === 'output overflow') console.log('x'.repeat(65536));
      if ('${mode}' === 'successful exit') child.unref();
    `);
    await assert.rejects(runRepairTests(cwd, [proof], { timeout: 2500, maxBuffer: 4096 }), /REPAIR_TEST_PROCESS_FAILED/);
    assert.ok(existsSync(join(cwd, 'ready')), 'the helper really ran');
    writeFileSync(join(cwd, 'returned'), '');
    await pause(200);
    assert.equal(existsSync(join(cwd, 'leaked')), false);
  });
}

for (const [signal, handled] of [['SIGTERM', false], ['SIGINT', false], ['SIGHUP', false], ['SIGTERM', true]]) {
  test(`supervisor ${signal} stops the proof and preserves ${handled ? 'prior listener' : 'exit signal'}`,
    { skip: process.platform === 'win32', timeout: 15_000 }, async t => {
      const cwd = fixture(t, `
        import { writeFileSync } from 'node:fs';
        writeFileSync('ready', '');
        setTimeout(() => writeFileSync('escaped', ''), 400);
      `);
      const module = new URL('../src/repair-test-process.mjs', import.meta.url).href;
      const supervisor = spawn(process.execPath, ['--input-type=module', '--eval', `
        import { writeFileSync } from 'node:fs';
        import { runRepairTests } from ${JSON.stringify(module)};
        if (${handled}) process.once('SIGTERM', () => writeFileSync('handled', ''));
        try {
          await runRepairTests(process.cwd(), [${JSON.stringify(proof)}]);
          process.exitCode = 1;
        } catch (error) {
          if (error.message !== 'REPAIR_TEST_PROCESS_FAILED') throw error;
        }
      `], { cwd, env: {}, stdio: 'ignore' });
      const done = once(supervisor, 'close');
      t.after(() => {
        if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill('SIGKILL');
      });
      const end = Date.now() + 10_000;
      while (!existsSync(join(cwd, 'ready')) && Date.now() < end) await pause(10);
      assert.ok(existsSync(join(cwd, 'ready')));
      assert.ok(supervisor.kill(signal));
      assert.deepEqual(await done, handled ? [0, null] : [null, signal]);
      assert.equal(existsSync(join(cwd, 'handled')), handled);
      await pause(500);
      assert.equal(existsSync(join(cwd, 'escaped')), false);
    });
}
