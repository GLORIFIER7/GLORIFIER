import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
assert.equal(manifest.overrides?.rimraf?.glob, '14.0.6');
const expected = {
  glob: ['14.0.6', 'sha512-OwXjVP2svY5EyLY75Vek96C8qK43gqrt4xsZ+qSILdnaEiJPXkd62mcfUSNx/TQErQRdu5uM5kF67sfONragKw=='],
  minimatch: ['11.0.5', 'sha512-snPlVppFcYWfLLFQGhDxUyBcHNtMlWmn3jtj7pEaO+DP8pqL0IvAzXhMYmn1z9ASNtgmwLBdFxSf4tMUB0OTKA=='],
  '@isaacs/nonrecursive-glob-match': ['1.1.0', 'sha512-GPm/Dbvk5RLmhRnxXIa7nTpK0xtl4E0wj0MslsuNiJ1FIROU+2+9lgUC/dgF7Ey4QCWhfEsgxilMRMCdHPfDfw=='],
};
for (const [name, [version, integrity]] of Object.entries(expected)) {
  const entry = lock.packages?.[`node_modules/${name}`];
  assert.equal(entry?.version, version, name);
  assert.equal(entry?.integrity, integrity, name);
}
assert.equal(lock.packages['node_modules/glob'].dependencies.minimatch, '^11.0.5');
assert.equal(lock.packages['node_modules/minimatch'].dependencies['@isaacs/nonrecursive-glob-match'], '^1.1.0');
for (const [name, entry] of Object.entries(lock.packages)) {
  if (!/(^|\/)node_modules\/glob$/.test(name)) continue;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(entry.version);
  assert.ok(match, `Unexpected glob version at ${name}`);
  const [,a,b,c] = match.map(Number);
  assert.ok(!(a === 13 && (b > 0 || c >= 5)) && !(a === 14 && b === 0 && c <= 5), `Affected version at ${name}: ${entry.version}`);
}
console.log('Targeted lockfile assertions passed. Registry tarballs, audit and CI still require verification.');
