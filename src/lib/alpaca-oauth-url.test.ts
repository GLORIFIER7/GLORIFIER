import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAlpacaAuthorizationUrl, getAlpacaBrokerStatus, handleAlpacaCallback, initializeAlpacaBrokerOAuth, revokeAlpacaBrokerConnection, verifyAlpacaBrokerAccount,
} from './alpaca-broker-oauth';
import { getTrustedAlpacaAuthorizationUrl } from './alpaca-oauth-url';
import { postgresFixture } from './db/postgres.fixture';

test('accepts the official Alpaca HTTPS authorization endpoint', () => {
  assert.equal(
    getTrustedAlpacaAuthorizationUrl('https://app.alpaca.markets/oauth/authorize?client_id=example'),
    'https://app.alpaca.markets/oauth/authorize?client_id=example',
  );
});

test('rejects HTTP authorization URLs', () => {
  assert.equal(getTrustedAlpacaAuthorizationUrl('http://app.alpaca.markets/oauth/authorize'), null);
});

test('rejects lookalike and untrusted hosts', () => {
  assert.equal(getTrustedAlpacaAuthorizationUrl('https://app.alpaca.markets.attacker.example/oauth/authorize'), null);
  assert.equal(getTrustedAlpacaAuthorizationUrl('https://attacker.example/oauth/authorize'), null);
});

test('rejects URLs containing credentials', () => {
  assert.equal(getTrustedAlpacaAuthorizationUrl('https://user:pass@app.alpaca.markets/oauth/authorize'), null);
});

test('rejects non-authorization paths and non-string input', () => {
  assert.equal(getTrustedAlpacaAuthorizationUrl('https://app.alpaca.markets/redirect'), null);
  assert.equal(getTrustedAlpacaAuthorizationUrl({ url: 'https://app.alpaca.markets/oauth/authorize' }), null);
});

test('the registries follow a brokerage grant: authorized while it lasts, revoked once it is taken back', async (t) => {
  const environment = process.env;
  process.env = {
    ...environment, ALPACA_OAUTH_CLIENT_ID: 'fixture', ALPACA_OAUTH_CLIENT_SECRET: 'fixture', GLORIFIER_BROKER_TOKEN_ENCRYPTION_KEY: '0'.repeat(64),
  };
  t.after(() => { process.env = environment; });
  const database = postgresFixture(t);
  const answers: Record<string, object> = {
    '/oauth/token': { access_token: 'fixture' },
    '/v2/account': { id: 'account-1' },
    '/v2/positions': [],
    '/v2/account/activities': [],
    '/v2/account/portfolio/history': {},
  };
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => Response.json(answers[new URL(url).pathname]));
  const connect = async () => {
    const { authorizationUrl } = await buildAlpacaAuthorizationUrl('user-1', 'live');
    await handleAlpacaCallback('code', String(new URL(authorizationUrl).searchParams.get('state')));
  };
  const connections = () => database.rows('SELECT status, account_ref, last_verified_at IS NOT NULL AS checked FROM connection_registry');
  const accounts = () => database.rows('SELECT status FROM asset_account_registry');
  const authorized = [[{ status: 'authorized', account_ref: 'account-1', checked: 1 }], [{ status: 'authorized' }]];

  await initializeAlpacaBrokerOAuth();
  await connect();
  assert.deepEqual([connections(), accounts()], authorized);
  await connect();
  assert.deepEqual([connections(), accounts()], authorized, 'connecting again renews the same record');

  await revokeAlpacaBrokerConnection('user-1', 'live');
  assert.deepEqual([connections()[0].status, accounts()[0].status], ['revoked', 'revoked']);
  assert.equal((await getAlpacaBrokerStatus('user-1'))[0].revoked, true);

  await connect();
  assert.deepEqual([connections(), accounts()], authorized, 'a new grant after a revocation counts again');
});

