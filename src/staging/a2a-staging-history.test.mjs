import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createA2AJsonRpcHandler, isCompatibleA2AProtocolVersion } from '../lib/a2a-v1.ts';
import { makeObjectHandler, STAGING_ORIGIN } from './a2a-staging-core.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'a2a-history-'));
  const path = join(dir,'history.sqlite');
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir,{recursive:true,force:true}); });
  const storage = {
    sql: { exec: (q, ...args) => ({ toArray: () => db.prepare(q).all(...args) }) },
    transactionSync(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  const primary = 'a'.repeat(64), foreign = 'b'.repeat(64);
  const env = { STAGING_ORIGIN, STAGING_BEARER_TOKEN: primary, STAGING_VERIFIER_BEARER_TOKEN: foreign };
  let handler;
  const reopen = () => { handler = makeObjectHandler(storage, env, isCompatibleA2AProtocolVersion, createA2AJsonRpcHandler); };
  reopen();
  const call = async (method, params, token = primary) => (await handler(new Request(STAGING_ORIGIN + '/api/a2a/v1', {
    method:'POST', headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json', 'A2A-Version':'1.0' },
    body:JSON.stringify({ jsonrpc:'2.0', id:1, method, params }),
  }))).json();
  const send = (id, text, configuration, token = primary) => call('SendMessage', {
    message:{ role:'ROLE_USER', messageId:id, parts:[{ text }] },
    configuration:{ returnImmediately:true, ...configuration },
  }, token);
  const restart = () => { db.close(); db=new DatabaseSync(path); reopen(); };
  return { get db(){ return db; }, call, send, restart, foreign };
}

test('persisted history is chronological, owner-only, and positive limits select the most recent entries', async t => {
  const f=fixture(t);
  const {call, send, restart, foreign}=f;
  const initial = (await send('mission', 'confidential fixture', {historyLength:2})).result.task;
  assert.deepEqual(initial.history, [
    { role:'ROLE_USER', messageId:'mission', taskId:initial.id, contextId:initial.contextId, parts:[{text:'confidential fixture'}] },
    initial.status.message,
  ]);
  const rowsBefore=f.db.prepare('SELECT * FROM tasks').all();
  restart();
  assert.deepEqual((await call('GetTask',{id:initial.id,historyLength:2})).result.history,initial.history);
  assert.deepEqual((await call('GetTask',{id:initial.id,historyLength:1})).result.history,[initial.status.message]);
  for (const kwargs of [{}, {historyLength:0}]) assert.equal(Object.hasOwn((await call('GetTask',{id:initial.id,...kwargs})).result,'history'),false);
  assert.equal((await call('GetTask',{id:initial.id,historyLength:2},foreign)).error.code,-32001);
  assert.deepEqual((await send('mission','confidential fixture',{historyLength:2})).result.task,initial);
  assert.deepEqual(f.db.prepare('SELECT * FROM tasks').all(),rowsBefore);
});

test('page history projections preserve cursor membership and never cross principals', async t => {
  const {call,send,foreign} = fixture(t);
  const a=(await send('same','owner memo')).result.task;
  const b=(await send('second','different owner memo')).result.task;
  const other=(await send('same','foreign memo',{},foreign)).result.task;
  const first=(await call('ListTasks',{pageSize:1,historyLength:2})).result;
  assert.match(first.nextPageToken,/^[0-9a-f-]{36}$/);
  const second=(await call('ListTasks',{pageSize:1,historyLength:2,pageToken:first.nextPageToken})).result;
  assert.deepEqual(new Set([first.tasks[0].id,second.tasks[0].id]),new Set([a.id,b.id]));
  assert.deepEqual(new Set([first.tasks[0].history[0].parts[0].text,second.tasks[0].history[0].parts[0].text]),new Set(['owner memo','different owner memo']));
  assert.equal(Object.hasOwn(first.tasks[0],'artifacts'),false);
  assert.equal((await call('ListTasks',{pageSize:1,historyLength:2,pageToken:first.nextPageToken},foreign)).error.code,-32602);
  const isolated=(await call('ListTasks',{historyLength:2},foreign)).result;
  assert.deepEqual(isolated.tasks.map(x=>[x.id,x.history[0].parts[0].text]),[[other.id,'foreign memo']]);
});

test('invalid limits are rejected before writes; large or unreadable old inputs are not exposed', async t => {
  const {db,call,send} = fixture(t);
  for(const historyLength of [-1,0.5,2**31,'-1','1.5','02',' 2','x','2147483648',true,{}]) {
    assert.equal((await send('no-write','not recorded',{historyLength})).error.code,-32602);
    assert.equal((await call('ListTasks',{historyLength})).error.code,-32602);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n,0);
  const over=(await send('large','z'.repeat(5000),{historyLength:2})).result.task;
  assert.equal(Object.hasOwn(over,'history'),false);
  assert.equal((await call('GetTask',{id:over.id,historyLength:-1})).error.code,-32602);
  // A limit of 1 needs only the status message already on the task, so it is returned
  // even when the stored receipt is too large to project.
  assert.deepEqual((await call('GetTask',{id:over.id,historyLength:1})).result.history,[over.status.message]);
  db.prepare('UPDATE tasks SET fingerprint=? WHERE id=?').run('opaque legacy receipt',over.id);
  assert.equal(Object.hasOwn((await call('GetTask',{id:over.id,historyLength:2})).result,'history'),false);
  assert.deepEqual((await call('GetTask',{id:over.id,historyLength:1})).result.history,[over.status.message]);
  const listed=(await call('ListTasks',{historyLength:1})).result.tasks.find(task=>task.id===over.id);
  assert.deepEqual(listed.history,[over.status.message]);
});

test('ProtoJSON history limits: null is unset and decimal strings decode as integers', async t => {
  const {call,send} = fixture(t);
  const task=(await send('protojson','protojson fixture',{historyLength:'2'})).result.task;
  assert.equal(task.history.length,2);
  assert.deepEqual((await call('GetTask',{id:task.id,historyLength:'1'})).result.history,[task.status.message]);
  assert.equal(Object.hasOwn((await call('GetTask',{id:task.id,historyLength:null})).result,'history'),false);
  assert.equal(Object.hasOwn((await call('GetTask',{id:task.id,historyLength:'0'})).result,'history'),false);
  assert.equal((await call('ListTasks',{historyLength:null})).error,undefined);
  assert.equal((await call('ListTasks',{historyLength:'2147483647'})).error,undefined);
});


test('bounded history projection keeps page membership when the byte budget is exhausted', async t => {
  const {call,send}=fixture(t);
  for(let i=0;i<12;i++){
    const accepted=await send('budget-'+i,'✓'.repeat(500));
    assert.ok(accepted.result?.task);
  }
  const page=(await call('ListTasks',{pageSize:12,historyLength:2})).result;
  assert.equal(page.tasks.length,12);
  const histories=page.tasks.filter(task=>Object.hasOwn(task,'history')).map(task=>task.history);
  assert.ok(histories.length>0&&histories.length<page.tasks.length);
  assert.ok(histories.reduce((total,history)=>total+Buffer.byteLength(JSON.stringify(history)),0)<=16384);
});


test('history never surfaces replay or admission fields from the stored receipt',async t=>{
  const {db,call,send}=fixture(t);
  const task=(await send('wire-id','visible message')).result.task;
  const row=db.prepare('SELECT fingerprint FROM tasks WHERE id=?').get(task.id);
  const receipt=JSON.parse(row.fingerprint);
  receipt.routing={internal:'routing private'};
  receipt.input.authorization='authority private';
  receipt.input.parts[0].internal='part private';
  receipt.input.parts[0].metadata={source:'client message'};
  db.prepare('UPDATE tasks SET fingerprint=? WHERE id=?').run(JSON.stringify(receipt),task.id);
  const get=(await call('GetTask',{id:task.id,historyLength:2})).result;
  assert.deepEqual(get.history[0],{
    messageId:'wire-id',role:'ROLE_USER',taskId:task.id,contextId:task.contextId,
    parts:[{text:'visible message',metadata:{source:'client message'}}],
  });
  const wire=JSON.stringify(get.history);
  for(const fragment of ['routing private','authority private','part private','a2a-staging-tck','idempotencyKey','fingerprint','replay_key']){
    assert.ok(!wire.includes(fragment));
  }
});

test('quoted ProtoJSON decimal and exponent history limits preserve exact integer semantics',async t=>{
  const {call,send}=fixture(t);
  const response = await send('quoted-exponent','numeric encoding fixture',{historyLength:'2e0'});
  assert.equal(response.error,undefined);
  const task=response.result.task;
  assert.equal(task.history.length,2);
  for(const historyLength of ['1e0','10e-1','1.00','0.1e+1']) {
    assert.deepEqual((await call('GetTask',{id:task.id,historyLength})).result.history,[task.status.message]);
  }
  for(const historyLength of ['2.147483647e9','20.00E-1']) {
    assert.equal((await call('ListTasks',{historyLength})).result.tasks[0].history.length,2);
  }
  assert.equal(Object.hasOwn((await call('GetTask',{id:task.id,historyLength:'0.0e9'})).result,'history'),false);
  for(const historyLength of ['1.00000000000000000001','1e-999','1e999','2.147483648e9','1e','0x2','2e0\n']) {
    assert.equal((await call('GetTask',{id:task.id,historyLength})).error.code,-32602);
    assert.equal((await call('ListTasks',{historyLength})).error.code,-32602);
  }
});

test('long quoted history limits decode in linear time',async t=>{
  const {call,send}=fixture(t);
  const task=(await send('long-limit','long limit fixture')).result.task;
  // A long internal zero run made the trailing-zero strip retry every position
  // (quadratic); about 60k digits took seconds per decode before the fix.
  const zeros='0'.repeat(60000);
  const started=performance.now();
  assert.equal((await call('ListTasks',{historyLength:'1'+zeros+'1'})).error.code,-32602);
  assert.deepEqual((await call('GetTask',{id:task.id,historyLength:'1'+zeros+'e-60000'})).result.history,[task.status.message]);
  assert.equal((await call('ListTasks',{historyLength:'2.'+zeros+'1'})).error.code,-32602);
  assert.ok(performance.now()-started<1000,'long quoted limits must not take quadratic time');
});
