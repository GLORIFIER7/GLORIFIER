import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeTaskDependencies, initStore, makeIngress, makeObjectHandler } from './a2a-staging-core.mjs';
const origin='https://glorifier-a2a-staging.glorifier.workers.dev';
const secret='a'.repeat(43);
const env={STAGING_ORIGIN:origin,STAGING_BEARER_TOKEN:secret};
function dbFixture(path=':memory:'){const db=new DatabaseSync(path); const storage={sql:{exec(q,...args){const stmt=db.prepare(q);return {toArray:()=>stmt.all(...args)};}},transactionSync(fn){db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};return {db,storage};}
const input=(key='key-1',text='synthetic task', requesterAgentId='staging-a')=>({requesterAgentId,capability:'a2a-message-intake',objective:text,input:{messageId:key,parts:[{text}]},idempotencyKey:key});
function fixture(){const {db,storage}=dbFixture();initStore(storage);return {db,storage,a:makeTaskDependencies(storage,'staging-a'),b:makeTaskDependencies(storage,'staging-b')};}
const rpc=(opts={})=>new Request(origin+'/api/a2a/v1',{method:'POST',headers:{'Authorization':'Bearer '+secret,'Content-Type':'application/a2a+json','A2A-Version':'1.0',...opts.headers},body:opts.body??JSON.stringify({jsonrpc:'2.0',id:1,method:'GetTask',params:{id:'missing'}})});
const card=(o)=>({supportedInterfaces:[{url:o+'/api/a2a/v1',protocolBinding:'JSONRPC',protocolVersion:'1.0'}]});
const version=v=>v==='1.0'||v==='1.0.1';
test('creation persists across adapter instances and never executes a task',()=>{const {a,storage}=fixture();const t=a.createTask(input());assert.equal(t.status,'queued');assert.equal(t.result,undefined);assert.deepEqual(makeTaskDependencies(storage,'staging-a').getTask(t.id),t);});
test('exact replay returns original task and changed payload fails',()=>{const {a}=fixture();const t=a.createTask(input());assert.equal(a.createTask(input()).id,t.id);assert.throws(()=>a.createTask(input('key-1','different')),{name:'A2AIdempotencyConflictError'});assert.equal(a.listTasks({pageSize:10}).totalSize,1);});
test('requester isolation protects lookup, replay, listing and cancellation',()=>{const {a,b}=fixture();const t=a.createTask(input());assert.equal(b.getTask(t.id),null);assert.equal(b.getTaskForIdempotencyKey('key-1','staging-a'),null);assert.equal(b.cancelTask(t.id,'staging-b'),null);assert.equal(b.listTasks({pageSize:10}).totalSize,0);assert.throws(()=>b.createTask(input()));assert.notEqual(b.createTask(input('key-1','synthetic task','staging-b')).id,t.id);});
test('cancellation is durable and only one call transitions the task',()=>{const {a,storage}=fixture();const t=a.createTask(input());const winner=a.cancelTask(t.id,'staging-a');assert.equal(winner.task.status,'canceled');assert.equal(winner.transitioned,true);assert.deepEqual(makeTaskDependencies(storage,'staging-a').cancelTask(t.id,'staging-a'),{task:winner.task,transitioned:false});});
test('continuation only accepts owned root and retains context',()=>{const {a,b}=fixture();const t=a.createTask(input());const child=a.createTask({...input('key-2'),parentTaskId:t.id});assert.equal(child.parentTaskId,t.id);assert.throws(()=>b.createTask({...input('key-3','x','staging-b'),parentTaskId:t.id}));assert.equal(a.listTasks({pageSize:10,contextId:t.id}).totalSize,2);});
test('pagination covers distinct tasks and rejects incompatible cursor',()=>{const {a}=fixture();for(let i=0;i<3;i++)a.createTask(input('k'+i));const p=a.listTasks({pageSize:2});const q=a.listTasks({pageSize:2,pageToken:p.nextPageToken});assert.equal(p.totalSize,3);assert.equal(q.tasks.length,1);assert.equal(q.nextPageToken,'');assert.equal(new Set([...p.tasks,...q.tasks].map(t=>t.id)).size,3);assert.throws(()=>a.listTasks({pageSize:2,pageToken:p.nextPageToken,statuses:['canceled']}),{name:'A2AInvalidPageTokenError'});assert.throws(()=>a.listTasks({pageSize:2,pageToken:'forged'}),{name:'A2AInvalidPageTokenError'});});
test('status filtering and timestamp filtering',()=>{const {a}=fixture();const t=a.createTask(input());a.cancelTask(t.id,'staging-a');assert.equal(a.listTasks({pageSize:10,statuses:['queued']}).totalSize,0);assert.equal(a.listTasks({pageSize:10,statuses:['canceled']}).totalSize,1);assert.equal(a.listTasks({pageSize:10,statusTimestampAfter:'2099-01-01T00:00:00Z'}).totalSize,0);});
test('storage size and task count are bounded',()=>{const {storage}=fixture();const a=makeTaskDependencies(storage,'staging-a',2);assert.throws(()=>a.createTask(input('large','x'.repeat(70000))));a.createTask(input('1'));a.createTask(input('2'));assert.throws(()=>a.createTask(input('3')));assert.equal(a.createTask(input('1')).status,'queued');});
test('public discovery and wrong host fail closed; no task binding accessed',async()=>{const f=makeIngress(card,version);assert.equal((await f(new Request(origin+'/.well-known/agent-card.json'),env)).status,200);assert.equal((await f(new Request(origin+'/.well-known/agent-card.json',{method:'HEAD'}),env)).status,200);assert.equal((await f(new Request('https://glorifier.pages.dev/.well-known/agent-card.json'),env)).status,404);assert.equal((await f(rpc(),{...env,STAGING_ORIGIN:'https://glorifier.pages.dev'})).status,503);});
test('auth rejects missing, malformed, incorrect and absent configured secret before storage',async()=>{const f=makeIngress(card,version);for(const Authorization of ['', 'Basic x','Bearer wrong','Bearer '+'b'.repeat(43),'Bearer '+secret+' extra'])assert.equal((await f(rpc({headers:{Authorization}}),env)).status,401);assert.equal((await f(rpc(),{STAGING_ORIGIN:origin})).status,503);});
test('media, version, size and malformed JSON fail closed',async()=>{const f=makeIngress(card,version);assert.equal((await f(rpc({headers:{'Content-Type':'text/plain'}}),env)).status,415);assert.equal((await f(rpc({headers:{'A2A-Version':'0.3'}}),env)).status,400);assert.equal((await f(rpc({body:'x'.repeat(65537)}),env)).status,413);assert.equal((await f(rpc({body:'{'}),env)).status,400);});
test('only validated request reaches dedicated object; object reauthenticates',async()=>{const {storage}=fixture();let calls=0;const handler=makeObjectHandler(storage,env,version,(deps)=>async payload=>{calls++;const t=deps.createTask(input('test','synthetic task','a2a-staging-tck'));return {jsonrpc:'2.0',id:payload.id,result:{task:t}};});const binding={idFromName:n=>n,get:()=>({fetch:handler})};const f=makeIngress(card,version);const res=await f(rpc(),{...env,A2A_STAGING_TASKS:binding});assert.equal(res.status,200);assert.equal((await res.json()).result.task.status,'queued');assert.equal(calls,1);assert.equal((await handler(rpc({headers:{Authorization:'Bearer wrong'}}))).status,401);assert.equal(calls,1);});

test('file-backed SQLite retains cancellation and replay after closing and reopening',()=>{const dir=mkdtempSync(join(tmpdir(),'a2a-stage-'));try{const path=join(dir,'task.sqlite');let f=dbFixture(path);initStore(f.storage);let a=makeTaskDependencies(f.storage,'staging-a');const t=a.createTask(input());a.cancelTask(t.id,'staging-a');f.db.close();f=dbFixture(path);initStore(f.storage);a=makeTaskDependencies(f.storage,'staging-a');assert.equal(a.getTask(t.id).status,'canceled');assert.equal(a.createTask(input()).id,t.id);f.db.close();}finally{rmSync(dir,{recursive:true,force:true});}});

test('failed database insert does not leave a replay or partial task',()=>{const {a,db}=fixture();db.exec("CREATE TRIGGER reject_task BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'test failure'); END");assert.throws(()=>a.createTask(input()));assert.equal(a.listTasks({pageSize:10}).totalSize,0);assert.equal(a.getTaskForIdempotencyKey('key-1','staging-a'),null);db.exec('DROP TRIGGER reject_task');assert.equal(a.createTask(input()).status,'queued');});
test('staging config has exactly one isolated binding and no production services, databases, inference or cron',()=>{const config=JSON.parse(readFileSync(new URL('../../wrangler.a2a-staging.jsonc',import.meta.url),'utf8'));assert.equal(config.name,'glorifier-a2a-staging');assert.equal(config.main,'src/staging/a2a-staging-worker.mjs');assert.deepEqual(Object.keys(config.vars),['STAGING_ORIGIN']);assert.equal(config.vars.STAGING_ORIGIN,origin);assert.deepEqual(config.durable_objects.bindings,[{name:'A2A_STAGING_TASKS',class_name:'A2AStagingTasks'}]);assert.deepEqual(config.migrations,[{tag:'v1',new_sqlite_classes:['A2AStagingTasks']}]);assert.equal(config.preview_urls,false);for(const k of ['services','hyperdrive','d1_databases','ai','assets','triggers','kv_namespaces','r2_buckets','queues','workflows','vectorize','analytics_engine_datasets','secrets'])assert.equal(Object.hasOwn(config,k),false,k);});

test('canonical replay uses an explicit code-unit comparator and preserves distinct Unicode keys',()=>{const {a}=fixture();const originalSort=Array.prototype.sort;Array.prototype.sort=function(compare){assert.equal(typeof compare,'function','canonical ordering must use an explicit comparator');return originalSort.call(this,compare);};try{const v={...input(),input:{data:{'é':1,'e\u0301':2,Z:3,a:4}}};const t=a.createTask(v);assert.equal(a.createTask({...v,input:{data:{a:4,Z:3,'e\u0301':2,'é':1}}}).id,t.id);assert.throws(()=>a.createTask({...v,input:{data:{a:4,Z:3,'e\u0301':1,'é':2}}}),{name:'A2AIdempotencyConflictError'});}finally{Array.prototype.sort=originalSort;}});
test('one requester filling its quota does not block another',()=>{const {storage}=fixture();const a=makeTaskDependencies(storage,'staging-a',1),b=makeTaskDependencies(storage,'staging-b',1);a.createTask(input('one'));assert.throws(()=>a.createTask(input('two')));const t=b.createTask(input('one','other','staging-b'));assert.equal(b.getTask(t.id).id,t.id);assert.throws(()=>b.createTask(input('two','other','staging-b')));});
test('distinct staging credentials remain isolated even in a shared object; duplicate credentials fail closed',async()=>{const {storage}=fixture();const other='b'.repeat(43);const e={...env,STAGING_VERIFIER_BEARER_TOKEN:other};const h=makeObjectHandler(storage,e,version,deps=>async payload=>{const task=deps.createTask(input('shared','synthetic',deps.requesterAgentId));return {id:payload.id,result:{task,visible:deps.listTasks({pageSize:10}).totalSize,foreign:deps.getTask(payload.params.id)}};});const f=makeIngress(card,version);const binding={idFromName:n=>n,get:()=>({fetch:h})};const bound={...e,A2A_STAGING_TASKS:binding};const first=await (await f(rpc(),bound)).json();const second=await (await f(rpc({headers:{Authorization:'Bearer '+other},body:JSON.stringify({id:2,params:{id:first.result.task.id}})}),bound)).json();assert.notEqual(first.result.task.requesterAgentId,second.result.task.requesterAgentId);assert.equal(second.result.visible,1);assert.equal(second.result.foreign,null);assert.equal((await f(rpc(),{...bound,STAGING_VERIFIER_BEARER_TOKEN:secret})).status,503);assert.equal((await f(rpc(),{...bound,STAGING_VERIFIER_BEARER_TOKEN:'bad'})).status,503);});

test('filtered pagination advances after a canceled cursor anchor and still rejects cross-requester anchors',()=>{const {a,b}=fixture();for(let i=0;i<3;i++)a.createTask(input('cursor-'+i));const expected=a.listTasks({pageSize:10,statuses:['queued']}).tasks.slice(1).map(t=>t.id);const first=a.listTasks({pageSize:1,statuses:['queued']});const anchor=first.tasks[0].id;a.cancelTask(anchor,'staging-a');const next=a.listTasks({pageSize:10,statuses:['queued'],pageToken:first.nextPageToken});assert.deepEqual(next.tasks.map(t=>t.id),expected);assert.equal(next.nextPageToken,'');b.createTask(input('foreign','synthetic task','staging-b'));b.createTask(input('foreign-2','synthetic task','staging-b'));const foreignToken=b.listTasks({pageSize:1,statuses:['queued']}).nextPageToken;assert.ok(foreignToken);assert.throws(()=>a.listTasks({pageSize:10,statuses:['queued'],pageToken:foreignToken}),{name:'A2AInvalidPageTokenError'});});
test('timestamp filter includes the exact returned status timestamp',()=>{const {a}=fixture();const task=a.createTask(input());const list=a.listTasks({pageSize:10,statusTimestampAfter:task.updatedAt});assert.deepEqual(list.tasks.map(t=>t.id),[task.id]);});

// Include the protocol regressions in the existing staging CI entrypoint.
import "./a2a-staging-protocol.test.mjs";
import "./a2a-staging-lifecycle.test.mjs";

// Use the real shared JSON-RPC handler with the isolated SQLite staging store.
import {createA2AJsonRpcHandler,isCompatibleA2AProtocolVersion} from '../lib/a2a-v1.ts';
const artifactOperation='glorifier.staging.render-artifact';
const artifactMessage=(messageId,format,value)=>({message:{role:'ROLE_USER',messageId,parts:[{data:{operation:artifactOperation,format,value},mediaType:'application/json'}]}});
function artifactFixture(){
  const {db,storage}=fixture();
  const handler=makeObjectHandler(storage,env,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
  return {db,call:async(method,params,headers={})=>{
    const response=await handler(rpc({headers,body:JSON.stringify({jsonrpc:'2.0',id:'artifact-test',method,params})}));
    return {status:response.status,body:await response.json()};
  }};
}
test('explicit local rendering completes with genuine text, structured data and UTF-8 binary artifacts',async()=>{
  const f=artifactFixture();try{
    for(const [format,value,expected] of [
      ['text','A real output',{text:'A real output',mediaType:'text/plain'}],
      ['data',{z:2,a:[true,null]},{data:{a:[true,null],z:2},mediaType:'application/json'}],
      ['raw','Lao ສະບາຍດີ',{raw:Buffer.from('Lao ສະບາຍດີ','utf8').toString('base64'),mediaType:'application/octet-stream'}]
    ]){
      const request=artifactMessage('render-'+format,format,value);
      const {body}=await f.call('SendMessage',request);const task=body.result?.task;
      if (!task) throw new Error('SendMessage did not return an artifact task');
      assert.equal(task.status.state,'TASK_STATE_COMPLETED');
      assert.deepEqual(task.artifacts[0].parts,[expected]);
      assert.equal((await f.call('GetTask',{id:task.id})).body.result.artifacts[0].artifactId,task.artifacts[0].artifactId);
      assert.deepEqual((await f.call('SendMessage',request)).body.result.task,task);
      const changed=artifactMessage('render-'+format,format,format==='data'?{changed:1}:'changed');
      assert.equal((await f.call('SendMessage',changed)).body.error.code,-32602);
      assert.equal((await f.call('CancelTask',{id:task.id})).body.error.code,-32002);
    }
    const withArtifacts=(await f.call('ListTasks',{status:'TASK_STATE_COMPLETED',includeArtifacts:true})).body.result;
    assert.equal(withArtifacts.totalSize,3);assert.ok(withArtifacts.tasks.every(t=>t.artifacts.length===1));
    const withoutArtifacts=(await f.call('ListTasks',{status:'TASK_STATE_COMPLETED',includeArtifacts:false})).body.result;
    assert.ok(withoutArtifacts.tasks.every(t=>!Object.hasOwn(t,'artifacts')));
  }finally{f.db.close();}
});
test('ordinary intake stays queued, malformed render commands do not create tasks, auth still precedes rendering',async()=>{
  const f=artifactFixture();try{
    const queued=(await f.call('SendMessage',{configuration:{returnImmediately:true},message:{role:'ROLE_USER',messageId:'ordinary',parts:[{text:'Please review this task'}]}})).body.result.task;
    assert.equal(queued.status.state,'TASK_STATE_SUBMITTED');assert.deepEqual(queued.artifacts,[]);
    for(const params of [artifactMessage('bad-type','raw',{no:'string'}),artifactMessage('bad-format','url','https://example.invalid/file'),artifactMessage('too-long','text','x'.repeat(17000))]){
      assert.equal((await f.call('SendMessage',params)).body.error.code,-32602);
    }
    const denied=await f.call('SendMessage',artifactMessage('unauthorized','text','no'),{Authorization:'Bearer wrong'});assert.equal(denied.status,401);
    assert.equal((await f.call('ListTasks',{})).body.result.totalSize,1);
  }finally{f.db.close();}
});

test('rendered artifact is durable after reopening SQLite and cannot be retrieved by a different staging credential',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'a2a-artifact-'));let db;
  try{
    const path=join(dir,'task.sqlite');let f=dbFixture(path);db=f.db;
    const verifier='b'.repeat(43), scopedEnv={...env,STAGING_VERIFIER_BEARER_TOKEN:verifier};
    let handler=makeObjectHandler(f.storage,scopedEnv,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
    const call=async(method,params,credential=secret)=>{
      const response=await handler(rpc({headers:{Authorization:'Bearer '+credential},body:JSON.stringify({jsonrpc:'2.0',id:'artifact-isolation',method,params})}));return response.json();
    };
    const request=artifactMessage('durable','raw','bounded bytes');
    const original=(await call('SendMessage',request)).result.task;
    db.close();db=undefined;f=dbFixture(path);db=f.db;
    handler=makeObjectHandler(f.storage,scopedEnv,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
    assert.deepEqual((await call('GetTask',{id:original.id})).result,original);
    assert.deepEqual((await call('SendMessage',request)).result.task,original);
    assert.equal((await call('GetTask',{id:original.id},verifier)).error.code,-32001);
    assert.equal((await call('ListTasks',{includeArtifacts:true},verifier)).result.totalSize,0);
    const different=(await call('SendMessage',request,verifier)).result.task;
    assert.notEqual(different.id,original.id);
  }finally{db?.close();rmSync(dir,{recursive:true,force:true});}
});

test('escaped artifact data respects the output byte limit without relaxing ordinary message limits',async()=>{
  const f=artifactFixture();try{
    const value='\n'.repeat(16384);
    assert.ok(JSON.stringify(artifactMessage('escaped','text',value)).length>20000);
    for(const format of ['text','raw']){
      const request=artifactMessage('escaped-'+format,format,value);
      const response=await f.call('SendMessage',request);
      const task=response.body.result?.task;
      if(!task)throw Error('Expected a completed escaped artifact');
      assert.equal(task.status.state,'TASK_STATE_COMPLETED');
      assert.deepEqual(task.artifacts[0].parts,[format==='text'?{text:value,mediaType:'text/plain'}:{raw:Buffer.from(value).toString('base64'),mediaType:'application/octet-stream'}]);
      assert.deepEqual((await f.call('SendMessage',request)).body.result.task,task);
      assert.equal((await f.call('SendMessage',artifactMessage('escaped-'+format,format,'x'+value.slice(1)))).body.error.code,-32602);
    }
    const ordinary={message:{role:'ROLE_USER',messageId:'oversized-ordinary',parts:[{data:{value}}]}};
    assert.equal((await f.call('SendMessage',ordinary)).body.error.code,-32602);
    assert.equal((await f.call('SendMessage',artifactMessage('over-output','text','\n'.repeat(16385)))).body.error.code,-32602);
    assert.equal((await f.call('ListTasks',{})).body.result.totalSize,2);
  }finally{f.db.close();}
});

const directMessage=(messageId,value)=>({message:{role:'ROLE_USER',messageId,parts:[{data:{operation:'glorifier.staging.respond-message',value},mediaType:'application/json'}]}});
test('explicit direct message returns a stable agent Message without creating a Task',async()=>{
  const f=artifactFixture();try{
    const request=directMessage('direct-1','actual response');
    const response=(await f.call('SendMessage',request)).body.result;
    if (!response || !response.message) throw new Error('SendMessage did not return a direct message');
    assert.equal(response.message.role,'ROLE_AGENT');
    assert.ok(response.message.messageId);
    assert.deepEqual(response.message.parts,[{text:'actual response',mediaType:'text/plain'}]);
    assert.equal(Object.hasOwn(response,'task'),false);
    assert.deepEqual((await f.call('SendMessage',request)).body.result,response);
    assert.equal((await f.call('SendMessage',directMessage('direct-1','changed'))).body.error.code,-32602);
    assert.equal((await f.call('SendMessage',artifactMessage('direct-1','text','collision'))).body.error.code,-32602);
    assert.equal((await f.call('ListTasks',{})).body.result.totalSize,0);
  }finally{f.db.close();}
});
test('direct response preserves requester isolation and replay across storage reopen',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'a2a-direct-'));let db;
  try{
    const path=join(dir,'task.sqlite');let f=dbFixture(path);db=f.db;
    const verifier='b'.repeat(43),scopedEnv={...env,STAGING_VERIFIER_BEARER_TOKEN:verifier};
    let h=makeObjectHandler(f.storage,scopedEnv,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
    const call=async(params,token=secret)=>(await h(rpc({headers:{Authorization:'Bearer '+token},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'SendMessage',params})}))).json();
    const request=directMessage('durable-direct','actual text');
    const first=(await call(request)).result;
    if (!first || !first.message) throw new Error('Missing original direct message');
    assert.ok(first.message.messageId);
    db.close();db=undefined;f=dbFixture(path);db=f.db;
    h=makeObjectHandler(f.storage,scopedEnv,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
    assert.deepEqual((await call(request)).result,first);
    const other=(await call(directMessage('durable-direct','different principal'),verifier)).result;
    if (!other || !other.message) throw new Error('Missing isolated direct message');
    assert.notEqual(other.message.messageId,first.message.messageId);
    assert.equal(other.message.parts[0].text,'different principal');
  }finally{db?.close();rmSync(dir,{recursive:true,force:true});}
});
test('direct commands reject malformed, context-bound, and oversized input without writing receipts',async()=>{
  const f=artifactFixture();try{
    const ordinary=(await f.call('SendMessage',{message:{role:'ROLE_USER',messageId:'task-first',parts:[{text:'queued'}]}})).body.result.task;
    assert.equal((await f.call('SendMessage',directMessage('task-first','collision'))).body.error.code,-32602);
    if (!ordinary) throw new Error('Missing ordinary task');
    const bound=directMessage('bound','text');bound.message.taskId=ordinary.id;
    for(const request of [bound,directMessage('invalid',42),directMessage('oversize','x'.repeat(16385))]){
      assert.equal((await f.call('SendMessage',request)).body.error.code,-32602);
    }
    assert.equal((await f.call('ListTasks',{})).body.result.totalSize,1);
    assert.equal((await f.call('SendMessage',directMessage('invalid','valid now'))).body.result.message.parts[0].text,'valid now');
  }finally{f.db.close();}
});
test('direct responses and tasks share the existing requester quota',()=>{
  const {storage,db}=fixture();try{
    const a=makeTaskDependencies(storage,'staging-a',2),b=makeTaskDependencies(storage,'staging-b',2);
    const direct={...input('direct'),input:{messageId:'direct',parts:[{data:{operation:'glorifier.staging.respond-message',value:'hello'}}]}};
    const message=a.createDirectMessage(direct);assert.equal(message.role,'ROLE_AGENT');
    a.createTask(input('task'));
    assert.throws(()=>a.createTask(input('over')));
    assert.throws(()=>a.createDirectMessage({...direct,idempotencyKey:'over',input:{...direct.input,messageId:'over'}}));
    assert.deepEqual(a.createDirectMessage(direct),message);
    assert.notEqual(b.createDirectMessage({...direct,requesterAgentId:'staging-b'}).messageId,message.messageId);
  }finally{db.close();}
});

