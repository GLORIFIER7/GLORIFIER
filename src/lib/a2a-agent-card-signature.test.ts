import test from 'node:test';
import assert from 'node:assert/strict';
import { buildA2AAgentCard } from './a2a-v1.ts';
import {
  A2A_AGENT_CARD_JWKS_PATH,
  agentCardSigningPayload,
  canonicalJson,
  importAgentCardSigningKey,
  serveAgentCardDiscovery,
  signAgentCard,
  verifyAgentCardSignature,
  type TrustedAgentCardKey,
} from './a2a-agent-card-signature.ts';

const origin = 'https://glorifier.example';

// Ephemeral test-only key; production keys are owner-provisioned secrets.
async function testKey(kid = 'card-key-1') {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const secret = JSON.stringify({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, kid });
  const key = await importAgentCardSigningKey(secret);
  assert.ok(key);
  const trusted: TrustedAgentCardKey = { kid, jwk: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! } };
  return { secret, key, trusted, jwk };
}
const card = () => buildA2AAgentCard(origin, '1.0.0', true) as unknown as Record<string, unknown>;
const decodeHeader = (value: string) => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));

test('canonical JSON follows RFC 8785 ordering and the A2A example output', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, 'x'], c: { z: 1.5, y: -0 } }), '{"a":[true,null,"x"],"b":1,"c":{"y":0,"z":1.5}}');
  assert.equal(canonicalJson({ 'é': 1, e: 2, '€': 3, '😀': 4 }), '{"e":2,"é":1,"€":3,"😀":4}');
  assert.equal(
    agentCardSigningPayload({ name: 'Example Agent', description: '', capabilities: { streaming: false, pushNotifications: false, extensions: [] }, skills: [] }),
    '{"capabilities":{"pushNotifications":false,"streaming":false},"description":"","name":"Example Agent","skills":[]}',
  );
  assert.throws(() => canonicalJson(Number.NaN));
});

test('Agent Card signs extension-defined JSON without dropping empty arrays', async () => {
  const { key, trusted } = await testKey();
  const params = { filters: [], options: [{ tags: [] }], nested: { values: [] } };
  const extension = { uri: 'https://example.test/extensions/filter', params };
  const signed = await signAgentCard({ ...card(), capabilities: { extensions: [extension] } }, key);
  assert.deepEqual(JSON.parse(agentCardSigningPayload(signed)).capabilities.extensions[0].params, params);
  assert.equal((await verifyAgentCardSignature(signed, [trusted])).valid, true);
});

