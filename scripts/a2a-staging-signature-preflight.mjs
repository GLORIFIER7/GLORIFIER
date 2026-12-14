import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { A2A_AGENT_CARD_JWKS_PATH, verifyAgentCardSignature } from '../src/lib/a2a-agent-card-signature.ts';

const ORIGIN = 'https://glorifier-a2a-staging.glorifier.workers.dev';
const JWKS_URL = ORIGIN + A2A_AGENT_CARD_JWKS_PATH;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const PUBLIC_FIELDS = ['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y'];

export async function verifyStagingDiscovery({ origin, card, jwks, expectedKeySha256 } = {}) {
  if (origin !== ORIGIN || !FINGERPRINT.test(expectedKeySha256 ?? '')) throw Error('STAGING_PIN_REQUIRED');
  if (!Array.isArray(jwks?.keys) || jwks.keys.length !== 1) throw Error('STAGING_PUBLIC_JWKS_REQUIRED');
  const key = jwks.keys[0];
  if (!key || Object.keys(key).sort((a, b) => a.localeCompare(b)).join(',') !== PUBLIC_FIELDS.join(',')
      || key.kty !== 'EC' || key.crv !== 'P-256' || key.alg !== 'ES256' || key.use !== 'sig'
      || typeof key.kid !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(key.kid)
      || ![key.x, key.y].every(x => typeof x === 'string' && x.length === 43 && BASE64URL.test(x))) {
    throw Error('STAGING_PUBLIC_JWKS_REQUIRED');
  }
  const canonical = JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y });
  if (createHash('sha256').update(canonical).digest('hex') !== expectedKeySha256) throw Error('STAGING_KEY_PIN_MISMATCH');
  if (!Array.isArray(card?.signatures) || card.signatures.length !== 1) throw Error('STAGING_SIGNATURE_REQUIRED');
  const { protected: protectedHeader } = card.signatures[0] ?? {};
  if (typeof protectedHeader !== 'string' || protectedHeader.length > 2048 || !BASE64URL.test(protectedHeader)) {
    throw Error('STAGING_SIGNATURE_HEADER_MISMATCH');
  }
  let header;
  try { header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(protectedHeader, 'base64url'))); }
  catch { throw Error('STAGING_SIGNATURE_HEADER_MISMATCH'); }
  if (header?.jku !== JWKS_URL || header.kid !== key.kid || header.alg !== 'ES256') {
    throw Error('STAGING_SIGNATURE_HEADER_MISMATCH');
  }
  if (!(await verifyAgentCardSignature(card, [{ kid: key.kid, jwk: key }])).valid) throw Error('STAGING_SIGNATURE_INVALID');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 600 * 1024) throw Error('STAGING_RESPONSE_TOO_LARGE');
      chunks.push(chunk);
    }
    await verifyStagingDiscovery(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    console.log('STAGING_AGENT_CARD_SIGNATURE_VERIFIED');
  } catch (error) {
    console.error(/^STAGING_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'STAGING_DISCOVERY_VERIFICATION_FAILED');
    process.exitCode = 1;
  }
}
