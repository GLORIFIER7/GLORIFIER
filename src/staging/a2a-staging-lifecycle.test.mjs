import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createA2AJsonRpcHandler, isCompatibleA2AProtocolVersion } from '../lib/a2a-v1.ts';
import { makeObjectHandler, STAGING_ORIGIN } from './a2a-staging-core.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = { sql: { exec(q, ...args) { return { toArray: () => db.prepare(q).all(...args) }; } }, transactionSync(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  } };
  const primary = 'a'.repeat(64), secondary = 'b'.repeat(64);
  const handler = makeObjectHandler(storage, { STAGING_ORIGIN, STAGING_BEARER_TOKEN: primary, STAGING_VERIFIER_BEARER_TOKEN: secondary }, isCompatibleA2AProtocolVersion, createA2AJsonRpcHandler);
  let id = 0;
  const call = async (method, params, token = primary) => (await handler(new Request(STAGING_ORIGIN + '/api/a2a/v1', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  }))).json();
  return { call, handler, primary, secondary, db };
}
const textMessage = (messageId, text = 'Review this request', configuration) => ({ message: { role: 'ROLE_USER', messageId, parts: [{ text }] }, ...(configuration === undefined ? {} : { configuration }) });
const dataMessage = (messageId, data, configuration) => ({ message: { role: 'ROLE_USER', messageId, parts: [{ data }] }, ...(configuration === undefined ? {} : { configuration }) });

test('default and explicit blocking intake terminate honestly without executing unapproved work', async t => {
  const { call } = fixture(t);
  for (const [key, config] of [['default', undefined], ['blocking', {returnImmediately:false}]]) {
    const params = textMessage(key, 'Review this request', config);
    const task = (await call('SendMessage', params)).result.task;
    assert.equal(task.status.state, 'TASK_STATE_REJECTED');
    assert.deepEqual(task.artifacts, []);
    assert.deepEqual((await call('GetTask', { id: task.id })).result, task);
    assert.deepEqual((await call('SendMessage', params)).result.task, task);
  }
  assert.equal((await call('ListTasks', { status:'TASK_STATE_REJECTED' })).result.totalSize, 2);
});
test('nonblocking intake is cancellable; an exact blocking replay resolves queued work without a new task', async t => {
  const { call } = fixture(t);
  const params = textMessage('nonblocking', 'Review this request', {returnImmediately:true});
  const task = (await call('SendMessage', params)).result.task;
  assert.equal(task.status.state, 'TASK_STATE_SUBMITTED');
  assert.deepEqual((await call('SendMessage', params)).result.task, task);
  assert.equal((await call('SendMessage', textMessage('nonblocking', 'Different request'))).error.code, -32602);
  const blocked = (await call('SendMessage', textMessage('nonblocking'))).result.task;
  assert.equal(blocked.id, task.id);
  assert.equal(blocked.status.state, 'TASK_STATE_REJECTED');
  assert.equal((await call('ListTasks', {})).result.totalSize, 1);
  assert.equal((await call('CancelTask', {id: task.id})).error.code, -32002);
  const other = (await call('SendMessage', textMessage('cancel', 'Cancel me', {returnImmediately:true}))).result.task;
  assert.equal((await call('CancelTask', {id:other.id})).result.status.state, 'TASK_STATE_CANCELED');
});
test('malformed configuration is rejected before any task or direct reply is recorded', async t => {
  const {call} = fixture(t);
  for (const configuration of [null, [], 'invalid', {returnImmediately:'false'}, {returnImmediately:1}]) {
    assert.equal((await call('SendMessage', textMessage('bad', 'No write', configuration))).error.code, -32602);
  }
  assert.equal((await call('ListTasks', {})).result.totalSize, 0);
});
test('explicit rendering and direct messages perform real deterministic operations with fresh IDs', async t => {
  const {call, handler, primary, secondary} = fixture(t);
  const values = [['text','Output'], ['raw','UTF-8 ✓'], ['data',{count:42}], ['file-url','Download bytes']];
  const ids = new Set();
  for (const [format,value] of values) {
    const task = (await call('SendMessage', dataMessage('render-'+format,{operation:'glorifier.staging.render-artifact',format,value}))).result.task;
    assert.equal(task.status.state,'TASK_STATE_COMPLETED');
    ids.add(task.id);
    const part = task.artifacts[0].parts[0];
    if(format==='text')assert.equal(part.text,value);
    else if(format==='raw')assert.equal(Buffer.from(part.raw,'base64').toString('utf8'),value);
    else if(format==='data')assert.deepEqual(part.data,value);
    else {
      const get = token=>handler(new Request(part.url,{headers:{Authorization:'Bearer '+token}}));
      const response = await get(primary); assert.equal(response.status,200);assert.equal(await response.text(),value);
      assert.equal((await get(secondary)).status,404);
    }
  }
  assert.equal(ids.size,4);
  const reply = (await call('SendMessage',dataMessage('direct',{operation:'glorifier.staging.respond-message',value:'Direct reply'}))).result;
  assert.equal(reply.message.parts[0].text,'Direct reply'); assert.equal(reply.task,undefined);
  assert.equal((await call('ListTasks',{})).result.totalSize,4);
});
test('correct error codes, owned context continuation and conflicting replays remain enforced', async t => {
  const {call,secondary} = fixture(t);
  const params = textMessage('root','Start context',{returnImmediately:true});
  const root = (await call('SendMessage',params)).result.task;
  const child = textMessage('child','Follow up',{returnImmediately:true}); child.message.contextId=root.contextId;
  const task = (await call('SendMessage',child)).result.task;
  assert.notEqual(task.id,root.id);assert.equal(task.contextId,root.contextId);
  assert.equal((await call('SendMessage',child,secondary)).error.code,-32001);
  assert.equal((await call('SendMessage',{message:{role:'ROLE_USER',messageId:'media',parts:[{raw:'dGNr',mediaType:'application/x-unsupported'}]}})).error.code,-32005);
  assert.equal((await call('SendMessage',textMessage('root','Changed content'))).error.code,-32602);
  assert.equal((await call('GetTask',{id:root.id},secondary)).error.code,-32001);
});

