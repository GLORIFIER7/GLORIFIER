// Run from the full reviewed GLORIFIER repository with Node 24.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createA2AJsonRpcHandler, buildA2AAgentCard, isCompatibleA2AProtocolVersion } from '../lib/a2a-v1.ts';
import { makeIngress, makeObjectHandler, STAGING_ORIGIN } from './a2a-staging-core.mjs';

test('actual GLORIFIER A2A handler performs isolated authenticated intake, replay, list, get and cancel',async()=>{
  const db=new DatabaseSync(':memory:');
  const storage={sql:{exec(q,...args){return {toArray:()=>db.prepare(q).all(...args)};}},transactionSync(fn){db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
  const secret='a'.repeat(43);
  const env={STAGING_ORIGIN,STAGING_BEARER_TOKEN:secret};
  const handle=makeObjectHandler(storage,env,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
  const ingress=makeIngress(buildA2AAgentCard,isCompatibleA2AProtocolVersion);
  const binding={idFromName:n=>n,get:()=>({fetch:handle})};
  let id=0;
  async function call(method,params,token=secret){
    const response=await ingress(new Request(STAGING_ORIGIN+'/api/a2a/v1',{method:'POST',headers:{'Content-Type':'application/a2a+json','A2A-Version':'1.0',Authorization:'Bearer '+token},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})}),{...env,A2A_STAGING_TASKS:binding});
    return {status:response.status,body:await response.json()};
  }
  try{
    assert.equal((await call('ListTasks',{},'wrong')).status,401);
    const message={messageId:'synthetic-1',role:'ROLE_USER',parts:[{text:'Synthetic conformance task'}]};
    const sent=await call('SendMessage',{message,configuration:{returnImmediately:true}});assert.equal(sent.status,200);const task=sent.body.result.task;assert.equal(task.status.state,'TASK_STATE_SUBMITTED');assert.equal(task.artifacts.length,0);
    assert.equal((await call('SendMessage',{message,configuration:{returnImmediately:true}})).body.result.task.id,task.id);
    assert.equal((await call('SendMessage',{message:{...message,parts:[{text:'different'}]}})).body.error.code,-32602);
    assert.equal((await call('GetTask',{id:task.id})).body.result.id,task.id);
    assert.equal((await call('ListTasks',{pageSize:10})).body.result.totalSize,1);
    assert.equal((await call('CancelTask',{id:task.id})).body.result.status.state,'TASK_STATE_CANCELED');
    assert.equal((await call('GetTask',{id:task.id})).body.result.status.state,'TASK_STATE_CANCELED');
    assert.equal((await call('GetTask',{id:'unknown'})).body.error.code,-32001);
  }finally{db.close();}
});

import "./a2a-staging-history.test.mjs";

import "./a2a-staging-discovery-signing.test.mjs";
