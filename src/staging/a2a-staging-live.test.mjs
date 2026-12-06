import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { buildA2AAgentCard, createA2AJsonRpcHandler, isCompatibleA2AProtocolVersion } from '../lib/a2a-v1.ts';
import { makeIngress, makeObjectHandler, STAGING_ORIGIN } from './a2a-staging-core.mjs';
import { verifyStaging } from './a2a-staging-live.mjs';

// Ephemeral test-only values; never read or reuse live credentials.
const config = { host: new URL(STAGING_ORIGIN).hostname, bearer: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''), clientId: randomUUID(), clientSecret: randomUUID(), expectedVersion: '0.2.5-staging' };
function fixture(t, mutate = async response => response, verifierBearer) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = { sql: { exec(q, ...args) { return { toArray: () => db.prepare(q).all(...args) }; } }, transactionSync(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  } };
  const env = { STAGING_ORIGIN, STAGING_BEARER_TOKEN: config.bearer, ...(verifierBearer === undefined ? {} : {STAGING_VERIFIER_BEARER_TOKEN: verifierBearer}) };
  const object = makeObjectHandler(storage, env, isCompatibleA2AProtocolVersion, createA2AJsonRpcHandler);
  const ingress = makeIngress(origin => buildA2AAgentCard(origin, config.expectedVersion), isCompatibleA2AProtocolVersion);
  const calls = [];
  const fetcher = async (url, options) => {
    const request = new Request(url, options);
    calls.push(request.url);
    assert.equal(new URL(request.url).origin, STAGING_ORIGIN);
    assert.equal(request.headers.get('CF-Access-Client-Id'), config.clientId);
    assert.equal(request.headers.get('CF-Access-Client-Secret'), config.clientSecret);
    assert.equal(options.redirect, 'manual');
    const observed = request.clone();
    const response = await ingress(request, { ...env, A2A_STAGING_TASKS: { idFromName: name => name, get: () => ({ fetch: object }) } });
    return mutate(response, observed);
  };
  return { fetcher, calls, db };
}
test('independent checks exercise actual isolated RPC handler, SQLite and artifact download', async t => {
  const f = fixture(t);
  const result = await verifyStaging(config, f.fetcher);
  assert.equal(result.status, 'PASS');
  assert.equal(result.officialTck, 'NOT_EVALUATED');
  assert.equal(result.checks.length, 11);
  assert.ok(result.checks.includes('history-latest-suffix'));
  assert.ok(result.checks.includes('terminal-and-task-context-contract'));
  assert.equal(result.requests, 40);
  assert.equal(result.newReceipts, 10);
  assert.equal(result.requests, f.calls.length);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 9);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM direct_messages').get().n, 1);
  const fileTask = f.db.prepare("SELECT id FROM tasks WHERE json_extract(task_json,'$.result.stagingArtifact.localFile') IS NOT NULL").get();
  assert.ok(fileTask?.id);
  assert.equal(f.calls.filter(url => url === STAGING_ORIGIN + '/api/a2a/v1/artifacts/' + fileTask.id).length, 2);
  assert.ok(f.calls.every(url => !url.includes('/artifacts/artifact-')));
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE json_extract(task_json,'$.status')='queued'").get().n, 0);
});
test('invalid host, credential or version configuration fails before networking', async () => {
  for (const overrides of [{host:'example.invalid'}, {bearer:'wrong'}, {clientId:''}, {expectedVersion:'wrong'}, {clientId:true}, {clientSecret:['fixture']}, {bearer:[config.bearer]}]) {
    let calls = 0;
    await assert.rejects(verifyStaging({...config,...overrides}, async () => {calls++; throw Error('unexpected');}), /CONFIG_DENIED/);
    assert.equal(calls, 0);
  }
});
test('incorrect RPC error is a failed check, not a successful conformance result', async t => {
  const f = fixture(t, async (response, request) => {
    if (request.method !== 'POST' || response.status !== 200) return response;
    const body = await response.clone().json();
    if (body.error?.code === -32005) return Response.json({...body, error:{code:-32603,message:'wrong error'}});
    return response;
  });
  await assert.rejects(verifyStaging(config, f.fetcher), /MEDIA_ERROR/);
});
test('artifact URL outside the staging scope is never fetched', async t => {
  const f = fixture(t, async (response, request) => {
    if (request.method !== 'POST' || response.status !== 200) return response;
    const body = await response.clone().json();
    const part = body.result?.task?.artifacts?.[0]?.parts?.[0];
    if (part?.url) {part.url='https://example.invalid/steal';return Response.json(body);}
    return response;
  });
  await assert.rejects(verifyStaging(config, f.fetcher), /ARTIFACT_URL/);
  assert.ok(f.calls.every(url => new URL(url).origin === STAGING_ORIGIN));
});
test('redirect responses fail closed without following Location', async () => {
  let calls = 0;
  await assert.rejects(verifyStaging(config, async () => {calls++; return new Response(null,{status:302,headers:{Location:'https://example.invalid'}});}), /REDIRECT_DENIED/);
  assert.equal(calls, 1);
});