test('historical direct-marker tasks replay exactly across staging upgrade without creating replies',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'a2a-legacy-direct-'));let db;
  try{
    const path=join(dir,'tasks.sqlite');let f=dbFixture(path);db=f.db;initStore(f.storage);
    // Before direct replies existed, the shared parser serialized these data parts
    // into the task objective and stored them as ordinary tasks.
    const legacy=createA2AJsonRpcHandler({...makeTaskDependencies(f.storage,'a2a-staging-tck'),describeSingleDataPart:undefined,createDirectMessage:undefined});
    const send=params=>({jsonrpc:'2.0',id:1,method:'SendMessage',params});
    const request=directMessage('historical-direct','old task');
    const original=(await legacy(send(request))).result;
    if(!original||!original.task)throw Error('Missing historical task');
    const bound=directMessage('historical-bound','old continuation');bound.message.taskId=original.task.id;
    const child=(await legacy(send(bound))).result;
    if(!child||!child.task)throw Error('Missing historical continuation');
    const malformed=directMessage('historical-malformed',42);
    const priorMalformed=(await legacy(send(malformed))).result;
    if(!priorMalformed||!priorMalformed.task)throw Error('Missing historical data task');
    db.close();db=undefined;f=dbFixture(path);db=f.db;
    const verifier='b'.repeat(43),scopedEnv={...env,STAGING_VERIFIER_BEARER_TOKEN:verifier};
    const handler=makeObjectHandler(f.storage,scopedEnv,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
    const call=async(params,token=secret)=>(await handler(rpc({headers:{Authorization:'Bearer '+token},body:JSON.stringify(send(params))}))).json();
    assert.deepEqual((await call(request)).result,original);
    assert.deepEqual((await call(bound)).result,child);
    assert.deepEqual((await call(malformed)).result,priorMalformed);
    assert.equal((await call(directMessage('historical-direct','changed'))).error.code,-32602);
    assert.equal((await call(directMessage('historical-malformed',43))).error.code,-32602);
    const other=(await call(request,verifier)).result;
    if(!other||!other.message)throw Error('Missing independent reply');
    assert.equal(other.message.role,'ROLE_AGENT');
    const fresh=(await call(directMessage('fresh-direct','new reply'))).result;
    if(!fresh||!fresh.message)throw Error('Missing new reply');
    assert.equal(fresh.message.parts[0].text,'new reply');
    assert.equal(makeTaskDependencies(f.storage,'a2a-staging-tck').listTasks({pageSize:10}).totalSize,3);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM direct_messages WHERE requester=?').get('a2a-staging-tck').n,1);
  }finally{db?.close();rmSync(dir,{recursive:true,force:true});}
});


