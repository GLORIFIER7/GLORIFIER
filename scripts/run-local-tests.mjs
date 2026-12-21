import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url));
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

// These scripts need a browser, a trusted Git checkout, or a test database.
// Run them directly with the matching setup; each one explains what is missing.
const excluded = new Map([
  ['test:homepage', 'needs the Playwright Chromium browser'],
  ['test:digital-me', 'needs Git to trust this checkout'],
  ['test:agent-state-store-integration', 'needs AGENT_STATE_TEST_DATABASE_URL'],
  ['test:supabase-default-privileges', 'needs SUPABASE_DEFAULT_PRIVILEGES_TEST_DATABASE_URL'],
  ['test:local', 'this runner'],
]);

const names = Object.keys(manifest.scripts ?? {}).filter(
  (name) => name.startsWith('test:') && !excluded.has(name),
);

if (names.length === 0) {
  console.error('No local test scripts found in package.json.');
  process.exit(1);
}

// Run npm's own JavaScript entry point with Node when npm started this runner.
// Windows cannot spawn npm.cmd without a shell, and this also avoids a PATH search.
const npmCli = process.env.npm_execpath;
if (!npmCli && process.platform === 'win32') {
  console.error('Run this through npm: npm run test:local');
  process.exit(1);
}
const [npmCommand, npmPrefix] = npmCli ? [process.execPath, [npmCli]] : ['npm', []];
const failed = [];

console.log(`Running ${names.length} local test scripts.`);
console.log(`Skipped: ${[...excluded.keys()].filter((name) => name in (manifest.scripts ?? {})).map((name) => `${name} (${excluded.get(name)})`).join(', ')}`);
console.log('');

for (const name of names) {
  console.log(`>>> ${name}`);
  const result = spawnSync(npmCommand, [...npmPrefix, 'run', name], { stdio: 'inherit' });
  if (result.error) {
    console.error(`Could not start ${name}: ${result.error.message}`);
    failed.push(name);
  } else if (result.status !== 0) {
    failed.push(name);
  }
}

console.log('');
if (failed.length > 0) {
  console.error(`${failed.length} local test script(s) failed:`);
  for (const name of failed) console.error(`  npm run ${name}`);
  process.exit(1);
}
console.log(`All ${names.length} local test scripts passed.`);
