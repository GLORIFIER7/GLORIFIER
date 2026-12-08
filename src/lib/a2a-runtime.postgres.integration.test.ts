import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { getPostgresPool } from './db/postgres.ts';
import {
  A2AIdempotencyConflictError,
  createA2ATaskForProtocol,
  getA2ATaskForIdempotencyKeyForProtocol,
  getA2ATaskForRequesterProtocol,
  initializeA2ARuntime,
} from './a2a-runtime.ts';

let originalDatabaseUrl: string | undefined;
let originalNodeEnv: string | undefined;
let configured = false;

before(async () => {
  const connectionString = process.env.A2A_TEST_DATABASE_URL;
  originalDatabaseUrl = process.env.DATABASE_URL;
  originalNodeEnv = process.env.NODE_ENV;

  if (!connectionString) {
    throw new Error('A2A_TEST_DATABASE_URL is required; refusing to use DATABASE_URL.');
  }
  if (connectionString === originalDatabaseUrl) {
    throw new Error('A2A_TEST_DATABASE_URL must be separate from DATABASE_URL.');
  }

  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = connectionString;
  configured = true;

  const pool = getPostgresPool();
  // Create the pre-idempotency schema to exercise the additive upgrade path,
  // not only the CREATE TABLE path used by a fresh install.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS a2a_tasks (
      id TEXT PRIMARY KEY,
      parent_task_id TEXT,
      requester_agent_id TEXT NOT NULL,
      target_agent_id TEXT,
      capability TEXT NOT NULL,
      objective TEXT NOT NULL,
      input JSONB,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      result JSONB,
      error TEXT,
      evidence_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await initializeA2ARuntime();
});