test('file URL artifacts are real bounded requester-authenticated downloads across ingress and object',async()=>{
  const {db,storage}=fixture();try{
    const verifier='b'.repeat(43),e={...env,STAGING_VERIFIER_BEARER_TOKEN:verifier};
    const object=makeObjectHandler(storage,e,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
    const ingress=makeIngress(card,isCompatibleA2AProtocolVersion);
    const bound={...e,A2A_STAGING_TASKS:{idFromName:n=>n,get:()=>({fetch:object})}};
    const call=async(method,params)=>(await ingress(rpc({body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),bound)).json();
    const value='Actual file bytes: ສະບາຍດີ',request=artifactMessage('url-file','file-url',value);
    const task=(await call('SendMessage',request)).result?.task;
    if(!task)throw Error('Missing file artifact task');
    assert.equal(task.status.state,'TASK_STATE_COMPLETED');
    const part=task.artifacts[0].parts[0];
    assert.deepEqual(part,{url:origin+'/api/a2a/v1/artifacts/'+task.id,mediaType:'application/octet-stream'});
    assert.deepEqual((await call('SendMessage',request)).result.task,task);
    assert.deepEqual((await call('GetTask',{id:task.id})).result.artifacts,task.artifacts);
    assert.deepEqual((await call('ListTasks',{includeArtifacts:true})).result.tasks[0].artifacts,task.artifacts);
    const get=(url=part.url,token=secret,method='GET')=>ingress(new Request(url,{method,headers:{Authorization:'Bearer '+token}}),bound);
    const download=await get();assert.equal(download.status,200);assert.equal(download.headers.get('content-type'),'application/octet-stream');
    assert.equal(download.headers.get('cache-control'),'no-store');assert.equal(download.headers.get('content-disposition'),'attachment');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()),Buffer.from(value));
    const head=await get(part.url,secret,'HEAD');assert.equal(head.status,200);assert.equal(head.headers.get('content-length'),String(Buffer.byteLength(value)));assert.equal(await head.text(),'');
    assert.equal((await get(part.url,verifier)).status,404);assert.equal((await get(part.url,'wrong')).status,401);
    assert.equal((await object(new Request(part.url,{headers:{Authorization:'Bearer '+verifier}}))).status,404);
    assert.equal((await get(part.url+'?x=1')).status,404);assert.equal((await get(part.url,secret,'POST')).status,405);
    const ordinary=(await call('SendMessage',{message:{role:'ROLE_USER',messageId:'ordinary-url',parts:[{text:'queued'}]}})).result.task;
    if(!ordinary)throw Error('Missing ordinary task');
    assert.equal((await get(origin+'/api/a2a/v1/artifacts/'+ordinary.id)).status,404);
    assert.equal((await call('SendMessage',artifactMessage('url-too-large','file-url','x'.repeat(16385)))).error.code,-32602);
    assert.equal((await call('SendMessage',artifactMessage('url-file','file-url','changed'))).error.code,-32602);
  }finally{db.close();}
});

