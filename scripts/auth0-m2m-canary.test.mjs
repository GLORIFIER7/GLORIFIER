import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { acceptsCanaryToken, canaryDiagnostic, hasCanaryEnvironmentProtection, runCanary, verifyCanaryEnvironment } from './auth0-m2m-canary.mjs';

const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const now = Math.floor(Date.now() / 1000);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const aud = 'https://glorifier.pages.dev/audiences/github-m2m-canary';
const client = 'offline-canary-client';
const base = { sub: `${client}@clients`, azp: client, aud, iss: 'https://glorifier-github-dev.us.auth0.com/',
  iat: now, exp: now + 300, gty: 'client-credentials', scope: 'read:canary' };
function token(overrides = {}, signature = true) {
  const data = encode({ alg: 'RS256', kid: 'canary' }) + '.' + encode({ ...base, ...overrides });
  return data + '.' + (signature ? sign('RSA-SHA256', Buffer.from(data), key.privateKey).toString('base64url') : 'broken');
}
const options = { clientId: client, now: () => now, fetcher: async () => Response.json({
  keys: [{ ...key.publicKey.export({ format: 'jwk' }), alg: 'RS256', kid: 'canary' }],
}) };
test('a valid token expiring while JWKS loads is rejected', async () => {
  let time = now;
  let fetched = false;
  assert.equal(await acceptsCanaryToken(token({ exp: now + 1 }), {
    ...options,
    now: () => time,
    fetcher: async () => {
      fetched = true;
      time = now + 1;
      return options.fetcher();
    },
  }), false);
  assert.equal(fetched, true);
});

for (const [label, changes] of Object.entries({
  'signed read-only machine token': {},
  'user token': { sub: 'github|123', gty: 'authorization_code' },
  'wrong authorized party with valid subject': { azp: 'another' },
  'wrong subject with valid authorized party': { sub: 'another@clients' },
  'wrong grant': { gty: 'authorization_code' },
  'excess scope': { scope: 'read:canary write:canary' },
  'wrong audience': { aud: 'https://wrong.invalid' },
  'extra audience': { aud: [aud, 'https://wrong.invalid'] },
  'expired token': { exp: now - 1 },
  'excess lifetime': { exp: now + 301 },
  'wrong issuer': { iss: 'https://wrong.invalid/' },
})) {
  test(label, async () => assert.equal(await acceptsCanaryToken(token(changes), options),
    label === 'signed read-only machine token'));
}
test('invalid signature is rejected', async () => {
  assert.equal(await acceptsCanaryToken(token({}, false), options), false);
});

test('malformed token and missing client ID fail closed', async () => {
  for (const input of [null, 'not-a-jwt', 'x.y.z']) {
    assert.equal(await acceptsCanaryToken(input, options), false);
  }
  assert.equal(await acceptsCanaryToken(token(), { ...options, clientId: undefined }), false);
});

test('fixed diagnostics distinguish known failure stages and never echo raw content', async () => {
  const expected = [
    [{ secret: 'fixture', fetcher: assert.fail }, 'client ID or environment credential is missing or invalid'],
    [{ clientId: client, secret: 'fixture', fetcher: async () => { throw new Error('secret fixture'); } },
      'Auth0 token endpoint was unreachable'],
    [{ clientId: client, secret: 'fixture', fetcher: async () => new Response('secret fixture', { status: 401 }) },
      'Auth0 rejected the token request'],
    [{ clientId: client, secret: 'fixture', fetcher: async () => new Response('secret fixture') },
      'issued token did not match the canary contract'],
  ];
  for (const [opts, diagnostic] of expected) {
    await assert.rejects(runCanary(opts), error => canaryDiagnostic(error) === diagnostic);
  }
  assert.equal(canaryDiagnostic(new Error('secret fixture')), 'unexpected verification failure');
});

const env = {
  name: 'auth0-m2m-readonly', can_admins_bypass: false,
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  protection_rules: [{ type: 'required_reviewers', prevent_self_review: true,
    reviewers: [{ type: 'User', reviewer: { id: 42 } }] }],
};
const policy = { total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] };
test('preflight accepts the main-only, independently reviewed environment', async () => {
  const calls = [];
  await verifyCanaryEnvironment(async (url, init) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(Object.keys(init.headers).some(name => name.toLowerCase() === 'authorization'), false);
    return Response.json(url.includes('deployment-branch-policies') ? policy : env);
  });
  assert.equal(calls.length, 2);
  await assert.rejects(verifyCanaryEnvironment(async () => new Response('', { status: 404 })),
    error => canaryDiagnostic(error) === 'protected environment policy could not be verified');
});

for (const [label, environment, branches] of [
  ['missing environment', null, policy],
  ['administrator bypass', { ...env, can_admins_bypass: true }, policy],
  ['missing reviewer', { ...env, protection_rules: [] }, policy],
  ['self-review enabled', { ...env, protection_rules: [{ ...env.protection_rules[0], prevent_self_review: false }] }, policy],
  ['owner-only review', { ...env, protection_rules: [{ ...env.protection_rules[0], reviewers: [{ type: 'User', reviewer: { id: 32674233 } }] }] }, policy],
  ['all protected branches', { ...env, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }, policy],
  ['extra branch or missing page', env, { ...policy, total_count: 2 }],
  ['main is a tag', env, { total_count: 1, branch_policies: [{ name: 'main', type: 'tag' }] }],
]) {
  test('preflight rejects ' + label, () => assert.equal(hasCanaryEnvironmentProtection(environment, branches), false));
}