after(async () => {
  if (configured) {
    try {
      const pool = getPostgresPool();
      await pool.query("DELETE FROM a2a_tasks WHERE requester_agent_id LIKE 'a2a-pg-idem-%'");
      await pool.end();
    } finally {
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  }
});

test('PostgreSQL migrates A2A idempotency and atomically deduplicates concurrent messages', async () => {
  const pool = getPostgresPool();
  const columns = await pool.query(`
    SELECT column_name
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'a2a_tasks'
  `);
  const columnNames = new Set(columns.rows.map((row) => String(row.column_name)));
  assert.ok(columnNames.has('idempotency_key'), 'legacy task tables gain the idempotency key column');
  assert.ok(columnNames.has('idempotency_hash'), 'legacy task tables gain the payload fingerprint column');

  const index = await pool.query(`
    SELECT indexdef
      FROM pg_indexes
     WHERE schemaname = current_schema()
       AND indexname = 'idx_a2a_tasks_requester_idempotency'
  `);
  assert.equal(index.rows.length, 1, 'requester-scoped partial unique index must be installed');
  assert.match(String(index.rows[0].indexdef), /UNIQUE INDEX/i);
  assert.match(String(index.rows[0].indexdef), /requester_agent_id, idempotency_key/i);
  assert.match(String(index.rows[0].indexdef), /idempotency_key IS NOT NULL/i);

  const requesterAgentId = 'a2a-pg-idem-' + randomUUID();
  const base = {
    requesterAgentId,
    capability: 'research',
    objective: 'Verify durable A2A retry handling',
    idempotencyKey: 'message-' + randomUUID(),
  };
  const tasks = await Promise.all(Array.from({ length: 12 }, (_, indexValue) =>
    createA2ATaskForProtocol({
      ...base,
      input: indexValue % 2 === 0
        ? { nested: { z: 2, a: 1 }, labels: ['same', 'payload'] }
        : { labels: ['same', 'payload'], nested: { a: 1, z: 2 } },
    }),
  ));

  assert.equal(new Set(tasks.map((task) => task.id)).size, 1,
    'simultaneous exact retries must converge on one durable task');
  const count = await pool.query(
    'SELECT COUNT(*)::int AS count FROM a2a_tasks WHERE requester_agent_id = $1 AND idempotency_key = $2',
    [requesterAgentId, base.idempotencyKey],
  );
  assert.equal(Number(count.rows[0].count), 1, 'the database must contain only one row for the requester/key pair');
  const replayLookup = await getA2ATaskForIdempotencyKeyForProtocol(requesterAgentId, base.idempotencyKey);
  assert.equal(replayLookup?.id, tasks[0].id, 'the durable requester/key lookup returns the original task');
  const foreignLookup = await getA2ATaskForIdempotencyKeyForProtocol(
    'a2a-pg-idem-foreign-' + randomUUID(),
    base.idempotencyKey,
  );
  assert.equal(foreignLookup, null, "a replay key must not reveal another requester's task");

  await assert.rejects(
    createA2ATaskForProtocol({ ...base, objective: 'Different content for the same messageId' }),
    (error) => error instanceof A2AIdempotencyConflictError,
    'different content for a used requester key must be rejected by the durable path',
  );

  const otherRequester = await createA2ATaskForProtocol({
    ...base,
    requesterAgentId: 'a2a-pg-idem-' + randomUUID(),
  });
  assert.notEqual(otherRequester.id, tasks[0].id,
    'the same messageId remains independent across authenticated requesters');
});

test('disposable PostgreSQL verifies concurrent quota and rollback across two pools', async () => {
  const connectionString = process.env.A2A_TEST_DATABASE_URL;
  assert.equal(connectionString, 'postgresql://localhost:5432/glorifier_test');
  assert.equal(process.env.DATABASE_URL, connectionString);
  const { Pool } = await import('pg');
  const { initializeRepositoryProviderBudget, reserveRepositoryProviderRequest } = await import('./ai/repository-provider-budget.ts');
  const pool = getPostgresPool();
  const other = new Pool({ connectionString, max: 8 });
  const ids = ['quota-minute-', 'quota-day-'].map(prefix => prefix + randomUUID());
  try {
    await initializeRepositoryProviderBudget();
    const seconds = Number((await pool.query("SELECT EXTRACT(SECOND FROM clock_timestamp())::float8 AS value")).rows[0].value);
    if (seconds >= 50) await new Promise(r => setTimeout(r, Math.ceil((60 - seconds) * 1000 + 200)));
    const batch = (providerId: string, minute: number, dailyTokens: number) => Promise.allSettled(Array.from(
      { length: 24 }, (_, i) => reserveRepositoryProviderRequest({
        providerId, pool: i % 2 === 0 ? pool : other, inputTokenUpperBound: 50,
        limits: { requestsPerMinute: minute, requestsPerDay: 20, maxTokensPerDay: dailyTokens, maxInputTokens: 100, maxOutputTokens: 100 },
      }),
    ));
    const verify = async (providerId:string, minute:number, tokens:number, expected:number, gate:RegExp) => {
      const outcomes = await batch(providerId,minute,tokens);
      assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,expected);
      assert.ok(outcomes.filter(x=>x.status==='rejected').every(x=>gate.test(String(x.reason))));
      const rows=(await other.query('SELECT window_kind,requests_used,tokens_reserved FROM glorifier_repository_provider_usage WHERE provider_id=$1 ORDER BY window_kind',[providerId])).rows;
      assert.deepEqual(rows, ['day','minute'].map(window_kind=>({window_kind,requests_used:expected,tokens_reserved:String(expected*150)})));
    };
    await verify(ids[0],3,3000,3,/free minute quota is exhausted/);
    await verify(ids[1],24,300,2,/free day quota is exhausted/);
    console.log('Real PostgreSQL: independent pools, 24 concurrent reservations per ceiling, persisted rows and rollback totals verified.');
  } finally {
    await pool.query('DELETE FROM glorifier_repository_provider_usage WHERE provider_id=ANY($1)', [ids]);
    await other.end();
  }
});

test('disposable PostgreSQL keeps mission lookup scoped to the authenticated requester', async () => {
  const a = 'a2a-pg-idem-' + randomUUID();
  const b = 'a2a-pg-idem-' + randomUUID();
  const key = 'idem-' + randomUUID();
  const original = await createA2ATaskForProtocol({
    requesterAgentId:a, capability:'research', objective:'fixture', idempotencyKey:key,
  });
  const other = await createA2ATaskForProtocol({
    requesterAgentId:b, capability:'research', objective:'fixture', idempotencyKey:key,
  });
  assert.notEqual(original.id,other.id);
  assert.equal((await getA2ATaskForRequesterProtocol(original.id,a))?.id,original.id);
  assert.equal(await getA2ATaskForRequesterProtocol(original.id,b),null);
  assert.equal(await getA2ATaskForRequesterProtocol(other.id,a),null);
});