test('malformed artifact arrays and entries fail with a sanitized structure error', async t => {
  for (const artifacts of [null, [null], {0:{artifactId:'id',parts:[{text:'Independent text',mediaType:'text/plain'}]},length:1}, [{artifactId:'id',parts:[null]}]]) {
    const f = fixture(t, async (response, request) => {
      if (request.method !== 'POST' || response.status !== 200) return response;
      const body = await response.clone().json();
      if (body.result?.task?.artifacts?.length) {
        body.result.task.artifacts = artifacts;
        return Response.json(body);
      }
      return response;
    });
    await assert.rejects(verifyStaging(config, f.fetcher), {message:'ARTIFACT_STRUCTURE'});
  }
});
test('malformed direct message fails with a sanitized message error', async t => {
  const f = fixture(t, async (response, request) => {
    if (request.method !== 'POST' || response.status !== 200) return response;
    const body = await response.clone().json();
    if (body.result?.message) {
      body.result.message.parts = null;
      return Response.json(body);
    }
    return response;
  });
  await assert.rejects(verifyStaging(config, f.fetcher), {message:'DIRECT_MESSAGE'});
});

test('context inventory accepts either order and rejects duplicate or malformed task entries', async t => {
  const reversed = fixture(t, async (response, request) => {
    if (request.method !== 'POST' || response.status !== 200) return response;
    const body = await response.clone().json();
    if (body.result?.tasks?.length === 2) {
      body.result.tasks.reverse();
      return Response.json(body);
    }
    return response;
  });
  assert.equal((await verifyStaging(config, reversed.fetcher)).status, 'PASS');
  for (const malformed of [null, [null, null], 'invalid', 'duplicate']) {
    const f = fixture(t, async (response, request) => {
      if (request.method !== 'POST' || response.status !== 200) return response;
      const body = await response.clone().json();
      if (body.result?.tasks?.length === 2) {
        body.result.tasks = malformed === 'duplicate'
          ? [body.result.tasks[0], body.result.tasks[0]] : malformed;
        return Response.json(body);
      }
      return response;
    });
    await assert.rejects(verifyStaging(config, f.fetcher), {message:'CONTEXT_SCOPE'});
  }
});