test('revocation cancels pending and claimed states without touching another user or environment', async t => {
  const environment = process.env;
  process.env = {...environment, ALPACA_OAUTH_CLIENT_ID:'fixture', ALPACA_OAUTH_CLIENT_SECRET:'fixture', GLORIFIER_BROKER_TOKEN_ENCRYPTION_KEY:'0'.repeat(64)};
  t.after(() => { process.env = environment; });
  const database = postgresFixture(t);
  let tokenCalls = 0;
  let pauseToken = false;
  let pauseRead = false;
  let entered!: () => void;
  let resume!: () => void;
  let gate = new Promise<void>(resolve => { resume = resolve; });
  let started = new Promise<void>(resolve => { entered = resolve; });
  const hosts: string[] = [];
  t.mock.method(globalThis,'fetch', async (input: string | URL) => {
    const url = new URL(input);
    hosts.push(url.hostname);
    if (url.pathname === '/oauth/token') {
      tokenCalls++;
      if (pauseToken) { entered(); await gate; }
      return Response.json({access_token:'fixture'});
    }
    if (pauseRead && url.pathname === '/v2/account') { entered(); await gate; }
    return Response.json(url.pathname === '/v2/account' ? {id:'shared-mock-account'} : []);
  });
  await initializeAlpacaBrokerOAuth();
  const state = async (uid: string, env: 'paper' | 'live') => new URL((await buildAlpacaAuthorizationUrl(uid,env)).authorizationUrl).searchParams.get('state')!;
  const pending = await state('user-1','live');
  const paper = await state('user-1','paper');
  const other = await state('user-2','live');
  const result = await revokeAlpacaBrokerConnection('user-1','live');
  assert.equal(result.scope,'local-only');
  assert.equal(result.upstreamRevocationVerified,false);
  await assert.rejects(handleAlpacaCallback('code',pending), /invalid or expired/);
  assert.equal(tokenCalls,0);
  await handleAlpacaCallback('code',paper);
  assert.ok(hosts.includes('paper-api.alpaca.markets'));
  await handleAlpacaCallback('code',other);
  const claimed = await state('user-1','live');
  pauseToken=true;
  const callback = handleAlpacaCallback('code',claimed);
  await started;
  await assert.rejects(handleAlpacaCallback('code',claimed), /invalid or expired/);
  assert.equal(tokenCalls,3,'duplicate callback never exchanges the token');
  await revokeAlpacaBrokerConnection('user-1','live');
  resume();
  await assert.rejects(callback,/revoked, expired or superseded/);
  assert.equal(database.rows("SELECT * FROM broker_token_vault WHERE user_id='user-1' AND env='live'").length,0);
  assert.equal((await getAlpacaBrokerStatus('user-1'))[0].revoked,false);
  assert.equal(database.rows("SELECT * FROM asset_account_registry WHERE status='authorized'").length,2, 'same provider account reference in other scope is separately bound');
  pauseToken=false;
  const fresh=await state('user-1','live');
  await handleAlpacaCallback('code',fresh);
  gate = new Promise<void>(resolve => { resume = resolve; });
  started = new Promise<void>(resolve => { entered = resolve; });
  pauseRead=true;
  const verification = verifyAlpacaBrokerAccount('user-1','live');
  await started;
  await revokeAlpacaBrokerConnection('user-1','live');
  resume();
  await assert.rejects(verification,/revoked or superseded/);
  assert.equal(database.rows("SELECT * FROM asset_account_registry WHERE status='authorized'").length,2);
  assert.equal((await getAlpacaBrokerStatus('user-2'))[0].revoked,false);
});

test('callback and disconnect registry failures roll back local authorization as a unit', async t => {
  const previous = process.env;
  process.env = {...previous, ALPACA_OAUTH_CLIENT_ID:'fixture', ALPACA_OAUTH_CLIENT_SECRET:'fixture', GLORIFIER_BROKER_TOKEN_ENCRYPTION_KEY:'0'.repeat(64)};
  t.after(() => {process.env=previous;});
  const database = postgresFixture(t);
  t.mock.method(globalThis,'fetch', async (input: string|URL) => {
    const path = new URL(input).pathname;
    return Response.json(path === '/oauth/token' ? {access_token:'fixture'} : path === '/v2/account' ? {id:'fixture-account'} : []);
  });
  await initializeAlpacaBrokerOAuth();
  const state = async () => new URL((await buildAlpacaAuthorizationUrl('user-1','paper')).authorizationUrl).searchParams.get('state')!;
  const failEvent = (sql: string) => sql.includes('INSERT INTO connection_events');
  const pending = await state();
  database.rejects = failEvent;
  await assert.rejects(handleAlpacaCallback('code', pending),/connection lost/);
  assert.equal(database.rows('SELECT * FROM broker_token_vault').length,0);
  assert.equal(database.rows('SELECT * FROM asset_account_registry').length,0);
  assert.equal(database.rows('SELECT * FROM connection_registry').length,0);
  await assert.rejects(handleAlpacaCallback('code', pending),/invalid or expired/);
  database.rejects = () => false;
  await handleAlpacaCallback('code', await state());
  database.rejects = failEvent;
  await assert.rejects(revokeAlpacaBrokerConnection('user-1','paper'),/connection lost/);
  assert.equal(database.rows('SELECT status FROM connection_registry')[0].status,'authorized');
  assert.equal(database.rows('SELECT status FROM asset_account_registry')[0].status,'authorized');
  assert.equal((await getAlpacaBrokerStatus('user-1'))[0].revoked,false);
});
