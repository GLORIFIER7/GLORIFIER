import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const sdk = '@glorifier7/neural-sdk';
const allowed = ['LICENSE', 'README.md', 'index.d.ts', 'index.mjs', 'package.json'];
function resolveNpmInvocation(
  platform = process.platform,
  node = process.execPath,
  fromNpm = process.env.npm_execpath,
  fileExists = existsSync,
) {
  // Under npm test, npm_execpath points to the JS entry point. Node's Windows
  // distribution also bundles it beside node.exe for direct node --test runs.
  const path = platform === 'win32' ? win32 : posix;
  const bundled = path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const cli = [fromNpm, bundled].find((candidate) => typeof candidate === 'string' &&
    path.isAbsolute(candidate) && path.basename(candidate).toLowerCase() === 'npm-cli.js' &&
    fileExists(candidate));
  if (cli) return [node, cli];
  if (platform !== 'win32') return ['npm'];
  throw new Error('Could not locate the npm CLI on Windows. Run this suite using npm test.');
}

function runNpm(args, cwd = root) {
  const [command, ...prefix] = resolveNpmInvocation();
  return execFileSync(command, [...prefix, ...args], { cwd, encoding: 'utf8', timeout: 20000 });
}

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

test('Windows launches the npm CLI script through Node, never the cmd shim', () => {
  const node = String.raw`C:\Program Files\nodejs\node.exe`;
  const cli = String.raw`C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js`;
  const npmCmd = String.raw`C:\Program Files\nodejs\npm.cmd`;
  assert.deepEqual(resolveNpmInvocation('win32',node,cli,p=>p===cli),[node,cli]);
  assert.deepEqual(resolveNpmInvocation('win32',node,npmCmd,p=>p===cli),[node,cli]);
  assert.throws(()=>resolveNpmInvocation('win32',node,npmCmd,()=>false),/npm CLI/);
  assert.deepEqual(resolveNpmInvocation('linux','/usr/bin/node',undefined,()=>false),['npm']);
});