test('status-time ordering is global across pages, deterministic for ties, and requester scoped',t=>{
  const {a,b,db}=fixture();t.after(()=>db.close());
  const owned=[a.createTask(input('time-a')),a.createTask(input('time-b')),a.createTask(input('time-c'))].sort((x,y)=>x.id<y.id?-1:x.id>y.id?1:0);
  const foreign=b.createTask(input('time-foreign','foreign','staging-b'));
  const write=(task,updatedAt)=>db.prepare('UPDATE tasks SET task_json=? WHERE id=?').run(JSON.stringify({...task,updatedAt}),task.id);
  write(owned[0],'2026-01-01T00:00:00.000Z');
  write(owned[1],'2026-01-02T00:00:00.000Z');
  write(owned[2],'2026-01-02T00:00:00.000Z');
  write(foreign,'2026-01-03T00:00:00.000Z');
  const p=a.listTasks({pageSize:1});
  assert.deepEqual(p.tasks.map(x=>x.id),[owned[2].id]);assert.equal(p.totalSize,3);
  const q=a.listTasks({pageSize:1,pageToken:p.nextPageToken});
  assert.deepEqual(q.tasks.map(x=>x.id),[owned[1].id]);
  const r=a.listTasks({pageSize:1,pageToken:q.nextPageToken});
  assert.deepEqual(r.tasks.map(x=>x.id),[owned[0].id]);assert.equal(r.nextPageToken,'');
  for(const invalid of [JSON.stringify({scope:'legacy',after:owned[1].id}),JSON.stringify({v:2,after:owned[1].id,afterTime:0}),p.nextPageToken+'0',foreign.id])assert.throws(()=>a.listTasks({pageSize:1,pageToken:invalid}),{name:'A2AInvalidPageTokenError'});
  assert.throws(()=>b.listTasks({pageSize:1,pageToken:p.nextPageToken}),{name:'A2AInvalidPageTokenError'});
});