test('the GLORIFIER card signs and verifies, with alg, typ, kid and jku in the protected header', async () => {
  const { key, trusted } = await testKey();
  const signed = await signAgentCard(card(), key, origin + A2A_AGENT_CARD_JWKS_PATH);
  assert.equal(signed.signatures.length, 1);
  assert.deepEqual(decodeHeader(signed.signatures[0].protected), { alg: 'ES256', typ: 'JOSE', kid: 'card-key-1', jku: origin + A2A_AGENT_CARD_JWKS_PATH });
  assert.deepEqual(await verifyAgentCardSignature(signed, [trusted]), { valid: true, kid: 'card-key-1' });
  // The empty bearer scope list is a default value and is not part of the signed payload.
  assert.doesNotMatch(agentCardSigningPayload(signed), /"list":\[\]/);
  assert.match(agentCardSigningPayload(signed), /"skills":\[/);
  // A verifier that reorders keys or drops the default list still verifies.
  const reordered = JSON.parse(canonicalJson(signed));
  assert.equal((await verifyAgentCardSignature(reordered, [trusted])).valid, true);
});

test('any change to the signed content breaks the signature; the signatures field is excluded', async () => {
  const { key, trusted } = await testKey();
  const signed = await signAgentCard(card(), key);
  assert.equal((await verifyAgentCardSignature({ ...signed, name: 'Impostor' }, [trusted])).valid, false);
  const skills = structuredClone(signed.skills as Record<string, unknown>[]);
  skills[0].description = 'changed';
  assert.equal((await verifyAgentCardSignature({ ...signed, skills }, [trusted])).valid, false);
  // Re-signing a signed card covers the same payload as the unsigned card.
  assert.equal(agentCardSigningPayload(signed), agentCardSigningPayload(card()));
  const extra = { ...signed, signatures: [...signed.signatures, { protected: 'e30', signature: 'AA' }] };
  assert.equal((await verifyAgentCardSignature(extra, [trusted])).valid, true);
});

test('expired, not-yet-valid, revoked, unknown and wrong-algorithm keys are never used', async () => {
  const { key, trusted } = await testKey();
  const signed = await signAgentCard(card(), key);
  const now = 1_800_000_000_000;
  for (const [variant, reason] of [
    [{ ...trusted, revoked: true }, /revoked/],
    [{ ...trusted, notAfter: now }, /validity/],
    [{ ...trusted, notBefore: now + 1 }, /validity/],
    [{ ...trusted, kid: 'other' }, /not trusted/],
  ] as const) {
    const result = await verifyAgentCardSignature(signed, [variant], now);
    assert.equal(result.valid, false);
    assert.match((result as { reason: string }).reason, reason);
  }
  assert.equal((await verifyAgentCardSignature(signed, [{ ...trusted, notBefore: now - 1, notAfter: now + 1 }], now)).valid, true);
  const header = Buffer.from(JSON.stringify({ alg: 'none', kid: 'card-key-1' })).toString('base64url');
  const forged = { ...signed, signatures: [{ protected: header, signature: signed.signatures[0].signature }] };
  assert.match((await verifyAgentCardSignature(forged, [trusted]) as { reason: string }).reason, /algorithm/);
  const noKid = { ...signed, signatures: [{ protected: Buffer.from('{"alg":"ES256"}').toString('base64url'), signature: signed.signatures[0].signature }] };
  assert.match((await verifyAgentCardSignature(noKid, [trusted]) as { reason: string }).reason, /alg and kid/);
  assert.equal((await verifyAgentCardSignature(card(), [trusted])).valid, false);
});

test('malformed or mismatched signing keys are refused', async () => {
  const { jwk } = await testKey();
  const other = await testKey('other');
  assert.equal(await importAgentCardSigningKey(undefined), null);
  assert.equal(await importAgentCardSigningKey(''), null);
  for (const secret of [
    'not json',
    JSON.stringify({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }),
    JSON.stringify({ kty: 'EC', crv: 'P-384', x: jwk.x, y: jwk.y, d: jwk.d, kid: 'k' }),
    JSON.stringify({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid: 'k' }),
    JSON.stringify({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, kid: 'bad kid!' }),
    JSON.stringify({ kty: 'EC', crv: 'P-256', x: other.jwk.x, y: other.jwk.y, d: jwk.d, kid: 'k' }),
  ]) {
    await assert.rejects(importAgentCardSigningKey(secret));
  }
});

test('discovery serves the unsigned card without a key, and a signed card plus JWKS with one', async () => {
  const get = (path: string, method = 'GET') => new Request(origin + path, { method });
  const unsigned = await serveAgentCardDiscovery(get('/.well-known/agent-card.json'), card(), origin, undefined);
  assert.equal(unsigned.status, 200);
  assert.equal('signatures' in (await unsigned.json()), false);
  assert.equal((await serveAgentCardDiscovery(get(A2A_AGENT_CARD_JWKS_PATH), card(), origin, undefined)).status, 404);

  const { secret } = await testKey();
  const signedResponse = await serveAgentCardDiscovery(get('/.well-known/agent-card.json'), card(), origin, secret);
  const signed = await signedResponse.json();
  // A2A 1.0 section 8.6.1: max-age and an ETag. Zero age means that a rotated or
  // revoked key is never served from a cache without asking first.
  assert.equal(signedResponse.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
  const etag = signedResponse.headers.get('etag') ?? '';
  assert.match(etag, /^W\/"[0-9a-f]{64}"$/);
  const conditional = (value: string, key = secret, subject = card()) => serveAgentCardDiscovery(
    new Request(origin + '/.well-known/agent-card.json', { headers: { 'If-None-Match': value } }), subject, origin, key);
  const unchanged = await conditional(`"other", ${etag}`);
  assert.equal(unchanged.status, 304, 'ES256 signatures differ each time, so the tag covers the card and its key');
  assert.equal(await unchanged.text(), '');
  assert.equal(unchanged.headers.get('etag'), etag);
  assert.equal((await conditional('*')).status, 304);
  assert.equal((await conditional(etag, '')).status, 200, 'an unsigned card is another representation');
  assert.equal((await conditional(etag, (await testKey('card-key-2')).secret)).status, 200, 'key rotation changes the tag');
  assert.equal((await conditional(etag, secret, { ...card(), version: '9.9.9' })).status, 200, 'a changed card changes the tag');
  const jwks = await (await serveAgentCardDiscovery(get(A2A_AGENT_CARD_JWKS_PATH), card(), origin, secret)).json();
  assert.equal(jwks.keys.length, 1);
  assert.equal('d' in jwks.keys[0], false, 'the JWKS never exposes the private key');
  const published = jwks.keys[0];
  const verified = await verifyAgentCardSignature(signed, [{ kid: published.kid, jwk: published }]);
  assert.deepEqual(verified, { valid: true, kid: 'card-key-1' });

  assert.equal((await serveAgentCardDiscovery(get('/.well-known/agent-card.json'), card(), origin, '{"kty":"EC"}')).status, 503);
  assert.equal((await serveAgentCardDiscovery(get('/.well-known/agent-card.json', 'POST'), card(), origin, secret)).status, 405);
  const head = await serveAgentCardDiscovery(get('/.well-known/agent-card.json', 'HEAD'), card(), origin, secret);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'application/json');
  assert.equal(await head.text(), '');
});

test('free-form extension params are signed verbatim, including empty arrays', async () => {
  const { key, trusted } = await testKey();
  const base = card();
  const withExtension = {
    ...base,
    capabilities: { ...(base.capabilities as Record<string, unknown>), extensions: [{ uri: 'urn:example:ext', params: { allow: [], nested: { deny: [] } } }] },
  };
  const signed = await signAgentCard(withExtension, key);
  assert.match(agentCardSigningPayload(signed), /"allow":\[\]/);
  assert.equal((await verifyAgentCardSignature(signed, [trusted])).valid, true);
  const capabilities = structuredClone(signed.capabilities) as { extensions: Array<{ params: Record<string, unknown> }> };
  delete capabilities.extensions[0].params.allow;
  assert.equal((await verifyAgentCardSignature({ ...signed, capabilities }, [trusted])).valid, false);
  // Optional repeated protocol fields stay defaults: an empty extensions list is not signed.
  const empty = { ...base, capabilities: { ...(base.capabilities as Record<string, unknown>), extensions: [] } };
  assert.equal(agentCardSigningPayload(empty), agentCardSigningPayload(base));
});