const independentBearer = () => randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
test('two authenticated principals prove bilateral isolation using the real staging handler', async t => {
  const verifierBearer = independentBearer();
  const f = fixture(t, undefined, verifierBearer);
  const result = await verifyStaging({...config,verifierBearer}, f.fetcher);
  assert.equal(result.crossPrincipalIsolation, 'PASS');
  assert.equal(result.officialTck, 'NOT_EVALUATED');
  assert.equal(result.checks.includes('cross-principal-isolation'), true);
  assert.equal(result.newReceipts, 13);
  assert.equal(result.requests, 64);
  assert.equal(result.requests, f.calls.length);
  assert.ok(result.requests <= 64);
  assert.equal(f.db.prepare('SELECT COUNT(DISTINCT requester) AS n FROM tasks').get().n, 2);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 11);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM direct_messages').get().n, 2);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE json_extract(task_json,'$.status')='queued'").get().n, 0);
});
test('duplicate or invalid verifier credential fails before any request', async () => {
  for (const verifierBearer of [config.bearer, '', null, [independentBearer()]]) {
    let calls = 0;
    await assert.rejects(verifyStaging({...config,verifierBearer},async()=>{calls++;throw Error('unexpected request');}),{message:'VERIFIER_CONFIG_DENIED'});
    assert.equal(calls,0);
  }
});
test('an unauthorized cross-principal artifact disclosure fails the independent probe', async t => {
  const verifierBearer = independentBearer();
  let primaryArtifactUrl, injected=0;
  const f = fixture(t,async(response,request)=>{
    if(request.method!=='GET'||!request.url.includes('/artifacts/'))return response;
    const auth=request.headers.get('authorization');
    if(auth==='Bearer '+config.bearer&&primaryArtifactUrl===undefined)primaryArtifactUrl=request.url;
    if(auth==='Bearer '+verifierBearer&&request.url===primaryArtifactUrl){
      injected++;
      return new Response('unexpected disclosure',{status:200});
    }
    return response;
  },verifierBearer);
  await assert.rejects(verifyStaging({...config,verifierBearer},f.fetcher),{message:'FOREIGN_ARTIFACT'});
  assert.equal(injected,1,'the intended foreign artifact request must be mutated');
});


test('authentication checks reject incorrect 401 JSON-RPC envelopes',async t=>{
  for(const [method,label] of [['POST','AUTH_ERROR'],['GET','ARTIFACT_AUTH']]){
    for(const error of [{jsonrpc:'2.0',id:1,error:{code:-32600,message:'Authentication required'}},{jsonrpc:'2.0',id:null,error:{code:-32603,message:'wrong error'}},{jsonrpc:'2.0',id:null,result:{}}]){
      const f=fixture(t,async(response,request)=>request.method===method&&response.status===401?Response.json(error,{status:401}):response);
      await assert.rejects(verifyStaging(config,f.fetcher),{message:label});
    }
  }
});
test('artifact bytes with a wrong HTTP media type fail for each principal',async t=>{
  const verifierBearer=independentBearer();
  for(const [bearer,label] of [[config.bearer,'ARTIFACT_CONTENT_TYPE'],[verifierBearer,'VERIFIER_FILE_CONTENT_TYPE']]){
    const f=fixture(t,async(response,request)=>{
      if(request.method==='GET'&&request.url.includes('/artifacts/')&&response.status===200&&request.headers.get('authorization')==='Bearer '+bearer){
        return new Response(response.body,{status:200,headers:{'Content-Type':'text/plain'}});
      }
      return response;
    },verifierBearer);
    await assert.rejects(verifyStaging({...config,verifierBearer},f.fetcher),{message:label});
  }
});


test('authentication denials reject wrong and missing media types for both endpoints',async t=>{
  for(const [method,label] of [['POST','AUTH_ERROR'],['GET','ARTIFACT_AUTH']]){
    for(const type of ['text/plain',null]){
      let injected=0;
      const f=fixture(t,async(response,request)=>{
        if(request.method!==method||response.status!==401)return response;
        const headers=new Headers(response.headers);
        if(type===null)headers.delete('content-type');else headers.set('content-type',type);
        injected++;
        return new Response(await response.arrayBuffer(),{status:401,headers});
      });
      await assert.rejects(verifyStaging(config,f.fetcher),{message:label});
      assert.equal(injected,1,'the intended denial must be mutated');
    }
  }
});


