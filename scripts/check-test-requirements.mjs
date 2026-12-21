import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
// Use fixed Git install locations rather than searching PATH.
const GIT_CANDIDATES = process.platform === 'win32'
  ? [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    ...(process.env.LOCALAPPDATA ? [`${process.env.LOCALAPPDATA}\\Programs\\Git\\cmd\\git.exe`] : []),
  ]
  : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
const GIT_EXECUTABLE = GIT_CANDIDATES.find((candidate) => existsSync(candidate)) ?? GIT_CANDIDATES[0];
const target = process.argv[2];

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (target === 'homepage') {
  let executable;
  try {
    const { chromium } = await import('@playwright/test');
    executable = process.env.HOMEPAGE_CHROMIUM_PATH || chromium.executablePath();
  } catch (error) {
    fail(
      'Cannot run test:homepage: Playwright is not available.\n' +
      'Install dependencies with: npm ci\n' +
      `Details: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!executable || !existsSync(executable)) {
    fail(
      'Cannot run test:homepage: the Playwright Chromium browser is not installed.\n' +
      `Expected browser path: ${executable || '(unknown)'}\n` +
      'Install it with: npx playwright install chromium\n' +
      'Or set HOMEPAGE_CHROMIUM_PATH to a Chromium executable.',
    );
  }
} else if (target === 'digital-me') {
  // The Digital Me tests run Git with an empty global config, so check the
  // repository the same way.
  const result = spawnSync(GIT_EXECUTABLE, ['rev-parse', '--is-inside-work-tree'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  if (result.error?.code === 'ENOENT') {
    fail(
      `Cannot run test:digital-me: Git was not found at ${GIT_CANDIDATES.join(', ')}.\n` +
      'Install Git and run the test again.',
    );
  }
  if (result.status !== 0) {
    const details = `${result.stderr || ''}${result.stdout || ''}`.trim();
    if (/dubious ownership/i.test(details)) {
      fail(
        'Cannot run test:digital-me: Git does not trust this checkout (dubious ownership).\n' +
        `Allow it with: git config --global --add safe.directory ${repoRoot}\n` +
        `Details: ${details}`,
      );
    }
    fail(
      `Cannot run test:digital-me: Git cannot read the repository at ${repoRoot}.\n` +
      (details ? `Details: ${details}` : 'Check that this folder is a Git checkout.'),
    );
  }
} else if (target === 'agent-state-store-integration') {
  if (!process.env.AGENT_STATE_TEST_DATABASE_URL) {
    fail(
      'Cannot run test:agent-state-store-integration: AGENT_STATE_TEST_DATABASE_URL is not set.\n' +
      'Set it to a PostgreSQL connection URL for a test database. It must be different from DATABASE_URL.\n' +
      'Example: AGENT_STATE_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/glorifier_test npm run test:agent-state-store-integration',
    );
  }
} else if (target === 'supabase-default-privileges') {
  if (!process.env.SUPABASE_DEFAULT_PRIVILEGES_TEST_DATABASE_URL) {
    fail(
      'Cannot run test:supabase-default-privileges: SUPABASE_DEFAULT_PRIVILEGES_TEST_DATABASE_URL is not set.\n' +
      'Set it to a PostgreSQL connection URL for a test database.\n' +
      'Example: SUPABASE_DEFAULT_PRIVILEGES_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/glorifier_test npm run test:supabase-default-privileges',
    );
  }
} else {
  fail(`Unknown test requirement check: ${target ?? '(none)'}`);
}
