import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { importAgentCardSigningKey, signAgentCard } from '../src/lib/a2a-agent-card-signature.ts';
import { verifyStagingDiscovery } from './a2a-staging-signature-preflight.mjs';

const origin = 'https://glorifier-a2a-staging.glorifier.workers.dev';
const jku = origin + '/.well-known/agent-card-jwks.json';
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const key = await importAgentCardSigningKey(JSON.stringify({
  ...await crypto.subtle.exportKey('jwk', pair.privateKey), kid: 'test-fixture',
}));
const jwk = key.publicJwk;
const card = await signAgentCard({ name: 'synthetic card', version: '1' }, key, jku);
const expectedKeySha256 = createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('hex');
const base = { origin, card, jwks: { keys: [jwk] }, expectedKeySha256 };
test('accepts the exact staged origin, pinned public key and signed card', () => verifyStagingDiscovery(base));
test('rejects production or missing pin', async () => {
  await assert.rejects(verifyStagingDiscovery({ ...base, origin: 'https://glorifier.glorifier.workers.dev' }), /STAGING_PIN_REQUIRED/);
  await assert.rejects(verifyStagingDiscovery({ ...base, expectedKeySha256: '' }), /STAGING_PIN_REQUIRED/);
});
test('rejects a substituted fingerprint', () =>
  assert.rejects(verifyStagingDiscovery({ ...base, expectedKeySha256: '0'.repeat(64) }), /STAGING_KEY_PIN_MISMATCH/));
test('rejects duplicate keys or a non-public field', async () => {
  await assert.rejects(verifyStagingDiscovery({ ...base, jwks: { keys: [jwk, jwk] } }), /STAGING_PUBLIC_JWKS_REQUIRED/);
  await assert.rejects(verifyStagingDiscovery({ ...base, jwks: { keys: [{ ...jwk, d: 'fake' }] } }), /STAGING_PUBLIC_JWKS_REQUIRED/);
});
test('rejects an unsigned or changed card', async () => {
  await assert.rejects(verifyStagingDiscovery({ ...base, card: { name: card.name } }), /STAGING_SIGNATURE_REQUIRED/);
  await assert.rejects(verifyStagingDiscovery({ ...base, card: { ...card, name: 'tampered' } }), /STAGING_SIGNATURE_INVALID/);
});
test('rejects an off-origin header even with a valid signature', async () => {
  const offOrigin = await signAgentCard({ name: 'synthetic card', version: '1' }, key, 'https://example.com/jwks');
  await assert.rejects(verifyStagingDiscovery({ ...base, card: offOrigin }), /STAGING_SIGNATURE_HEADER_MISMATCH/);
});
