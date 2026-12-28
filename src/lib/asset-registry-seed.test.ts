import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  listAssetAccounts, listAssetHoldings, listCanonicalAssets, seedCanonicalGLRRegistry, seedCanonicalNFTRegistry,
} from './asset-registry';
import { getPostgresPool } from './db/postgres';
import { test } from 'node:test';
import type { PoolClient } from 'pg';

test('asset-registry-seed regression suite', async () => {
type QueryCall = { sql: string; values?: any[] };

async function run() {
  const calls: QueryCall[] = [];
  const db = {
    async query(sql: string, values?: any[]) {
      calls.push({ sql, values });
      return { rows: [] };
    }
  };

  await seedCanonicalNFTRegistry(db);

  assert.equal(calls.length, 4, 'seed should write two collection identities and their two supplied deployment references');
  const assetCalls = calls.filter((call) => call.sql.includes('INSERT INTO canonical_asset_registry'));
  const deploymentCalls = calls.filter((call) => call.sql.includes('INSERT INTO canonical_asset_deployments'));
  assert.equal(assetCalls.length, 2, 'both NFT collection identities must be seeded');
  assert.equal(deploymentCalls.length, 2, 'each owner-supplied contract address gets an unverified deployment row');

  const erc721 = JSON.parse(String(assetCalls[0].values?.[2]));
  const erc1155 = JSON.parse(String(assetCalls[1].values?.[2]));
  assert.equal(assetCalls[0].values?.[0], 'glorifier-erc721');
  assert.equal(erc721.standard, 'ERC-721');
  assert.equal(erc721.verificationStatus, 'not_verified');
  assert.equal(assetCalls[1].values?.[0], 'glorifier-erc1155');
  assert.equal(erc1155.standard, 'ERC-1155');
  assert.equal(erc1155.verificationStatus, 'not_verified');
  assert.equal(erc1155.contractAddressSource, 'owner-supplied-in-conversation');

  for (const call of assetCalls) {
    assert.match(call.sql, /ON CONFLICT\(asset_id\) DO NOTHING/);
    assert.doesNotMatch(call.sql, /canonical_metadata=EXCLUDED\.canonical_metadata/);
  }
  assert.match(deploymentCalls[0].sql, /ON CONFLICT\(deployment_id\) DO NOTHING/);
  assert.doesNotMatch(deploymentCalls[0].sql, /evidence=EXCLUDED\.evidence/);
  assert.equal(deploymentCalls[0].values?.[0], 'glorifier-erc721-ethereum-mainnet');
  assert.equal(deploymentCalls[0].values?.[3], '0xd62eb4963423f6e224af0bcccabf75f566fb9ad7');
  assert.equal(deploymentCalls[1].values?.[0], 'glorifier-erc1155-ethereum-mainnet');
  assert.equal(deploymentCalls[1].values?.[1], 'glorifier-erc1155');
  assert.equal(deploymentCalls[1].values?.[3], '0x355C94e4b6B353421De956e87D643bB036d6a417');
  assert.match(String(deploymentCalls[1].values?.[4]), /owner-supplied-in-conversation/);

  // Guard the canonical documentation against overstating marketplace evidence.
  const registryDoc = readFileSync(new URL('../../docs/canonical-asset-registry.md', import.meta.url), 'utf8');
  const ownershipReport = readFileSync(new URL('../../nft/ownership-verification-2026-11-13.md', import.meta.url), 'utf8');
  const erc721ItemUrl = 'https://opensea.io/assets/ethereum/0xd62eb4963423f6e224af0bcccabf75f566fb9ad7/1';
  const registryItemUrl = registryDoc.split('[Token #1 item](')[1]?.split(')')[0];
  const ownershipReportItemUrl = ownershipReport.split('[OpenSea token #1 item](')[1]?.split(')')[0];
  assert.equal(registryItemUrl, erc721ItemUrl, 'canonical registry must link to the exact ERC-721 contract URL');
  assert.equal(ownershipReportItemUrl, erc721ItemUrl, 'ownership report must link to the same exact ERC-721 contract URL');
  assert.match(registryDoc, /glorifier-erc721[\s\S]*?Token #1 item/);
  assert.match(registryDoc, /glorifier-erc1155[\s\S]*?Token #1 item/);
  assert.match(registryDoc, /PARTIALLY VERIFIED — 2026-11-13 Etherscan reports verified `ERC721SeaDropCloneable` proxy source/);
  assert.match(registryDoc, /PARTIALLY VERIFIED — 2026-11-09 read-only Ethereum RPC confirms ERC-165\/ERC-1155/);
  assert.match(registryDoc, /not substitutes for direct chain evidence/);
  assert.match(registryDoc, /owner-reported status, not chain-verified fact/);
  assert.match(registryDoc, /do not classify it as a Solana NFT without separate NFT-standard evidence/);
  assert.match(registryDoc, /ownerOf/);
  assert.match(registryDoc, /totalSupply/);

  // Verify what the runtime actually writes, including the conflict-update path.
  // A fake query client ensures this regression cannot change a live database.
  const glrQueries: QueryCall[] = [];
  await seedCanonicalGLRRegistry({
    async query(sql: string, values?: any[]) {
      glrQueries.push({ sql, values });
      return { rows: [] };
    }
  });
  const glrDeploymentCalls = glrQueries.filter(({ sql }) => sql.includes('INSERT INTO canonical_asset_deployments'));
  assert.equal(glrDeploymentCalls.length, 3, 'all three supported GLR chains must be seeded');
  const verificationStatuses = new Map(glrDeploymentCalls.map(({ values }) => [values?.[0], values?.[11]]));
  assert.deepEqual(verificationStatuses, new Map([
    ['glr-ethereum-mainnet', 'partially_verified'],
    ['glr-bnb-mainnet', 'fully_verified'],
    ['glr-solana-mainnet-beta', 'partially_verified'],
  ]), 'deployment verification status must follow the chain-specific evidence');
  for (const { sql } of glrDeploymentCalls) {
    assert.match(sql, /ON CONFLICT\(deployment_id\) DO UPDATE SET[\s\S]*?\bstatus\s*=\s*EXCLUDED\.status\b/i,
      'runtime initialization must not retain stale verification status after conflict');
  }

  console.log('Canonical NFT registry seed and evidence-guard tests passed.');
}
await run();

});

test('the asset tables are set up once, and again only after a failure', async (t) => {
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
  t.after(() => {
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });
  const transactions: Array<{ statements: string[]; discarded?: boolean }> = [];
  let failure: 'schema' | 'seed' | null = 'schema';
  const pool = getPostgresPool();
  t.mock.method(pool, 'query', async (sql: string) => {
    assert.doesNotMatch(sql, /ALTER TABLE|INSERT INTO canonical_asset/);
    return { rows: [] };
  });
  t.mock.method(pool, 'connect', async () => {
    const tx: (typeof transactions)[number] = { statements: [] };
    transactions.push(tx);
    return {
      async query(sql: string) {
        tx.statements.push(sql);
        if (sql.includes('ALTER TABLE') && failure === 'schema') throw new Error('schema connection lost');
        if (sql.includes('INSERT INTO canonical_asset_deployments') && failure === 'seed') {
          throw new Error('seed identity conflict');
        }
        return { rows: [] };
      },
      release(discard: boolean) { tx.discarded = discard; },
    } as unknown as PoolClient;
  });

  await assert.rejects(listAssetAccounts(), /schema connection lost/);
  failure = 'seed';
  await assert.rejects(listAssetAccounts(), /seed identity conflict/);
  failure = null;
  // ALTER TABLE takes an exclusive lock. Before every read, it made two reads deadlock each other.
  await Promise.all([listAssetAccounts(), listAssetHoldings(), listCanonicalAssets()]);
  await listAssetAccounts();
  assert.equal(transactions.length, 3, 'only the two failed attempts are retried');
  for (const tx of transactions) {
    assert.equal(tx.statements[0], 'BEGIN');
    assert.match(tx.statements[1], /SET LOCAL lock_timeout = '5s';[\s\S]*pg_advisory_xact_lock/);
    assert.match(tx.statements[1], /ALTER TABLE/);
  }
  assert.deepEqual(transactions.map(tx => tx.discarded), [true, true, false]);
  assert.deepEqual(transactions.map(tx => tx.statements.at(-1)), ['ROLLBACK', 'ROLLBACK', 'COMMIT']);
  assert.equal(transactions[2].statements.filter(sql => sql.includes('INSERT INTO canonical_asset')).length, 8);
  assert.equal(transactions[2].statements.filter(sql => sql === 'COMMIT').length, 1);
});
