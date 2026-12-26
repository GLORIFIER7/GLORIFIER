import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { resolveBinanceReadOnlyApiOrigin } from './binance-api-origin.ts';

// The real Binance check and its timer, without Firebase or a database.
const stubs: Record<string, string> = {
  './auth/backend-auth': 'export const authenticationStatus = () => ({}); export const initializeAuthenticationBackend = async () => {};',
  './asset-registry': ['registerAssetAccount', 'recordAssetEvidence', 'recordAssetAccountEvent']
    .map((name) => `export const ${name} = async () => ({ id: 'fixture-${name}' });`).join(' '),
};
const hook = registerHooks({
  resolve: (specifier, context, next) => (Object.hasOwn(stubs, specifier) && /\/src\/lib\/(?:autonomous-auth-verification|binance-readonly)\.ts$/.test(context.parentURL ?? '')
    ? { url: `fixture:${specifier}`, shortCircuit: true } : next(specifier, context)),
  load: (url, context, next) => (url.startsWith('fixture:')
    ? { format: 'module', source: stubs[url.slice('fixture:'.length)], shortCircuit: true } : next(url, context)),
});
const { verifyBinanceReadOnlyConnection } = await import('./binance-readonly.ts');
const { getAutonomousAuthenticationVerificationSnapshot, getPublicAutonomousAuthenticationVerificationSnapshot, runAutonomousAuthenticationVerification } =
  await import('./autonomous-auth-verification.ts');
hook.deregister();

const LOCATION_REFUSAL = { code: 0, msg: "Service unavailable from a restricted location according to 'b. Eligibility'." };

/** Runs with made-up credentials; every request goes to `answer` and none leaves the process. */
async function withBinance(answer: () => Response, run: (seen: { requests: number; warnings: string[] }) => Promise<void>) {
  const seen = { requests: 0, warnings: [] as string[] };
  const saved = { key: process.env.BINANCE_API_KEY, secret: process.env.BINANCE_API_SECRET, fetch: globalThis.fetch, warn: console.warn, log: console.log };
  process.env.BINANCE_API_KEY = 'fixture-key';
  process.env.BINANCE_API_SECRET = 'fixture-secret';
  globalThis.fetch = async () => { seen.requests += 1; return answer(); };
  console.warn = (...parts: unknown[]) => { seen.warnings.push(parts.map(String).join(' ')); };
  console.log = () => {};
  try { await run(seen); } finally {
    globalThis.fetch = saved.fetch;
    console.warn = saved.warn;
    console.log = saved.log;
    for (const [name, value] of [['BINANCE_API_KEY', saved.key], ['BINANCE_API_SECRET', saved.secret]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

test('uses Binance primary API with no override', () => {
  assert.equal(resolveBinanceReadOnlyApiOrigin(undefined), 'https://api.binance.com');
});

test('accepts explicitly allowlisted Binance API origins', () => {
  for (const origin of ['https://api.binance.com', 'https://api-gcp.binance.com', 'https://api1.binance.com', 'https://api4.binance.com']) {
    assert.equal(resolveBinanceReadOnlyApiOrigin(origin + '/'), origin);
  }
});

test('rejects credential egress to unsafe or misleading origins', () => {
  for (const raw of [
    'http://api.binance.com',
    'https://api.binance.com.attacker.test',
    'https://evil.test',
    'https://api.binance.com@evil.test',
    'https://username:password@api.binance.com',
    'https://api.binance.com:8443',
    'https://api.binance.com/open',
    'https://api.binance.com?next=https://evil.test',
    'https://api.binance.com/#fragment',
    'https://api.binance.com\\@evil.test',
    'not a URL',
  ]) {
    assert.throws(() => resolveBinanceReadOnlyApiOrigin(raw), /Binance API origin must be a permitted HTTPS root origin/, raw);
  }
});

test('a refusal of the server location is not reported as a bad key', async () => {
  await withBinance(() => Response.json(LOCATION_REFUSAL, { status: 451 }), async () => {
    const result = await verifyBinanceReadOnlyConnection();
    assert.equal(result.restrictedLocation, true);
    assert.equal(result.authentication, 'not-tested', 'Binance never looked at the key');
    assert.equal(result.safeForReadOnly, false);
    assert.equal(result.evidenceRecorded, false);
    assert.match(result.authenticationError ?? '', /restricted location/, 'the dashboard reads this text');
  });
  // The same refusal under another status, and a code 0 that says something else.
  await withBinance(() => Response.json(LOCATION_REFUSAL, { status: 403 }), async () => {
    assert.equal((await verifyBinanceReadOnlyConnection()).restrictedLocation, true);
  });
  await withBinance(() => Response.json({ code: 0, msg: 'Internal error.' }, { status: 500 }), async () => {
    const result = await verifyBinanceReadOnlyConnection();
    assert.equal(result.restrictedLocation, false);
    assert.equal(result.authentication, 'failed');
  });
  await withBinance(() => Response.json({ code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' }, { status: 401 }), async () => {
    const result = await verifyBinanceReadOnlyConnection();
    assert.equal(result.restrictedLocation, false);
    assert.equal(result.authentication, 'failed');
    assert.equal(result.authenticationErrorCode, -2015);
  });
});

test('the timer asks a refusing Binance once a day, and logs an unchanged answer once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T00:00:00Z') });
  let answer = () => Response.json({ code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' }, { status: 401 });
  await withBinance(() => answer(), async (seen) => {
    // Any other failure can clear up by itself, so every cycle still tries.
    for (let cycle = 0; cycle < 3; cycle += 1) await runAutonomousAuthenticationVerification('global-fabric');
    assert.equal(seen.requests, 3);
    assert.equal(seen.warnings.length, 1);
    assert.match(seen.warnings[0], /authentication failed.*errorCode -2015, error "Invalid API-key, IP, or permissions for action\."/);

    answer = () => Response.json(LOCATION_REFUSAL, { status: 451 });
    for (let cycle = 0; cycle < 143; cycle += 1) {
      await runAutonomousAuthenticationVerification('global-fabric');
      t.mock.timers.tick(10 * 60 * 1000);
    }
    assert.equal(seen.requests, 4, 'one request in a day of ten-minute cycles');
    assert.equal(seen.warnings.length, 2);
    assert.match(seen.warnings[1], /does not serve the place this server runs in/);
    assert.doesNotMatch(seen.warnings.join(' '), /fixture-key|fixture-secret|signature=/);
    assert.equal(getAutonomousAuthenticationVerificationSnapshot().binance.restrictedLocation, true);
    const shown = getPublicAutonomousAuthenticationVerificationSnapshot().binance;
    assert.equal(shown.restrictedLocation, true);
    assert.equal(shown.error, null, 'the public status no longer calls this a failed verification');

    // A person who asks for a check gets one, and so does the timer on the next day.
    await runAutonomousAuthenticationVerification('authorized-request');
    assert.equal(seen.requests, 5);
    t.mock.timers.tick(24 * 60 * 60 * 1000);
    await runAutonomousAuthenticationVerification('global-fabric');
    assert.equal(seen.requests, 6);
    assert.equal(seen.warnings.length, 3, 'an unchanged answer is said again once a day');
  });
});