test('disposable PostgreSQL prevents concurrent and post-failure payment redemption replay', async () => {
  const connectionString = process.env.A2A_TEST_DATABASE_URL;
  assert.equal(connectionString, 'postgresql://localhost:5432/glorifier_test');
  assert.equal(process.env.DATABASE_URL, connectionString);
  const { Pool } = await import('pg');
  const { readFileSync } = await import('node:fs');
  const { stripTypeScriptTypes } = await import('node:module');
  const { createHash } = await import('node:crypto');
  const { runInNewContext } = await import('node:vm');
  const { GLR_AI_SUMMARY_SERVICE: service } = await import('./glr-commerce.ts');
  const pool = getPostgresPool();
  const other = new Pool({ connectionString });
  const intentId='synthetic-pg-payment-'+randomUUID();
  const source=readFileSync(new URL('../../server.ts',import.meta.url),'utf8');
  const a=source.indexOf("app.post('/api/glr-commerce/ai-summary', requireAuthentication,");
  const b=source.indexOf("app.get('/api/federated-a2a/v3/policy'",a);
  assert.ok(a>=0&&b>a);
  const handlerCode=stripTypeScriptTypes(source.slice(a,b));
  type ResponseFixture={status(code:number):ResponseFixture;json(body:Record<string,unknown>):void};
  type Handler=(request:{auth:{uid:string};body:{intentId:string;prompt:string}},response:ResponseFixture)=>Promise<unknown>;
  let dispatches=0;
  let signalStarted!:()=>void;
  let signalFinish!:()=>void;
  const started=new Promise<void>(r=>{signalStarted=r;});
  const finish=new Promise<void>(r=>{signalFinish=r;});
  const makeHandler=(boundary:typeof pool):Handler=>{
    let handler!:Handler;
    runInNewContext(handlerCode,{
      app:{post(_path:string,_auth:unknown,h:Handler){handler=h;}},
      requireAuthentication:Symbol('synthetic payer'),
      GLR_AI_SUMMARY_SERVICE:service,createHash,getPostgresPool:()=>boundary,
      getGLRPaymentIntent:async(id:string)=>id===intentId?{
        id,payerAgentId:'fixture-a',payeeAgentId:'glorifier-ai-service',taskRef:service.taskRef,amount:service.priceGLR,
        rail:'evm',network:'eip155:1',status:'SETTLED',truthStatus:'VERIFIED',humanAuthorized:true,settlementTxRef:'mocked-settlement',
      }:null,
      runModelExecution:async()=>{
        dispatches++;
        signalStarted();
        await finish;
        throw new Error('synthetic ambiguous response');
      },
      apiError:(res:ResponseFixture,status:number,error:string)=>res.status(status).json({ok:false,error}),
    },{contextCodeGeneration:{strings:false,wasm:false}});
    return handler;
  };
  const request=async(handler:Handler,uid:string,prompt='fixture summary input')=>{
    let status=200,body:Record<string,unknown>={};
    const res:ResponseFixture={status(code){status=code;return res;},json(data){body=data;}};
    await handler({auth:{uid},body:{intentId,prompt}},res);
    return {status,body};
  };
  let primary:ReturnType<typeof request>|undefined;
  try {
    const endpoint=await pool.query('SELECT current_database() AS name');
    assert.equal(endpoint.rows[0].name,'glorifier_test');
    primary=request(makeHandler(pool),'fixture-a');
    await Promise.race([started, primary.then(()=>assert.fail('first execution did not reach synthetic provider'))]);
    const next=makeHandler(other);
    assert.equal((await request(next,'fixture-a')).status,409);
    assert.equal((await request(next,'fixture-b')).status,403);
    signalFinish();
    const first=await primary;
    assert.equal(first.status,503);
    assert.equal(first.body.retryable,false);
    const replay=await request(makeHandler(other),'fixture-a');
    assert.equal(replay.status,409);
    assert.equal(replay.body.reconciliationRequired,true);
    assert.equal((await request(next,'fixture-a','different payload')).status,409);
    const row=await other.query('SELECT status,payer_uid FROM glorifier_glr_service_redemptions WHERE intent_id=$1',[intentId]);
    assert.deepEqual(row.rows,[{status:'FAILED',payer_uid:'fixture-a'}]);
    assert.equal(dispatches,1);
    console.log('Real PostgreSQL: concurrent second request, different payer, changed payload and post-failure replay blocked; one persisted redemption and one mock inference.');
  } finally {
    signalFinish();
    await primary?.catch(()=>{});
    await other.end();
  }
});
