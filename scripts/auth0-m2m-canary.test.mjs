import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { acceptsCanaryToken } from './auth0-m2m-canary.mjs';

const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const now = Math.floor(Date.now() / 1000);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const aud = 'https://glorifier.pages.dev/audiences/github-m2m-canary';
const client = '1xBViVpLwlssX70FeIIqOIgIBCftvKgU';
const base = { sub: `${client}@clients`, azp: client, aud, iss: 'https://glorifier-github-dev.us.auth0.com/',
  iat: now, exp: now + 300, gty: 'client-credentials', scope: 'read:canary' };
function token(overrides = {}, signature = true) {
  const data = encode({ alg: 'RS256', kid: 'canary' }) + '.' + encode({ ...base, ...overrides });
  return data + '.' + (signature ? sign('RSA-SHA256', Buffer.from(data), key.privateKey).toString('base64url') : 'broken');
}
const options = { nowSeconds: now, fetcher: async () => Response.json({
  keys: [{ ...key.publicKey.export({ format: 'jwk' }), alg: 'RS256', kid: 'canary' }],
}) };
for (const [label, changes] of Object.entries({
  'signed read-only machine token': {},
  'user token': { sub: 'github|123', gty: 'authorization_code' },
  'wrong client': { azp: 'another' },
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