test('snapshot preserves unseen tasks across status updates and excludes newly created tasks',t=>{
  const {a,db}=fixture();t.after(()=>db.close());
  const owned=[a.createTask(input('snapshot-a')),a.createTask(input('snapshot-b')),a.createTask(input('snapshot-c'))];
  owned.forEach((task,i)=>db.prepare('UPDATE tasks SET task_json=? WHERE id=?').run(JSON.stringify({...task,updatedAt:new Date(Date.UTC(2026,0,3-i)).toISOString()}),task.id));
  const p=a.listTasks({pageSize:1});assert.equal(p.tasks[0].id,owned[0].id);
  a.cancelTask(owned[1].id,'staging-a');a.createTask(input('snapshot-new'));
  const q=a.listTasks({pageSize:2,pageToken:p.nextPageToken});
  assert.deepEqual(q.tasks.map(x=>x.id),owned.slice(1).map(x=>x.id));
  assert.equal(q.tasks[0].status,'canceled');assert.equal(q.totalSize,3);assert.equal(q.nextPageToken,'');
});
test('cursor lookup storage failure propagates without becoming an invalid token',t=>{
  const {a,db,storage}=fixture();t.after(()=>db.close());
  a.createTask(input('db-a'));a.createTask(input('db-b'));
  const p=a.listTasks({pageSize:1});
  const broken={...storage,sql:{exec(q,...args){if(q.includes('FROM page_cursors WHERE token='))throw Error('DB unavailable');return storage.sql.exec(q,...args);}}};
  assert.throws(()=>makeTaskDependencies(broken,'staging-a').listTasks({pageSize:1,pageToken:p.nextPageToken}),{message:'DB unavailable'});
});
test('snapshot cursor retention is bounded per requester and expiration is enforced',t=>{
  const {a,b,db,storage}=fixture();t.after(()=>db.close());
  a.createTask(input('bound-a'));a.createTask(input('bound-b'));
  b.createTask(input('bound-a','other','staging-b'));b.createTask(input('bound-b','other','staging-b'));
  const foreign=b.listTasks({pageSize:1}).nextPageToken;
  const oldest=a.listTasks({pageSize:1}).nextPageToken;
  for(let i=0;i<65;i++)a.listTasks({pageSize:1});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM page_cursors WHERE requester=?').get('staging-a').n,64);
  assert.throws(()=>a.listTasks({pageSize:1,pageToken:oldest}),{name:'A2AInvalidPageTokenError'});
  assert.equal(makeTaskDependencies(storage,'staging-b').listTasks({pageSize:1,pageToken:foreign}).tasks.length,1);
  const token=a.listTasks({pageSize:1}).nextPageToken;
  db.prepare('UPDATE page_cursors SET expires_at=0 WHERE token=?').run(token);
  assert.throws(()=>a.listTasks({pageSize:1,pageToken:token}),{name:'A2AInvalidPageTokenError'});
});

