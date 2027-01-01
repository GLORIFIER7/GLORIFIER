import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolClient } from 'pg';
import { verifyAllAssets } from './asset-verification';
import { getPostgresPool } from './db/postgres';

// The pool is stubbed before any query; no network, database or real credential is used.
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';

test('a holding is judged against the freshness limit that was asked for', async (t) => {
  const observed = { observed_at: new Date(Date.now() - 30 * 3_600_000).toISOString(), source: 'fixture', source_ref: 'ref', payload_hash: 'hash', evidence_type: 'account_snapshot' };
  const tables: Record<string, unknown[]> = {
    asset_account_registry: [{ id: 'account', status: 'authorized', connection_id: 'connection' }],
    asset_holdings: [{ id: 'holding', asset_account_id: 'account', evidence_ref: 'evidence' }],
    asset_evidence: [{ id: 'evidence', asset_account_id: 'account', holding_id: 'holding', ...observed }],
  };
  const pool = getPostgresPool();
  t.mock.method(pool, 'query', (sql: string) => {
    const table = /^\s*SELECT[^;]*?FROM (\w+)/.exec(sql)?.[1] ?? '';
    return Promise.resolve({ rows: tables[table] ?? [] });
  });
  const client = { query: pool.query.bind(pool), release: () => undefined } as unknown as PoolClient;
  t.mock.method(pool, 'connect', () => Promise.resolve(client));

  const holding = async (freshnessHours?: number) => (await verifyAllAssets({ freshnessHours })).holdings[0].verification;
  assert.equal((await holding()).checks.freshEvidence, false, 'observed 30 hours ago, and the limit is 24');
  assert.equal((await holding(48)).checks.freshEvidence, true);
  assert.equal((await holding(48)).status, 'verified');
});
