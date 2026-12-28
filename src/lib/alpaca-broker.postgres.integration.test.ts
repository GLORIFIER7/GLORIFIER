import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { getPostgresPool } from './db/postgres';
import { listAssetAccounts, listAssetHoldings } from './asset-registry';
import { buildGlorifierSummaryReport } from './economic-report';
import {
  buildAlpacaAuthorizationUrl, getAlpacaBrokerStatus, handleAlpacaCallback,
  initializeAlpacaBrokerOAuth, revokeAlpacaBrokerConnection, verifyAlpacaBrokerAccount,
} from './alpaca-broker-oauth';

/** Only a disposable, empty, explicitly supplied PostgreSQL database is permitted. */
test('real PostgreSQL fences duplicate OAuth callbacks and revocation during exchange across exact scopes', { timeout: 20_000 }, async t => {
  const original = process.env;
  const url = process.env.ALPACA_TEST_DATABASE_URL;
  if (!url || url === process.env.DATABASE_URL) {
    throw new Error('ALPACA_TEST_DATABASE_URL must point to a separate disposable database.');
  }
  const parsed = new URL(url);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) ||
      parsed.pathname !== '/glorifier_broker_test' || parsed.search || parsed.hash) {
    throw new Error('Broker tests require a loopback glorifier_broker_test database.');
  }
  process.env = {
    ...original, DATABASE_URL: url, NODE_ENV: 'test', DB_POOL_MAX: '5',
    ALPACA_OAUTH_CLIENT_ID: 'fixture', ALPACA_OAUTH_CLIENT_SECRET: 'fixture',
    GLORIFIER_BROKER_TOKEN_ENCRYPTION_KEY: '0'.repeat(64),
  };
  const pool = getPostgresPool();
  t.after(async () => {
    try { await pool.end(); }
    finally { process.env = original; }
  });
  // Refuse any existing broker/connection/asset data, even on loopback.
  const tables = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
  assert.deepEqual(tables.rows, [], 'Broker acceptance requires a fresh, empty test database.');
  const version = await pool.query('SHOW server_version');
  t.diagnostic('Disposable PostgreSQL ' + version.rows[0].server_version);

  let resumeExchange!: () => void;
  let exchangeEntered!: () => void;
  const exchangeGate = new Promise<void>(resolve => { resumeExchange = resolve; });
  const entered = new Promise<void>(resolve => { exchangeEntered = resolve; });
  let pauseExchange = false;
  let tokenCalls = 0;
  const hosts: string[] = [];
  const accountRef = 'fixture-account-' + randomUUID();
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const request = new URL(input);
    assert.ok(init?.signal, 'a silent broker is given up on');
    hosts.push(request.hostname);
    if (request.pathname === '/oauth/token') {
      assert.equal(request.hostname, 'api.alpaca.markets');
      tokenCalls++;
      if (pauseExchange) { exchangeEntered(); await exchangeGate; }
      return Response.json({ access_token: 'mock-token', scope:'account:read trading' });
    }
    assert.ok(['api.alpaca.markets', 'paper-api.alpaca.markets'].includes(request.hostname));
    assert.ok(['/v2/account', '/v2/positions', '/v2/account/activities', '/v2/account/portfolio/history'].includes(request.pathname));
    return Response.json(request.pathname === '/v2/account' ? { id: accountRef } : request.pathname === '/v2/positions' ? [{symbol:'FIX', qty:'2', market_value:'30'}] : []);
  });

  await initializeAlpacaBrokerOAuth();
  const user = 'broker-fixture-' + randomUUID();
  const other = 'broker-other-' + randomUUID();
  const state = async (uid: string, env: 'paper' | 'live') =>
    new URL((await buildAlpacaAuthorizationUrl(uid, env)).authorizationUrl).searchParams.get('state')!;

  await handleAlpacaCallback('mock-code', await state(user, 'paper'));
  await handleAlpacaCallback('mock-code', await state(other, 'live'));
  assert.ok(hosts.includes('paper-api.alpaca.markets'));

  const pending = await state(user, 'live');
  pauseExchange = true;
  const first = handleAlpacaCallback('mock-code', pending);
  // Attach the rejection handler now; the exchange remains suspended until revocation finishes.
  const revokedResult = assert.rejects(first, /revoked, expired or superseded/);
  try {
    await entered;
    await assert.rejects(handleAlpacaCallback('mock-code', pending), /invalid or expired/);
    assert.equal(tokenCalls, 3, 'duplicate state must never perform another exchange');
    const revoked = await revokeAlpacaBrokerConnection(user, 'live');
    assert.equal(revoked.scope, 'local-only');
    assert.equal(revoked.upstreamRevocationVerified, false);
  } finally { resumeExchange(); }
  await revokedResult;
  assert.deepEqual((await pool.query('SELECT provider,user_id,env,stage FROM broker_oauth_failure_audit')).rows,[{provider:'alpaca',user_id:user,env:'live',stage:'state_recheck'}]);
  assert.deepEqual(await getAlpacaBrokerStatus(user).then(rows => rows.map(row => [row.environment, row.revoked])), [['paper', false]]);
  assert.deepEqual(await getAlpacaBrokerStatus(other).then(rows => rows.map(row => [row.environment, row.revoked])), [['live', false]]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM broker_oauth_states')).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM asset_account_registry WHERE status='authorized'")).rows[0].n, 2);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM connection_registry WHERE status='authorized'")).rows[0].n, 2);
  await assert.rejects(verifyAlpacaBrokerAccount(user, 'live'), /No authorized/);

  pauseExchange = false;
  await handleAlpacaCallback('mock-code', await state(user, 'live'));
  const live = (await getAlpacaBrokerStatus(user)).find(row => row.environment === 'live');
  assert.ok(live && !live.revoked, 'a fresh state after revocation can reconnect');
  const legacyId = 'asset-account-alpaca-' + accountRef;
  await pool.query(
    "INSERT INTO asset_account_registry(id,provider,display_name,asset_class,status,account_ref,connection_id,custody) SELECT $1,provider,display_name,asset_class,status,account_ref,connection_id,custody FROM asset_account_registry WHERE connection_id=$2",
    [legacyId,live.connectionId]
  );
  await pool.query("INSERT INTO asset_holdings(id,asset_account_id,symbol,instrument_type,market_value,verification_status,source,currency) VALUES($1,$2,'FIX','stock',30,'verified','alpaca-oauth','USD')", ['legacy-holding',legacyId]);
  await verifyAlpacaBrokerAccount(user,'live');
  assert.equal((await pool.query('SELECT status FROM asset_account_registry WHERE id=$1',[legacyId])).rows[0].status,'revoked');
  assert.equal((await pool.query("SELECT verification_status FROM asset_holdings WHERE id='legacy-holding'")).rows[0].verification_status,'not_verified');
  assert.equal((await listAssetAccounts()).length,3);
  assert.equal((await listAssetHoldings()).length,3);
  const report = await buildGlorifierSummaryReport();
  assert.equal(report.assets.accountCount,3);
  assert.equal(report.assets.holdingCount,3);
  assert.equal(report.assets.marketValueByCurrency.USD,90);
  const connection = (await pool.query('SELECT scopes,metadata FROM connection_registry WHERE id=$1',[live.connectionId])).rows[0];
  assert.deepEqual(connection.scopes,['read-only']);
  assert.deepEqual(connection.metadata.providerGrantedScopes,['account:read','trading']);
  await pool.query("UPDATE broker_token_vault SET revoked_at=NOW() WHERE user_id=$1 AND env='live'",[user]);
  await revokeAlpacaBrokerConnection(user, 'live');
  assert.equal((await buildGlorifierSummaryReport()).assets.marketValueByCurrency.USD,60);
  assert.deepEqual((await getAlpacaBrokerStatus(user)).map(row => [row.environment,row.revoked]).sort(), [['live',true],['paper',false]]);
  assert.equal((await getAlpacaBrokerStatus(other))[0].revoked,false);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM asset_account_registry WHERE status='authorized'")).rows[0].n,2);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM connection_registry WHERE status='authorized'")).rows[0].n,2);
});