test('final serialized UTF-8 artifact record accepts the exact limit and rejects overflow atomically',t=>{
  const {a,db}=fixture();t.after(()=>db.close());
  const base={...input('material',''),input:{messageId:'material',parts:[{data:{operation:artifactOperation,format:'raw',value:'a'.repeat(16000)}}]}};
  const sample=a.createTask({...base,objective:'sample'});
  const objectiveBytes=65536-(Buffer.byteLength(JSON.stringify(sample))-Buffer.byteLength('sample'));
  const exact='é'.repeat(Math.floor(objectiveBytes/2))+'x'.repeat(objectiveBytes%2);
  assert.throws(()=>a.createTask({...base,idempotencyKey:'other',objective:exact+'é'}),{message:'Staging task too large'});
  assert.equal(a.getTaskForIdempotencyKey('other','staging-a'),null);
  const accepted=a.createTask({...base,idempotencyKey:'other',objective:exact});
  const {length}=db.prepare('SELECT length(CAST(task_json AS BLOB)) AS length FROM tasks WHERE id=?').get(accepted.id);
  assert.equal(length,65536);
});

test('page inventory returns metadata only and hydrates at most one authorized page',t=>{
  const {a,b,db,storage}=fixture();t.after(()=>db.close());
  for(let i=0;i<105;i++)a.createTask(input('large-page-'+i));
  b.createTask(input('foreign-page','other','staging-b'));
  const reads=[];
  const traced={...storage,sql:{exec(q,...args){
    const result=storage.sql.exec(q,...args);
    return {toArray(){const resultRows=result.toArray();if(q.includes('FROM tasks WHERE requester='))reads.push({q,args,rows:resultRows});return resultRows;}};
  }}};
  const paged=makeTaskDependencies(traced,'staging-a');
  const first=paged.listTasks({pageSize:100});
  const second=paged.listTasks({pageSize:100,pageToken:first.nextPageToken});
  assert.deepEqual([first.totalSize,second.totalSize],[105,105]);
  assert.equal(new Set([...first.tasks,...second.tasks].map(task=>task.id)).size,105);
  assert.deepEqual(reads.map(({rows})=>rows.length),[105,100,105,5]);
  for(const index of [0,2]){
    assert.equal(reads[index].args[1],513);
    assert.equal(Object.hasOwn(reads[index].rows[0],'task_json'),false);
    assert.ok(reads[index].q.includes('SELECT id,list_metadata FROM tasks'));
    assert.ok(!reads[index].q.includes('json_extract'));
  }
  for(const index of [1,3]){
    assert.equal(reads[index].args[0],'staging-a');
    assert.equal(reads[index].args[2],100);
    assert.ok(reads[index].rows.every(row=>JSON.parse(row.task_json).requesterAgentId==='staging-a'));
  }
});

