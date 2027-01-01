import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { PoolClient } from 'pg';
import { verifyAssetCryptographicProof, type CryptographicAssetProof } from './cryptographic-asset-verification';
import { getPostgresPool } from './db/postgres';
import './asset-verification.test.ts';

// The pool is stubbed before any query; no network, database or real credential is used.
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';

const challengeId = 'asset-challenge-fixture';
const nonce = 'fixture-nonce';

function stubDatabase(t: TestContext) {
  const evidence: unknown[][] = [];
  let usedAt: Date | null = null;
  const pool = getPostgresPool();
  t.mock.method(pool, 'query', async (sql: string, values: unknown[] = []) => {
    if (sql.includes('SELECT id,nonce,asset_account_id')) {
      return { rows: [{ id: challengeId, nonce, asset_account_id: null, expires_at: new Date(Date.now() + 60_000), used_at: usedAt }] };
    }
    if (sql.includes('UPDATE asset_crypto_challenges')) {
      if (usedAt) return { rows: [], rowCount: 0 };
      usedAt = new Date();
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO asset_evidence')) {
      evidence.push(values);
      return { rows: [{ id: 'evidence-fixture' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  // Asset registry startup now holds a dedicated transaction client. Keep
  // that checkout in the same offline fixture as the pooled queries.
  t.mock.method(pool, 'connect', async () => ({
    query: pool.query.bind(pool),
    release() {},
  } as unknown as PoolClient));
  return evidence;
}

function proofSignedBy(keys: { publicKey: KeyObject; privateKey: KeyObject }): CryptographicAssetProof {
  const observedAt = '2026-12-23T00:00:00.000Z';
  // Canonical form: keys in sorted order.
  const message = JSON.stringify({
    algorithm: 'Ed25519', assetAccountId: null, assetRef: 'fixture-asset', challengeId, claimType: 'control',
    metadata: {}, nonce, observedAt, provider: null, sourceRef: null,
  });
  return {
    challengeId, assetRef: 'fixture-asset', claimType: 'control', observedAt,
    publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    signatureBase64: sign(null, Buffer.from(message), keys.privateKey).toString('base64'),
  };
}

test('asset proofs accept an Ed25519 key', async (t) => {
  const evidence = stubDatabase(t);
  const result = await verifyAssetCryptographicProof(proofSignedBy(generateKeyPairSync('ed25519')));
  assert.equal(result.ok, true);
  assert.equal(evidence.length, 1);
});

// Undersized keys are disposable fixtures: they exist only to prove that they are refused.
for (const { modulusLength } of [{ modulusLength: 512 }, { modulusLength: 2048 }]) {
  test(`asset proofs reject a valid RSA-${modulusLength} signature presented as Ed25519`, async (t) => {
    const evidence = stubDatabase(t);
    const result = await verifyAssetCryptographicProof(proofSignedBy(generateKeyPairSync('rsa', { modulusLength })));
    assert.equal(result.ok, false);
    assert.equal(evidence.length, 0, 'no Ed25519 evidence is recorded');
  });
}

for (const { namedCurve } of [{ namedCurve: 'prime192v1' }, { namedCurve: 'prime256v1' }]) {
  test(`asset proofs reject a valid ${namedCurve} signature presented as Ed25519`, async (t) => {
    const evidence = stubDatabase(t);
    const result = await verifyAssetCryptographicProof(proofSignedBy(generateKeyPairSync('ec', { namedCurve })));
    assert.equal(result.ok, false);
    assert.equal(evidence.length, 0, 'no Ed25519 evidence is recorded');
  });
}

test('one challenge yields at most one accepted proof under concurrency', async (t) => {
  const evidence = stubDatabase(t);
  const proof = proofSignedBy(generateKeyPairSync('ed25519'));
  const results = await Promise.all([verifyAssetCryptographicProof(proof), verifyAssetCryptographicProof(proof)]);
  assert.deepEqual(results.map((result) => result.ok).sort(), [false, true]);
  assert.equal(evidence.length, 1);
});
