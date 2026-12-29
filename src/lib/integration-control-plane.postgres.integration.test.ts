// Runs in the brand monitor's PostgreSQL suite, which imports it and points DATABASE_URL at a schema of its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listRegisteredAgents } from './agent-registry';
import { registerConnection } from './connection-registry';
import { getPostgresPool } from './db/postgres';
import { reconcileIntegrationControlPlane } from './integration-control-plane';

test('a later check of the same connections refreshes the stored snapshot instead of adding one', async () => {
  const probe = (status: 'authorized' | 'discovered', lastVerifiedAt: string | null, id = 'provider-example') => registerConnection({
    id, provider: 'example', displayName: 'Example', authType: 'api_key', status, scopes: ['chat'],
    risk: 'high', lastVerifiedAt, requiresHumanApproval: true, metadata: {},
  });
  const stored = async () => (await getPostgresPool().query(`
    SELECT id, synchronized_at AS since, last_checked_at AS checked, snapshot FROM integration_control_snapshots ORDER BY synchronized_at`)).rows;
  const verifiedAt = (snapshot: Awaited<ReturnType<typeof reconcileIntegrationControlPlane>>['snapshot']) =>
    snapshot.connections.find(connection => connection.id === 'provider-example')?.lastVerifiedAt;

  await listRegisteredAgents(); // adds the built-in agents to a new database
  await probe('authorized', '2026-12-01T00:00:00.000Z');
  await probe('authorized', null, 'agent-example'); // the same provider and name, like Google Gemini's two connections
  await reconcileIntegrationControlPlane();
  const [first] = await stored();

  await probe('authorized', '2026-12-01T00:10:00.000Z');
  const { snapshot } = await reconcileIntegrationControlPlane();
  const rows = await stored();
  assert.equal(rows.length, 1, 'the provider checks run every ten minutes, and each would add a row');
  assert.equal(rows[0].id, first.id);
  assert.deepEqual(rows[0].since, first.since);
  assert.ok(rows[0].checked > first.checked);
  assert.equal(verifiedAt(rows[0].snapshot), '2026-12-01T00:10:00.000Z', 'the stored copy names the newest check');
  assert.deepEqual(snapshot, rows[0].snapshot);

  await probe('authorized', null);
  await reconcileIntegrationControlPlane();
  assert.equal((await stored()).length, 2, 'losing its verification is a change');
  await probe('discovered', null);
  await reconcileIntegrationControlPlane();
  assert.equal((await stored()).length, 3, 'so is another status');
});
