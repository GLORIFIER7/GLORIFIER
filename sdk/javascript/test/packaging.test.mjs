import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const sdk = '@glorifier7/neural-sdk';
const allowed = ['LICENSE', 'README.md', 'index.d.ts', 'index.mjs', 'package.json'];
const npmCli = process.env.npm_execpath;
const runNpm = (args, cwd = root) => (npmCli
  ? execFileSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', timeout: 20000 })
  : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    cwd, encoding: 'utf8', timeout: 20000, shell: process.platform === 'win32',
  }));

test('scoped SDK identifies the GitHub source and explicitly targets public npm', () => {
  assert.equal(manifest.name, sdk);
  assert.equal(manifest.repository?.url, 'git+https://github.com/GLORIFIER7/GLORIFIER.git');
  assert.equal(manifest.repository?.directory, 'sdk/javascript');
  assert.equal(manifest.publishConfig?.access, 'public');
  assert.equal(manifest.publishConfig?.registry, 'https://registry.npmjs.org');
  assert.equal(manifest.exports['.'].types, './index.d.ts');
  assert.equal(manifest.exports['.'].import, './index.mjs');
  assert.deepEqual(manifest.dependencies ?? {}, {});
});

test('registry tarball lists exactly the distribution files and imports after offline install', () => {
  const dir = mkdtempSync(join(tmpdir(), 'glorifier-sdk-pack-'));
  try {
    const [pack] = JSON.parse(runNpm(['pack', '--json', '--offline', '--ignore-scripts', '--pack-destination', dir, '--cache', join(dir,'cache')]));
    assert.equal(pack.name, sdk);
    assert.deepEqual(pack.files.map(f => f.path).sort(), allowed);
    assert.ok(pack.size > 0 && pack.integrity.startsWith('sha512-'));
    writeFileSync(join(dir,'package.json'),'{"name":"sdk-smoke-fixture","private":true,"type":"module"}\n');
    runNpm(['install','--offline','--ignore-scripts','--no-audit','--no-fund','--package-lock=false','--no-save','--cache',join(dir,'cache'),join(dir,pack.filename)], dir);
    const output = execFileSync(process.execPath, ['--input-type=module','-e',
      "import {GlorifierNeuralClient,GlorifierApiError} from '@glorifier7/neural-sdk'; if(typeof GlorifierNeuralClient !== 'function' || typeof GlorifierApiError !== 'function') process.exit(1); process.stdout.write('installed SDK exports load');"],
      { cwd:dir, encoding:'utf8', timeout:10000 });
    assert.equal(output, 'installed SDK exports load');
    assert.ok(readFileSync(join(dir,'node_modules',sdk,'index.d.ts'),'utf8').includes('GlorifierNeuralClient'));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