test('direct responses include a stable agent context without creating a task', async t => {
  const {call,db} = fixture(t);
  const params=dataMessage('direct-context',{operation:'glorifier.staging.respond-message',value:'Status summary'});
  const first=(await call('SendMessage',params)).result;
  assert.match(first.message.contextId,/^[0-9a-f-]{36}$/);
  assert.notEqual(first.message.contextId,first.message.messageId);
  assert.equal(first.message.taskId,undefined);
  assert.equal(first.task,undefined);
  assert.deepEqual((await call('SendMessage',params)).result,first);
  const row=db.prepare('SELECT message_json FROM direct_messages WHERE replay_key=?').get('direct-context');
  const old=JSON.parse(row.message_json);
  delete old.contextId;
  const legacyJson=JSON.stringify(old);
  db.prepare('UPDATE direct_messages SET message_json=? WHERE replay_key=?').run(legacyJson,'direct-context');
  const legacy=(await call('SendMessage',params)).result;
  assert.deepEqual(legacy.message,{...old,contextId:old.messageId});
  assert.deepEqual((await call('SendMessage',params)).result,legacy);
  assert.equal(db.prepare('SELECT message_json FROM direct_messages WHERE replay_key=?').get('direct-context').message_json,legacyJson);
  assert.equal((await call('ListTasks',{})).result.totalSize,0);
});

test('context-only follow-ups start tasks in current and legacy direct contexts', async t => {
  const {call,db,secondary}=fixture(t);
  for(const form of ['current','legacy']){
    const request=dataMessage('start-'+form,{operation:'glorifier.staging.respond-message',value:'Status summary'});
    const issued=(await call('SendMessage',request)).result.message;
    if(form==='legacy'){
      const old={...issued};
      delete old.contextId;
      db.prepare('UPDATE direct_messages SET message_json=? WHERE replay_key=?').run(JSON.stringify(old),'start-'+form);
    }
    const {contextId}=(await call('SendMessage',request)).result.message;
    assert.equal(contextId,form==='legacy'?issued.messageId:issued.contextId);
    const follow=textMessage('follow-'+form,'Continue conversation',{returnImmediately:true});
    follow.message.contextId=contextId;
    assert.equal((await call('ListTasks',{contextId})).result.totalSize,0);
    const result=await call('SendMessage',follow);
    assert.ok(result.result?.task, JSON.stringify(result.error));
    const task=result.result.task;
    assert.equal(task.contextId,contextId);
    assert.equal(task.status.state,'TASK_STATE_SUBMITTED');
    assert.deepEqual((await call('SendMessage',follow)).result.task,task);
    assert.equal((await call('GetTask',{id:task.id})).result.contextId,contextId);
    assert.equal((await call('ListTasks',{contextId})).result.totalSize,1);
    assert.equal((await call('SendMessage',follow,secondary)).error.code,-32001);
    assert.equal((await call('SendMessage',{...follow,message:{...follow.message,taskId:contextId}})).error.code,-32001);
    const taskFollow=textMessage('task-follow-'+form,'Continue specific task',{returnImmediately:true});
    taskFollow.message.taskId=task.id;
    assert.equal((await call('SendMessage',taskFollow)).result.task.contextId,contextId);
  }
});

test('only one concurrent CancelTask succeeds and repeats preserve the stored task', async t=>{
  const {call,secondary}=fixture(t);
  const queued=(await call('SendMessage',textMessage('cancel-race','Cancel me',{returnImmediately:true}))).result.task;
  assert.equal((await call('CancelTask',{id:queued.id},secondary)).error.code,-32001);
  const attempts=await Promise.all([call('CancelTask',{id:queued.id}),call('CancelTask',{id:queued.id})]);
  const winners=attempts.filter(response=>response.result);
  assert.equal(winners.length,1);
  assert.equal(winners[0].result.status.state,'TASK_STATE_CANCELED');
  assert.equal(attempts.find(response=>response.error)?.error.code,-32002);
  assert.deepEqual((await call('GetTask',{id:queued.id})).result,winners[0].result);
  const repeated=await call('CancelTask',{id:queued.id});
  assert.equal(repeated.error.code,-32002);
  assert.equal(repeated.result,undefined);
  assert.deepEqual((await call('GetTask',{id:queued.id})).result,winners[0].result);
});
