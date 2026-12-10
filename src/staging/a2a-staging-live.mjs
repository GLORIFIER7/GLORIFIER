import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

// Independent, bounded capability regression. Never changes upstream TCK assertions.
const HOST = 'glorifier-a2a-staging.glorifier.workers.dev';
const ORIGIN = 'https://' + HOST;
const RPC = '/api/a2a/v1';
const CARD = '/.well-known/agent-card.json';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ARTIFACT_PREFIX = RPC + '/artifacts/';
const validArtifactPath = path => path.startsWith(ARTIFACT_PREFIX) && UUID.test(path.slice(ARTIFACT_PREFIX.length));
const MAX_RESPONSE = 262144;
class ProbeFailure extends Error {}
const check = (value, code) => { if (!value) throw new ProbeFailure(code); };
const equal = (a, b, code) => check(isDeepStrictEqual(a, b), code);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
async function bounded(response) {
  const declared = response.headers.get('content-length');
  check(declared === null || (/^\d+$/.test(declared) && Number(declared) <= MAX_RESPONSE), 'RESPONSE_LIMIT');
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE) { await reader.cancel(); throw new ProbeFailure('RESPONSE_LIMIT'); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}
export async function verifyStaging(config, fetcher = fetch) {
  check(record(config) && config.host === HOST && typeof config.bearer === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(config.bearer) &&
    [config.clientId,config.clientSecret].every(v => typeof v === 'string' && /^[A-Za-z0-9_.-]{1,256}$/.test(v)) &&
    typeof config.expectedVersion === 'string' && /^\d+\.\d+\.\d+-staging$/.test(config.expectedVersion), 'CONFIG_DENIED');
  const verifier=config.verifierBearer;
  check(verifier===undefined || (typeof verifier==='string' && /^[A-Za-z0-9_-]{43,128}$/.test(verifier) && verifier!==config.bearer), 'VERIFIER_CONFIG_DENIED');
  const run = randomUUID(), checks = [], ids = new Set();
  let primaryFileId, completedTask;
  let requests = 0, sequence = 0;
  async function call(path, method, body, bearer = config.bearer) {
    check((method === 'GET' && (path === CARD || validArtifactPath(path))) || (method === 'POST' && path === RPC), 'PATH_DENIED');
    check(++requests <= (verifier===undefined?40:64), 'REQUEST_LIMIT');
    const headers = { 'CF-Access-Client-Id': config.clientId, 'CF-Access-Client-Secret': config.clientSecret, 'A2A-Version': '1.0' };
    if (bearer) headers.Authorization = 'Bearer ' + bearer;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetcher(ORIGIN + path, {method,headers,redirect:'manual',cache:'no-store',signal:AbortSignal.timeout(10000),...(body === undefined ? {} : {body:JSON.stringify(body)})});
    check(response.status < 300 || response.status >= 400, 'REDIRECT_DENIED');
    return {status:response.status,contentType:(response.headers.get('content-type')??'').split(';')[0].trim().toLowerCase(),body:await bounded(response)};
  }
  function json(bytes) { try { return JSON.parse(bytes.toString('utf8')); } catch { throw new ProbeFailure('INVALID_JSON'); } }
  function authDenied(response,label) {
    equal(response.status,401,label);
    equal(response.contentType,'application/json',label);
    const result=json(response.body);
    check(record(result)&&result.jsonrpc==='2.0'&&result.id===null&&!Object.hasOwn(result,'result')&&record(result.error)&&result.error.code===-32600&&typeof result.error.message==='string'&&result.error.message.length>0,label);
  }
  async function rpc(method, params, bearer = config.bearer, expectedStatus = 200) {
    const id = ++sequence;
    const response = await call(RPC,'POST',{jsonrpc:'2.0',id,method,params},bearer);
    equal(response.status,expectedStatus,'HTTP_STATUS');
    if (expectedStatus === 401) {authDenied(response,'AUTH_ERROR');return;}
    equal(response.contentType,'application/json','RPC_CONTENT_TYPE');
    const result = json(response.body);
    check(record(result) && result.jsonrpc === '2.0' && result.id === id && (Object.hasOwn(result,'result') !== Object.hasOwn(result,'error')), 'RPC_ENVELOPE');
    if (Object.hasOwn(result,'error')) check(record(result.error)&&Number.isSafeInteger(result.error.code)&&typeof result.error.message==='string'&&result.error.message.trim().length>0,'RPC_ERROR_STRUCTURE');
    return result;
  }
  const good = async (method,params,bearer=config.bearer) => { const r=await rpc(method,params,bearer); check(record(r.result)&&!r.error,'RPC_RESULT'); return r.result; };
  const error = async (method,params,code,label,bearer=config.bearer) => {const r=await rpc(method,params,bearer);equal(r.error?.code,code,label);};
  const send = (key,parts,configuration,contextId) => ({message:{role:'ROLE_USER',messageId:run+'-'+key,parts,...(contextId?{contextId}:{})},...(configuration===undefined?{}:{configuration})});
  const task = async (params,state,contextId) => {
    const result=await good('SendMessage',params), t=result.task;
    check(record(t)&&!result.message&&UUID.test(t.id??'')&&UUID.test(t.contextId??'')&&!ids.has(t.id),'TASK_ID');
    equal(t.contextId,contextId??t.id,'CONTEXT_ID');equal(t.status?.state,state,'TASK_STATE');
    ids.add(t.id);return t;
  };
  const cardResponse=await call(CARD,'GET',undefined,null);
  equal(cardResponse.status,200,'CARD_HTTP');
  equal(cardResponse.contentType,'application/json','CARD_CONTENT_TYPE');
  const card=json(cardResponse.body);
  check(card.version===config.expectedVersion&&card.supportedInterfaces?.some(i=>i.url===ORIGIN+RPC&&i.protocolBinding==='JSONRPC'&&i.protocolVersion==='1.0'),'CARD_VERSION');
  checks.push('agent-card');
  await rpc('ListTasks',{},null,401);
  await rpc('ListTasks',{},'invalid',401);
  const inventory=await good('ListTasks',{pageSize:1});
  check(Number.isSafeInteger(inventory.totalSize)&&inventory.totalSize>=0&&inventory.totalSize<=500,'TASK_CAPACITY');
  if (verifier!==undefined) {
    const otherInventory=await good('ListTasks',{pageSize:1},verifier);
    check(Number.isSafeInteger(otherInventory.totalSize)&&otherInventory.totalSize>=0&&otherInventory.totalSize<=500,'VERIFIER_CAPACITY');
  }
  checks.push('authentication');
  for (const [format,value] of [['text','Independent text'],['raw','UTF-8 ✓'],['data',{count:42}],['file-url','Independent download']]) {
    const params=send('render-'+format,[{data:{operation:'glorifier.staging.render-artifact',format,value}}]);
    const t=await task(params,'TASK_STATE_COMPLETED');
    const artifacts=t.artifacts;
    if (!Array.isArray(artifacts) || artifacts.length!==1) throw new ProbeFailure('ARTIFACT_STRUCTURE');
    const artifact=artifacts[0];
    if (!artifact || !record(artifact) || typeof artifact.artifactId!=='string' || !artifact.artifactId.length) throw new ProbeFailure('ARTIFACT_STRUCTURE');
    const parts=artifact.parts;
    if (!Array.isArray(parts) || parts.length!==1 || !record(parts[0])) throw new ProbeFailure('ARTIFACT_STRUCTURE');
    const part=parts[0];
    if(format==='text') equal(part,{text:value,mediaType:'text/plain'},'ARTIFACT_TEXT');
    else if(format==='raw') equal(part,{raw:Buffer.from(value).toString('base64'),mediaType:'application/octet-stream'},'ARTIFACT_RAW');
    else if(format==='data') equal(part,{data:value,mediaType:'application/json'},'ARTIFACT_DATA');
    else {
      // The staging server routes downloads by task UUID, not artifactId.
      // Assert the returned URL exactly before attaching credentials.
      primaryFileId=t.id;
      const path=ARTIFACT_PREFIX+t.id;
      equal(part,{url:ORIGIN+path,mediaType:'application/octet-stream'},'ARTIFACT_URL');
      const downloaded=await call(path,'GET');equal(downloaded.status,200,'ARTIFACT_HTTP');equal(downloaded.contentType,'application/octet-stream','ARTIFACT_CONTENT_TYPE');equal(downloaded.body,Buffer.from(value),'ARTIFACT_BYTES');
      authDenied(await call(path,'GET',undefined,null),'ARTIFACT_AUTH');
    }
    if (format==='text') {
      completedTask=t;
      const {history:full,...fullTask}=await good('GetTask',{id:t.id,historyLength:2});
      equal(fullTask,t,'ARTIFACT_DURABILITY');
      const statusMessage=t.status?.message;
      check(record(statusMessage),'HISTORY_STATUS');
      equal(full,[
        {role:'ROLE_USER',messageId:params.message.messageId,taskId:t.id,contextId:t.contextId,parts:params.message.parts},
        statusMessage,
      ],'HISTORY_FULL');
      const {history:recent,...recentTask}=await good('GetTask',{id:t.id,historyLength:1});
      equal(recentTask,t,'ARTIFACT_DURABILITY');
      equal(recent,full.slice(-1),'HISTORY_RECENT');
      checks.push('history-latest-suffix');
    } else equal(await good('GetTask',{id:t.id}),t,'ARTIFACT_DURABILITY');
    equal((await good('SendMessage',params)).task,t,'ARTIFACT_REPLAY');
  }
  checks.push('artifact-rendering');
  const direct=send('direct',[{data:{operation:'glorifier.staging.respond-message',value:'Independent reply'}}]);
  const reply=await good('SendMessage',direct);
  const message=reply.message;
  if (reply.task || !message || !record(message) || message.role!=='ROLE_AGENT' || typeof message.messageId!=='string' || !UUID.test(message.messageId) || !Array.isArray(message.parts)) throw new ProbeFailure('DIRECT_MESSAGE');
  equal(message.parts,[{text:'Independent reply',mediaType:'text/plain'}],'DIRECT_CONTENT');
  equal(await good('SendMessage',direct),reply,'DIRECT_REPLAY');
  checks.push('direct-message');
  await error('SendMessage',send('media',[{raw:'dGNr',mediaType:'application/x-unsupported'}]),-32005,'MEDIA_ERROR');
  checks.push('unsupported-media');
  // Default (blocking) intake is checked here; the explicit returnImmediately:false case is
  // the task-ID-only continuation below, so the run creates no extra receipt for it.
  const blockingDefault=await task(send('default',[{text:'No general execution authorized'}]),'TASK_STATE_REJECTED');
  equal(blockingDefault.artifacts,[],'BLOCKING_ARTIFACT');equal(await good('GetTask',{id:blockingDefault.id}),blockingDefault,'BLOCKING_DURABILITY');
  const params=send('root',[{text:'Start isolated context'}],{returnImmediately:true});
  const root=await task(params,'TASK_STATE_SUBMITTED');
  equal((await good('SendMessage',params)).task,root,'TASK_REPLAY');
  await error('SendMessage',send('root',[{text:'Changed request'}],{returnImmediately:true}),-32602,'REPLAY_CONFLICT');
  checks.push('idempotency');
  const child=await task(send('child',[{text:'Continue context'}],{returnImmediately:true},root.contextId),'TASK_STATE_SUBMITTED',root.contextId);
  const list=await good('ListTasks',{contextId:root.contextId,pageSize:10});
  equal(list.totalSize,2,'CONTEXT_LIST');
  if (!Array.isArray(list.tasks) || list.tasks.length!==2 ||
      !list.tasks.every(t=>record(t)&&typeof t.id==='string')) throw new ProbeFailure('CONTEXT_SCOPE');
  const contextIds=new Set(list.tasks.map(t=>t.id));
  if (contextIds.size!==2 || !contextIds.has(root.id) || !contextIds.has(child.id)) throw new ProbeFailure('CONTEXT_SCOPE');
  await error('SendMessage',send('unknown',[{text:'Unknown context'}],{returnImmediately:true},randomUUID()),-32001,'CONTEXT_REJECTION');
  checks.push('context-and-task-ids');
  // Exercise actual deterministic task behavior, not the official TCK fixtures.
  // An explicitly blocking taskId-only continuation is terminal and needs no extra
  // cancellation; it doubles as the explicit returnImmediately:false blocking-mode case.
  const follow=send('owned-task-only',[{text:'Continue the owned task'}],{returnImmediately:false});
  follow.message.taskId=root.id;
  const continued=await task(follow,'TASK_STATE_REJECTED',root.contextId);
  equal(continued.artifacts,[],'BLOCKING_ARTIFACT');equal(await good('GetTask',{id:continued.id}),continued,'BLOCKING_DURABILITY');
  checks.push('blocking-mode');
  check(record(completedTask),'TERMINAL_PROBE_SETUP');
  await error('CancelTask',{id:completedTask.id},-32002,'TERMINAL_CANCEL');
  const terminal=send('terminal-task',[{text:'Do not continue a terminal task'}]);
  terminal.message.taskId=completedTask.id;
  await error('SendMessage',terminal,-32004,'TERMINAL_SEND');
  const mismatch=send('mismatched-context',[{text:'Do not cross contexts'}],undefined,root.contextId);
  mismatch.message.taskId=completedTask.id;
  await error('SendMessage',mismatch,-32001,'MISMATCHED_CONTEXT');
  checks.push('terminal-and-task-context-contract');
  if (verifier!==undefined) {
    // Same message IDs intentionally reused across distinct authenticated principals.
    // No access to pre-existing tasks; only the synthetic tasks created by this run.
    const otherRootResult=await good('SendMessage',params,verifier);
    const otherRoot=otherRootResult.task;
    if (!record(otherRoot)||otherRootResult.message||typeof otherRoot.id!=='string'||!UUID.test(otherRoot.id)||ids.has(otherRoot.id)) throw new ProbeFailure('FOREIGN_TASK_ID');
    equal(otherRoot.contextId,otherRoot.id,'FOREIGN_CONTEXT_ID');
    equal(otherRoot.status?.state,'TASK_STATE_SUBMITTED','VERIFIER_TASK_STATE');
    equal(await good('GetTask',{id:otherRoot.id},verifier),otherRoot,'VERIFIER_TASK_READ');
    equal((await good('SendMessage',params,verifier)).task,otherRoot,'VERIFIER_REPLAY');
    for (const [foreign,bearer] of [[root,verifier],[otherRoot,config.bearer]]) {
      await error('GetTask',{id:foreign.id},-32001,'FOREIGN_READ',bearer);
      await error('CancelTask',{id:foreign.id},-32001,'FOREIGN_CANCEL',bearer);
      const hidden=await good('ListTasks',{contextId:foreign.contextId,pageSize:10},bearer);
      equal(hidden.totalSize,0,'FOREIGN_LIST');equal(hidden.tasks,[],'FOREIGN_LIST');
      await error('SendMessage',send('foreign-context-'+foreign.id,[{text:'Forbidden context'}],{returnImmediately:true},foreign.contextId),-32001,'FOREIGN_CONTEXT',bearer);
      const follow=send('foreign-task-'+foreign.id,[{text:'Forbidden task'}],{returnImmediately:true});
      follow.message.taskId=foreign.id;
      await error('SendMessage',follow,-32001,'FOREIGN_TASK',bearer);
    }
    const fileParams=send('render-file-url',[{data:{operation:'glorifier.staging.render-artifact',format:'file-url',value:'Independent download'}}]);
    const otherFileResult=await good('SendMessage',fileParams,verifier);
    const otherFile=otherFileResult.task;
    if (!record(otherFile)||otherFileResult.message||typeof otherFile.id!=='string'||!UUID.test(otherFile.id)||ids.has(otherFile.id)||otherFile.id===otherRoot.id) throw new ProbeFailure('VERIFIER_FILE_ID');
    equal(otherFile.status?.state,'TASK_STATE_COMPLETED','VERIFIER_FILE_STATE');
    equal(otherFile.contextId,otherFile.id,'VERIFIER_FILE_CONTEXT');
    const otherPath=ARTIFACT_PREFIX+otherFile.id;
    equal(otherFile.artifacts?.[0]?.parts,[{url:ORIGIN+otherPath,mediaType:'application/octet-stream'}],'VERIFIER_FILE_URL');
    const download=await call(otherPath,'GET',undefined,verifier);
    equal(download.status,200,'VERIFIER_FILE_HTTP');equal(download.contentType,'application/octet-stream','VERIFIER_FILE_CONTENT_TYPE');equal(download.body,Buffer.from('Independent download'),'VERIFIER_FILE_BYTES');
    equal((await call(ARTIFACT_PREFIX+primaryFileId,'GET',undefined,verifier)).status,404,'FOREIGN_ARTIFACT');
    equal((await call(otherPath,'GET')).status,404,'FOREIGN_ARTIFACT');
    const otherReply=await good('SendMessage',direct,verifier);
    const otherMessage=otherReply.message;
    if (otherReply.task||!record(otherMessage)||otherMessage.role!=='ROLE_AGENT'||typeof otherMessage.messageId!=='string'||!UUID.test(otherMessage.messageId)||otherMessage.messageId===message.messageId) throw new ProbeFailure('VERIFIER_DIRECT_MESSAGE');
    equal(otherMessage.parts,message.parts,'VERIFIER_DIRECT_CONTENT');
    equal(await good('SendMessage',direct,verifier),otherReply,'VERIFIER_DIRECT_REPLAY');
    // A denied cancellation must not change the owner's task.
    equal(await good('GetTask',{id:root.id}),root,'PRIMARY_TASK_UNCHANGED');
    equal(await good('GetTask',{id:otherRoot.id},verifier),otherRoot,'VERIFIER_TASK_UNCHANGED');
    const canceled=await good('CancelTask',{id:otherRoot.id},verifier);
    equal(canceled.status?.state,'TASK_STATE_CANCELED','VERIFIER_CANCEL');
    equal(await good('GetTask',{id:otherRoot.id},verifier),canceled,'VERIFIER_CANCEL_DURABILITY');
    checks.push('cross-principal-isolation');
  }
  for (const t of [child,root]) { const canceled=await good('CancelTask',{id:t.id});equal(canceled.status?.state,'TASK_STATE_CANCELED','CANCEL_STATE');equal(await good('GetTask',{id:t.id}),canceled,'CANCEL_DURABILITY'); }
  checks.push('nonblocking-cancellation');
  return {status:'PASS',kind:'INDEPENDENT_STAGING_REGRESSION',officialTck:'NOT_EVALUATED',crossPrincipalIsolation:verifier===undefined?'NOT_EVALUATED':'PASS',agentVersion:card.version,checks,requests,newReceipts:ids.size+1+(verifier===undefined?0:3)};
}
async function main() {
  const e=process.env;
  check(e.GITHUB_REPOSITORY==='GLORIFIER7/GLORIFIER'&&e.GITHUB_REF==='refs/heads/main'&&e.GITHUB_EVENT_NAME==='workflow_dispatch'&&e.GITHUB_ACTOR_ID==='32674233'&&e.GITHUB_TRIGGERING_ACTOR==='GLORIFIER7'&&e.GITHUB_RUN_ATTEMPT==='1'&&e.GLORIFIER_A2A_LIVE_VERIFY==='true','OWNER_DISPATCH_REQUIRED');
  const isolation=e.GLORIFIER_A2A_ISOLATION_VERIFY==='true';
  check(!isolation||Boolean(e.A2A_VERIFIER_TOKEN),'VERIFIER_CONFIG_DENIED');
  console.log(JSON.stringify(await verifyStaging({host:e.GLORIFIER_A2A_TCK_STAGING_HOST,bearer:e.A2A_TCK_TOKEN,clientId:e.CF_ACCESS_CLIENT_ID,clientSecret:e.CF_ACCESS_CLIENT_SECRET,expectedVersion:e.EXPECTED_AGENT_VERSION,...(isolation?{verifierBearer:e.A2A_VERIFIER_TOKEN}:{})})));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error instanceof ProbeFailure?error.message:'STAGING_PROBE_FAILED');process.exitCode=1;});
