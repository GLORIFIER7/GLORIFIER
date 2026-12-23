import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { verifyAuth0AccessToken } from './auth0-token';
import test from 'node:test';

test("Auth0 access-token validation regression cases", async () => {
  const issuer = 'https://glorifier-test.example/';
  const audience = 'https://api.glorifier.test';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' };
  
  function makeToken(claimOverrides: Record<string, unknown> = {}, signingKey = privateKey, kid = 'test-key', tokenIssuer = issuer) {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encode({ alg: 'RS256', typ: 'JWT', kid });
    const payload = encode({
      iss: tokenIssuer,
      sub: 'auth0|user-123',
      aud: audience,
      iat: 1_900_000_000,
      exp: 1_900_000_300,
      ...claimOverrides,
    });
    const signed = `${header}.${payload}`;
    return `${signed}.${sign('RSA-SHA256', Buffer.from(signed), signingKey).toString('base64url')}`;
  }
  
  const env = { AUTH0_ISSUER_BASE_URL: issuer, AUTH0_AUDIENCE: audience } as NodeJS.ProcessEnv;
  const nowSeconds = 1_900_000_100;
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({ keys: [jwk] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  
  const principal = await verifyAuth0AccessToken(makeToken({ email: 'user@example.test', email_verified: true }), { env, fetcher, nowSeconds });
  assert.equal(principal?.uid, 'auth0|user-123', 'valid Auth0 subject becomes the normalized uid');
  assert.equal(principal?.email, 'user@example.test');
  assert.equal(principal?.email_verified, true);
  
  let unknownKidFetches = 0;
  const unknownKidFetcher: typeof fetch = async () => {
    unknownKidFetches += 1;
    return new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const unknownKidIssuer = 'https://glorifier-unknown-kid.example/';
  const unknownKidEnv = { AUTH0_ISSUER_BASE_URL: unknownKidIssuer, AUTH0_AUDIENCE: audience } as NodeJS.ProcessEnv;
  const unknownKidToken = makeToken({}, privateKey, 'unpublished-attacker-kid', unknownKidIssuer);
  assert.equal(await verifyAuth0AccessToken(unknownKidToken, { env: unknownKidEnv, fetcher: unknownKidFetcher, nowSeconds }), null, 'unknown signing key is rejected');
  assert.equal(await verifyAuth0AccessToken(unknownKidToken, { env: unknownKidEnv, fetcher: unknownKidFetcher, nowSeconds }), null, 'repeated unknown signing key remains rejected');
  assert.equal(unknownKidFetches, 1, 'repeated unknown kid cannot force repeated JWKS network fetches within the refresh cooldown');
  const concurrentIssuer = 'https://glorifier-concurrent-jwks.example/';
  const concurrentEnv = { AUTH0_ISSUER_BASE_URL: concurrentIssuer, AUTH0_AUDIENCE: audience } as NodeJS.ProcessEnv;
  let concurrentFetches = 0;
  const concurrentFetcher: typeof fetch = async () => {
    concurrentFetches += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const concurrentResults = await Promise.all([
    verifyAuth0AccessToken(makeToken({}, privateKey, 'test-key', concurrentIssuer), { env: concurrentEnv, fetcher: concurrentFetcher, nowSeconds }),
    verifyAuth0AccessToken(makeToken({}, privateKey, 'test-key', concurrentIssuer), { env: concurrentEnv, fetcher: concurrentFetcher, nowSeconds }),
  ]);
  assert.ok(concurrentResults.every((result) => result !== null), 'parallel valid requests must wait for the shared JWKS refresh');
  assert.equal(concurrentFetches, 1, 'parallel cold-cache requests must share one JWKS fetch');
  
  
  assert.equal(await verifyAuth0AccessToken(makeToken({ aud: 'wrong-api' }), { env, fetcher, nowSeconds }), null, 'wrong audience is rejected');
  assert.equal(await verifyAuth0AccessToken(makeToken({ iss: 'https://attacker.example/' }), { env, fetcher, nowSeconds }), null, 'wrong issuer is rejected');
  assert.equal(await verifyAuth0AccessToken(makeToken({ exp: nowSeconds }), { env, fetcher, nowSeconds }), null, 'expired token is rejected');
  assert.equal(await verifyAuth0AccessToken(makeToken({ nbf: nowSeconds + 1 }), { env, fetcher, nowSeconds }), null, 'not-yet-valid token is rejected');
  assert.equal(await verifyAuth0AccessToken(makeToken({ nbf: 'invalid' }), { env, fetcher, nowSeconds }), null, 'a present nonnumeric not-before claim is rejected');
  const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  assert.equal(await verifyAuth0AccessToken(makeToken({}, otherKey), { env, fetcher, nowSeconds }), null, 'invalid RSA signatures are rejected');
  assert.equal(await verifyAuth0AccessToken('not-a-jwt', { env, fetcher, nowSeconds }), null, 'malformed tokens are rejected');
  assert.equal(await verifyAuth0AccessToken(makeToken(), { env: { AUTH0_ISSUER_BASE_URL: issuer } as NodeJS.ProcessEnv, fetcher, nowSeconds }), null, 'missing audience configuration fails closed');
  console.log('Auth0 access-token validation tests passed');
});

test('Auth0 access tokens signed by an RSA key under 2048 bits are rejected', async () => {
  const audience = 'https://api.glorifier.test';
  const nowSeconds = 1_900_000_100;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const [modulusLength, accepted] of [[1024, false], [2047, false], [2048, true], [3072, true]] as const) {
    const issuer = `https://glorifier-rsa-${modulusLength}.example/`;
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'sized-key', use: 'sig', alg: 'RS256' };
    const signed = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'sized-key' })}.${encode({
      iss: issuer, sub: 'auth0|user-123', aud: audience, iat: nowSeconds - 10, exp: nowSeconds + 300,
    })}`;
    const token = `${signed}.${sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url')}`;
    const principal = await verifyAuth0AccessToken(token, {
      env: { AUTH0_ISSUER_BASE_URL: issuer, AUTH0_AUDIENCE: audience } as NodeJS.ProcessEnv,
      fetcher: async () => Response.json({ keys: [jwk] }),
      nowSeconds,
    });
    assert.equal(principal?.uid ?? null, accepted ? 'auth0|user-123' : null, `RSA-${modulusLength}`);
  }
});