test('an incomplete page hydration fails closed and does not commit a cursor',t=>{
  const {a,db,storage}=fixture();t.after(()=>db.close());
  a.createTask(input('hydrate-a'));a.createTask(input('hydrate-b'));
  const incomplete={...storage,sql:{exec(q,...args){
    if(q.includes('SELECT id,task_json FROM tasks WHERE requester='))return {toArray:()=>[]};
    return storage.sql.exec(q,...args);
  }}};
  assert.throws(()=>makeTaskDependencies(incomplete,'staging-a').listTasks({pageSize:1}),
    {message:'Staging page hydration was incomplete'});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM page_cursors').get().n,0);
});


test('an in-place upgrade backfills only owned legacy metadata and honors an old writer after rollback',t=>{
  const {db,storage}=dbFixture();t.after(()=>db.close());
  db.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, requester TEXT NOT NULL, replay_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, task_json TEXT NOT NULL, UNIQUE(requester,replay_key))`);
  const archived=(id,requesterAgentId)=>({id,requesterAgentId,capability:'a2a-message-intake',objective:'archived task',
    status:'queued',updatedAt:'2026-12-02T00:00:00.000Z',parentTaskId:null});
  const legacy=archived('owned','staging-a'), foreign=archived('foreign','staging-b');
  const insert=db.prepare('INSERT INTO tasks (id,requester,replay_key,fingerprint,task_json) VALUES (?,?,?,?,?)');
  insert.run(legacy.id,legacy.requesterAgentId,'key-owned','legacy',JSON.stringify(legacy));
  insert.run(foreign.id,foreign.requesterAgentId,'key-foreign','legacy',JSON.stringify(foreign));
  initStore(storage);initStore(storage);
  const a=makeTaskDependencies(storage,'staging-a'), b=makeTaskDependencies(storage,'staging-b');
  assert.deepEqual(a.listTasks({pageSize:1,statuses:['queued']}).tasks,[legacy]);
  const row=id=>db.prepare('SELECT task_json,list_metadata FROM tasks WHERE id=?').get(id);
  assert.equal(row(legacy.id).task_json,JSON.stringify(legacy));
  assert.equal(typeof row(legacy.id).list_metadata,'string');
  assert.equal(row(foreign.id).list_metadata,null);
  const statusWrite={...legacy,status:'canceled',updatedAt:'2026-12-03T00:00:00.000Z'};
  db.prepare('UPDATE tasks SET task_json=? WHERE id=? AND requester=?').run(JSON.stringify(statusWrite),legacy.id,'staging-a');
  assert.equal(row(legacy.id).list_metadata,null);
  assert.equal(a.listTasks({pageSize:1,statuses:['queued']}).totalSize,0);
  assert.deepEqual(a.listTasks({pageSize:1,statuses:['canceled'],statusTimestampAfter:statusWrite.updatedAt}).tasks,[statusWrite]);
  assert.deepEqual(b.listTasks({pageSize:1}).tasks,[foreign]);
});

test('the largest admitted queued record still supports both local status transitions',t=>{
  const {a,db}=fixture();t.after(()=>db.close());
  const payload=(key,objective)=>({requesterAgentId:'staging-a',capability:'a2a-message-intake',idempotencyKey:key,objective});
  const small=a.createTask(payload('measure','x'));
  const fixedBytes=Buffer.byteLength(JSON.stringify(small))-1;
  const allowable=65536-fixedBytes-('canceled'.length-'queued'.length);
  const objective='é'.repeat(Math.floor(allowable/2))+'x'.repeat(allowable%2);
  const recordBytes=id=>db.prepare('SELECT length(CAST(task_json AS BLOB)) AS dataBytes FROM tasks WHERE id=?').get(id).dataBytes;
  assert.throws(()=>a.createTask(payload('too-long',objective+'x')),{message:'Staging task too large'});
  assert.equal(a.getTaskForIdempotencyKey('too-long','staging-a'),null);
  const first=a.createTask(payload('cancel',objective));
  assert.equal(recordBytes(first.id),65534);
  assert.equal(a.cancelTask(first.id,'staging-a').task.status,'canceled');
  assert.equal(recordBytes(first.id),65536);
  const second=a.createTask(payload('block',objective));
  assert.equal(a.createTask(payload('block',objective),{blocking:true}).status,'blocked');
  assert.equal(recordBytes(second.id),65535);
  assert.deepEqual(a.listTasks({pageSize:10,statuses:['blocked']}).tasks.map(task=>task.id),[second.id]);
});

test('file artifacts carry an explicit filename and media type without changing how downloads are served',async()=>{
  const f=artifactFixture();try{
    const named=(messageId,format,extra)=>({message:{role:'ROLE_USER',messageId,parts:[{data:{operation:artifactOperation,format,value:'named bytes',...extra},mediaType:'application/json'}]}});
    const raw=(await f.call('SendMessage',named('named-raw','raw',{filename:'output.txt',mediaType:'Text/Plain'}))).body.result.task;
    assert.equal(raw.status.state,'TASK_STATE_COMPLETED');
    assert.deepEqual(raw.artifacts[0].parts[0],{raw:Buffer.from('named bytes').toString('base64'),filename:'output.txt',mediaType:'text/plain'});
    const url=(await f.call('SendMessage',named('named-url','file-url',{filename:'report.csv',mediaType:'text/csv'}))).body.result.task;
    assert.deepEqual(url.artifacts[0].parts[0],{url:origin+'/api/a2a/v1/artifacts/'+url.id,filename:'report.csv',mediaType:'text/csv'});
    // Metadata is optional, and requests without it keep their exact earlier output.
    const plain=(await f.call('SendMessage',named('plain-raw','raw',{}))).body.result.task;
    assert.deepEqual(plain.artifacts[0].parts[0],{raw:Buffer.from('named bytes').toString('base64'),mediaType:'application/octet-stream'});
    // Replays must match exactly, including the new fields.
    assert.deepEqual((await f.call('SendMessage',named('named-raw','raw',{filename:'output.txt',mediaType:'Text/Plain'}))).body.result.task,raw);
    assert.equal((await f.call('SendMessage',named('named-raw','raw',{filename:'other.txt',mediaType:'Text/Plain'}))).body.error.code,-32602);
    for(const [id,format,extra] of [
      ['bad-name-slash','raw',{filename:'../etc/passwd'}],['bad-name-backslash','raw',{filename:'a\\b'}],
      ['bad-name-control','raw',{filename:'a\nb'}],['bad-name-dot','raw',{filename:'..'}],['bad-name-empty','raw',{filename:''}],
      ['bad-name-long','raw',{filename:'x'.repeat(256)}],['bad-name-type','raw',{filename:7}],
      ['bad-media','raw',{mediaType:'text/plain; charset=utf-8'}],['bad-media-shape','raw',{mediaType:'plain'}],
      ['bad-media-type','file-url',{mediaType:['text/plain']}],['text-with-name','text',{filename:'a.txt'}],
      ['data-with-media','data',{mediaType:'application/json'}],['unknown-field','raw',{filename:'a.txt',size:3}],
    ]){
      const response=await f.call('SendMessage',named(id,format,extra));
      assert.equal(response.body.error?.code,-32602,id);
    }
  }finally{f.db.close();}
});