test('ordinary JSON-RPC and discovery responses reject mislabeled media types', async t => {
  for (const [method,label] of [['GET','CARD_CONTENT_TYPE'],['POST','RPC_CONTENT_TYPE']]) {
    for (const type of ['text/plain',null]) {
      let injected=0;
      const f=fixture(t,async(response,request)=>{
        if(request.method!==method||response.status!==200||injected)return response;
        const headers=new Headers(response.headers);
        if(type===null)headers.delete('content-type');else headers.set('content-type',type);
        injected++;
        return new Response(await response.arrayBuffer(),{status:200,headers});
      });
      await assert.rejects(verifyStaging(config,f.fetcher),{message:label});
      assert.equal(injected,1);
    }
  }
});
test('expected error code alone does not establish a valid JSON-RPC error object',async t=>{
  for(const message of [undefined,'','   ',42]){
    let injected=0;
    const f=fixture(t,async(response,request)=>{
      if(request.method!=='POST'||response.status!==200)return response;
      const body=await response.clone().json();
      if(body.error?.code!==-32005)return response;
      body.error.message=message;injected++;
      return Response.json(body);
    });
    await assert.rejects(verifyStaging(config,f.fetcher),{message:'RPC_ERROR_STRUCTURE'});
    assert.equal(injected,1);
  }
});
test('two consecutive independent runs use fresh identifiers on persistent staging storage',async t=>{
  const f=fixture(t);
  const first=await verifyStaging(config,f.fetcher);
  const replies=()=>f.db.prepare("SELECT json_extract(message_json,'$.messageId') AS id FROM direct_messages").all().map(row=>row.id);
  const firstIds=replies();
  assert.equal(firstIds.length,1);
  assert.match(firstIds[0],/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const second=await verifyStaging(config,f.fetcher);
  const allIds=replies();
  assert.equal(allIds.length,2);
  assert.ok(allIds.includes(firstIds[0]));
  assert.equal(new Set(allIds).size,2,'different direct replies must have different message IDs');
  assert.equal(first.status,'PASS');assert.equal(second.status,'PASS');
  assert.equal(first.officialTck,'NOT_EVALUATED');assert.equal(second.officialTck,'NOT_EVALUATED');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,18);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM direct_messages').get().n,2);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE json_extract(task_json,'$.status')='queued'").get().n,0);
});


test('mandatory contract probes reject wrong terminal errors and inferred context', async t => {
  for (const [key, label] of [
    ['terminal-cancel', 'TERMINAL_CANCEL'], ['terminal-task', 'TERMINAL_SEND'],
    ['mismatched-context', 'MISMATCHED_CONTEXT'], ['owned-task-only', 'CONTEXT_ID'],
  ]) {
    let injected=0;
    const f=fixture(t, async (response, request) => {
      if (request.method!=='POST'||response.status!==200) return response;
      const {method, params}=await request.clone().json();
      const body=await response.clone().json();
      if (key==='terminal-cancel' ? (method!=='CancelTask'||body.error?.code!==-32002) :
        !params.message?.messageId?.endsWith('-'+key)) return response;
      injected++;
      if(key==='owned-task-only') body.result.task.contextId=randomUUID();
      else body.error.code=-32603;
      return Response.json(body);
    });
    await assert.rejects(verifyStaging(config,f.fetcher),{message:label});
    assert.equal(injected,1);
  }
});


test('history probe rejects an empty or reordered history, wrong latest suffix, and changed base task',async t=>{
  for(const [length,mutation,label] of [
    [2,task=>{task.history=[];},'HISTORY_FULL'],
    [2,task=>{task.history.reverse();},'HISTORY_FULL'],
    [1,task=>{task.history=[{...task.status.message,messageId:'not-latest'}];},'HISTORY_RECENT'],
    [1,task=>{task.artifacts=[];},'ARTIFACT_DURABILITY'],
  ]){
    let injected=0;
    const f=fixture(t,async(response,request)=>{
      if(request.method!=='POST'||response.status!==200)return response;
      const {method,params}=await request.json();
      if(method!=='GetTask'||params.historyLength!==length)return response;
      const body=await response.json();
      injected++;
      mutation(body.result);
      return Response.json(body);
    });
    await assert.rejects(verifyStaging(config,f.fetcher),{message:label});
    assert.equal(injected,1);
  }
});
