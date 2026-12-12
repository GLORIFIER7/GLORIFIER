import { A2A_AGENT_CARD_JWKS_PATH, agentCardJwks, importAgentCardSigningKey, signAgentCard } from '../lib/a2a-agent-card-signature.ts';

// Staging only. No production binding, provider invocation, or network egress.
const ARTIFACT_OPERATION = 'glorifier.staging.render-artifact';
const DIRECT_OPERATION = 'glorifier.staging.respond-message';
const MAX_ARTIFACT_BYTES = 16384;
export const STAGING_ORIGIN = 'https://glorifier-a2a-staging.glorifier.workers.dev';
const RPC = '/api/a2a/v1';
const CARD = '/.well-known/agent-card.json';
const ARTIFACT_PATH = RPC+'/artifacts/';
const artifactIdFromPath = path => path.startsWith(ARTIFACT_PATH)&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(path.slice(ARTIFACT_PATH.length))?path.slice(ARTIFACT_PATH.length):null;
const MAX_BYTES = 65536;
const MAX_STAGING_TASKS = 512;
const METADATA_BACKFILL_BATCH = 16;
const MAX_HISTORY_RECEIPT_BYTES = 4096;
const MAX_HISTORY_PAGE_BYTES = 16384;
// A queued task can transition to "blocked" or "canceled". UTC timestamps
// have the same width in those transitions; reserve the longer status now.
const QUEUED_TRANSITION_HEADROOM = 'canceled'.length - 'queued'.length;
// Two fixed staging principals; the optional verifier never shares the TCK credential.
const REQUESTER = 'a2a-staging-tck';
const VERIFIER = 'a2a-staging-verifier';
const validSecret = value => typeof value==='string' && /^[A-Za-z0-9_-]{43,128}$/.test(value);
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body, status=200, extra={}) => Response.json(body,{status,headers:{...headers,...extra}});
const error = (status,code,message,extra={}) => json({jsonrpc:'2.0',id:null,error:{code,message}},status,extra);
const namedError = (name,message) => Object.assign(new Error(message),{name});
const bytes = value => new TextEncoder().encode(value);
// Canonical JSON requires exact UTF-16 code-unit order, not locale-sensitive collation.
const compareKeys = (a,b) => a<b ? -1 : a>b ? 1 : 0;
const stable = v => Array.isArray(v) ? v.map(stable) : v && typeof v==='object' ? Object.fromEntries(Object.keys(v).sort(compareKeys).map(k=>[k,stable(v[k])])) : v;
const fingerprint = input => JSON.stringify(stable(input));
const serializeBounded = (value,message,headroom=0) => {
  const serialized=JSON.stringify(value);
  if(bytes(serialized).length+headroom>MAX_BYTES)throw Error(message);
  return serialized;
};
const rows = (storage,query,...args) => storage.sql.exec(query,...args).toArray();
const decode = row => row ? JSON.parse(row.task_json) : null;
// Keep the projection small and independent of the task's artifact document.
const listMetadata = task => JSON.stringify([task.parentTaskId??null,task.status,task.updatedAt]);

// Explicit, deterministic local rendering. No external URL fetching, inference or authority.
function renderArtifact(parts) {
  if(!Array.isArray(parts))return null;
  const marked=parts.filter(part=>record(part)&&record(part.data)&&part.data.operation===ARTIFACT_OPERATION);
  if(!marked.length)return null;
  const part=marked[0],input=part.data;
  const keys=Object.keys(input),optional=keys.filter(k=>!['operation','format','value'].includes(k));
  if(parts.length!==1||keys.length!==3+optional.length||!own(input,'value')||!own(input,'format')||
     !['text','data','raw','file-url'].includes(input.format)||['text','raw','url','data'].filter(k=>own(part,k)).length!==1)throw Error('Invalid staging artifact request');
  // File formats may name the file and declare its media type. The metadata is
  // descriptive only: downloads are always served as an octet-stream attachment.
  if(optional.some(k=>!['filename','mediaType'].includes(k))||(optional.length&&!['raw','file-url'].includes(input.format))||
     (own(input,'filename')&&!validFilename(input.filename))||(own(input,'mediaType')&&!validMediaType(input.mediaType)))throw Error('Invalid staging artifact request');
  const {format,value}=input;
  const file={...(own(input,'filename')?{filename:input.filename}:{}),mediaType:own(input,'mediaType')?input.mediaType.toLowerCase():'application/octet-stream'};
  if(format==='data'){
    const encoded=JSON.stringify(stable(value));
    if(typeof encoded!=='string'||bytes(encoded).length>MAX_ARTIFACT_BYTES)throw Error('Invalid staging artifact value');
    return {data:JSON.parse(encoded),mediaType:'application/json'};
  }
  if(typeof value!=='string'||bytes(value).length>MAX_ARTIFACT_BYTES)throw Error('Invalid staging artifact value');
  if(format==='text')return {text:value,mediaType:'text/plain'};
  if(format==='file-url')return optional.length?{localFile:value,...file}:{localFile:value};
  return {raw:btoa(String.fromCharCode(...bytes(value))),...file};
}
function validFilename(v){
  return typeof v==='string'&&v.length>=1&&v.length<=255&&v!=='.'&&v!=='..'&&!/[\u0000-\u001f\u007f/\\]/.test(v);
}
function validMediaType(v){
  return typeof v==='string'&&v.length<=127&&/^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/i.test(v);
}
// Only an explicit single data part can request a direct reply.
function directPart(parts){
  if(!Array.isArray(parts))return null;
  const marked=parts.filter(part=>record(part)&&record(part.data)&&part.data.operation===DIRECT_OPERATION);
  if(!marked.length)return null;
  const part=marked[0],input=part.data;
  if(parts.length!==1||Object.keys(input).length!==2||!own(input,'value')||typeof input.value!=='string'||
     !input.value.trim()||bytes(input.value).length>MAX_ARTIFACT_BYTES||['text','raw','url','data'].filter(k=>own(part,k)).length!==1)throw Error('Invalid staging direct message');
  return {text:input.value,mediaType:'text/plain'};
}
function addRenderedArtifacts(response,payload,deps){
  if(!record(response?.result))return response;
  const attach=task=>{
    if(!record(task)||typeof task.id!=='string'||!Array.isArray(task.artifacts)||task.artifacts.length!==1)return task;
    const stored=deps.getTask(task.id),part=stored?.result?.stagingArtifact;
    if(stored?.status!=='completed'||!record(part))return task;
    const output=typeof part.localFile==='string'?{url:STAGING_ORIGIN+ARTIFACT_PATH+task.id,
      ...(typeof part.filename==='string'?{filename:part.filename}:{}),mediaType:typeof part.mediaType==='string'?part.mediaType:'application/octet-stream'}:part;
    return {...task,artifacts:[{...task.artifacts[0],name:'Staging rendered artifact',parts:[output]}]};
  };
  if(payload.method==='SendMessage'&&record(response.result.task))return {...response,result:{...response.result,task:attach(response.result.task)}};
  if(payload.method==='GetTask')return {...response,result:attach(response.result)};
  if(payload.method==='ListTasks'&&payload.params.includeArtifacts===true&&Array.isArray(response.result.tasks))return {...response,result:{...response.result,tasks:response.result.tasks.map(attach)}};
  return response;
}

// Staging history is an opt-in, bounded projection of one accepted inbound
// message and the current agent status already on the wire. Do not infer
// cross-task conversations, old statuses, or history for direct replies.
function rawHistoryLength(payload) {
  if (!record(payload?.params)) return undefined;
  if (payload.method==='GetTask'||payload.method==='ListTasks') return payload.params.historyLength;
  if (payload.method==='SendMessage'&&record(payload.params.configuration)) return payload.params.configuration.historyLength;
  return undefined;
}
// ProtoJSON accepts quoted decimal and exponent notation. Decode these strings
// exactly before the non-negative int32 check; Number alone can round a
// fractional decimal to an integer or underflow a nonzero value to zero.
function decodeHistoryLengthString(value) {
  const match=/^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if(!match||match[0]!==value)return Number.NaN;
  const [,whole,fraction='',exponent='0']=match;
  const coefficient=(whole+fraction).replace(/^0+/,'');
  if(!coefficient)return 0;
  // Scan trailing zeros linearly: an unanchored /0+$/ retries from every
  // position of a long internal zero run, which is quadratic in request size.
  let end=coefficient.length;
  while(coefficient.charCodeAt(end-1)===48)end--;
  const significant=coefficient.slice(0,end);
  const shift=Number(exponent)-fraction.length+(coefficient.length-significant.length);
  if(!Number.isSafeInteger(shift)||shift<0||significant.length+shift>10)return Number.NaN;
  return Number(significant+'0'.repeat(shift));
}
function historyLengthFor(payload) {
  const value=rawHistoryLength(payload);
  if (value===undefined||value===null) return undefined;
  return typeof value==='string'?decodeHistoryLengthString(value):value;
}
function addTaskHistory(response,payload,deps) {
  const limit=historyLengthFor(payload);
  if (!limit||!record(response?.result)) return response;
  const listed=payload.method==='ListTasks'&&Array.isArray(response.result.tasks);
  const tasks=listed?response.result.tasks:payload.method==='SendMessage'?[response.result.task]:[response.result];
  const ids=tasks.filter(task=>record(task)&&typeof task.id==='string').map(task=>task.id);
  if(ids.length===0||ids.length>100)return response;
  // A limit of 1 selects only the status message already on the wire task, so it needs no
  // stored inbound receipt (which may be absent, legacy, or too large to project).
  const inboundById=limit===1?new Map():deps.getHistoryInputs(ids);
  let remaining=MAX_HISTORY_PAGE_BYTES;
  const projected=tasks.map(task=>{
    if(!record(task)||!record(task.status?.message))return task;
    let history;
    if(limit===1)history=[task.status.message];
    else {
      const inbound=inboundById.get(task.id);
      if(!inbound)return task;
      history=[
        {role:'ROLE_USER',messageId:inbound.messageId,taskId:task.id,contextId:task.contextId,parts:inbound.parts},
        task.status.message,
      ].slice(-limit);
    }
    const size=bytes(JSON.stringify(history)).length;
    if(size>remaining)return task;
    remaining-=size;
    return {...task,history};
  });
  if(listed)return {...response,result:{...response.result,tasks:projected}};
  if(payload.method==='SendMessage')return {...response,result:{...response.result,task:projected[0]}};
  return {...response,result:projected[0]};
}

export function initStore(storage) {
  rows(storage,`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, requester TEXT NOT NULL, replay_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, task_json TEXT NOT NULL, list_metadata TEXT,
    UNIQUE(requester,replay_key))`);
  if(!rows(storage,'PRAGMA table_info(tasks)').some(column=>column.name==='list_metadata')){
    rows(storage,'ALTER TABLE tasks ADD COLUMN list_metadata TEXT');
  }
  // Earlier releases write task_json only. A downgrade/upgrade must not
  // leave a stale projection or require destructive migration of old rows.
  rows(storage,`CREATE TRIGGER IF NOT EXISTS tasks_invalidate_list_metadata
    AFTER UPDATE OF task_json ON tasks WHEN NEW.list_metadata IS OLD.list_metadata
    BEGIN UPDATE tasks SET list_metadata=NULL WHERE id=NEW.id AND requester=NEW.requester; END`);
  rows(storage,`CREATE TABLE IF NOT EXISTS direct_messages (
    requester TEXT NOT NULL, replay_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, message_json TEXT NOT NULL,
    PRIMARY KEY(requester,replay_key))`);
  rows(storage,`CREATE TABLE IF NOT EXISTS page_cursors (
    token TEXT PRIMARY KEY, requester TEXT NOT NULL, scope TEXT NOT NULL,
    ids_json TEXT NOT NULL, position INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);
}

export function makeTaskDependencies(storage, requesterAgentId, maxTasks=MAX_STAGING_TASKS) {
  if (!requesterAgentId || !Number.isInteger(maxTasks) || maxTasks<1 || maxTasks>MAX_STAGING_TASKS) throw Error('Invalid staging storage scope');
  const find = id => rows(storage,'SELECT * FROM tasks WHERE id=? AND requester=?',id,requesterAgentId)[0];
  const replay = key => rows(storage,'SELECT * FROM tasks WHERE requester=? AND replay_key=?',requesterAgentId,key)[0];
  const invalidCursor = () => namedError('A2AInvalidPageTokenError','Invalid staging page token');
  const directReplay = key => rows(storage,'SELECT * FROM direct_messages WHERE requester=? AND replay_key=?',requesterAgentId,key)[0];
  // Direct receipts share the bounded staging quota with tasks. Do not
  // migrate historical payloads or resolve contexts outside this requester.
  const ownsDirectContext = id => typeof id==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
    && rows(storage,`SELECT 1 FROM direct_messages WHERE requester=?
      AND CASE WHEN json_valid(message_json) THEN CASE
        WHEN json_type(message_json,'$.contextId') IS NULL THEN json_extract(message_json,'$.messageId')
        ELSE json_extract(message_json,'$.contextId') END END = ? LIMIT 1`,requesterAgentId,id).length===1;
  const conflict = () => namedError('A2AIdempotencyConflictError','Replay payload differs');
  const saveTransition = task => rows(storage,'UPDATE tasks SET task_json=?,list_metadata=? WHERE id=? AND requester=?',
    serializeBounded(task,'Staging task too large'),listMetadata(task),task.id,requesterAgentId);
  const checkQuota = () => {
    const tasks=rows(storage,'SELECT COUNT(*) AS n FROM tasks WHERE requester=?',requesterAgentId)[0].n;
    const messages=rows(storage,'SELECT COUNT(*) AS n FROM direct_messages WHERE requester=?',requesterAgentId)[0].n;
    if(tasks+messages>=maxTasks)throw Error('Staging request limit reached');
  };
  return {
    requesterAgentId,
    // Compact only explicitly validated render commands. Keep full data in the
    // normalized input so the byte bound and exact replay fingerprint still apply.
    describeSingleDataPart: data=>directPart([{data}])?'Respond with staging message':renderArtifact([{data}])?'Render staging artifact':undefined,
    createDirectMessage(input){
      const part=directPart(input.input?.parts);
      if(!part)return null;
      if(input.requesterAgentId!==requesterAgentId||input.capability!=='a2a-message-intake'||input.parentTaskId||
         typeof input.idempotencyKey!=='string'||!input.idempotencyKey.trim()||input.idempotencyKey.length>256||
         input.input?.messageId!==input.idempotencyKey)throw Error('Invalid staging direct message');
      const fp=fingerprint(input);
      if(bytes(fp).length>MAX_BYTES)throw Error('Staging message too large');
      return storage.transactionSync(()=>{
        if(replay(input.idempotencyKey))throw conflict();
        const previous=directReplay(input.idempotencyKey);
        if(previous){
          if(previous.fingerprint!==fp)throw conflict();
          const message=JSON.parse(previous.message_json);
          // Preserve a stable context for replies persisted before this field
          // was emitted, without rewriting their stored receipt.
          return message.contextId===undefined?{...message,contextId:message.messageId}:message;
        }
        checkQuota();
        const message={messageId:crypto.randomUUID(),contextId:crypto.randomUUID(),role:'ROLE_AGENT',parts:[part]};
        rows(storage,'INSERT INTO direct_messages (requester,replay_key,fingerprint,message_json) VALUES (?,?,?,?)',requesterAgentId,input.idempotencyKey,fp,serializeBounded(message,'Staging message too large'));
        return message;
      });
    },
    // Upgrade compatibility is read-only: only an exact historical task
    // fingerprint can be returned, never a new task or direct receipt.
    replayStoredTask(input){
      if(input.requesterAgentId!==requesterAgentId)throw conflict();
      return storage.transactionSync(()=>{
        const previous=replay(input.idempotencyKey);
        if(!previous||previous.fingerprint!==fingerprint(input)||directReplay(input.idempotencyKey))throw conflict();
        return decode(previous);
      });
    },
    createTask(input, {blocking=false}={}) {
      if(input.requesterAgentId!==requesterAgentId || input.capability!=='a2a-message-intake' || typeof input.idempotencyKey!=='string' || !input.idempotencyKey.trim() || input.idempotencyKey.length>256 || typeof input.objective!=='string' || !input.objective.trim()) throw Error('Invalid staging task');
      const fp=fingerprint(input);
      if(bytes(fp).length>MAX_BYTES) throw Error('Staging task too large');
      return storage.transactionSync(()=>{
        if(directReplay(input.idempotencyKey))throw conflict();
        const previous=replay(input.idempotencyKey);
        if(previous){
          if(previous.fingerprint!==fp)throw conflict();
          const task=decode(previous);
          // A blocking replay may resolve an ordinary queued staging task, but
          // never re-executes or changes a completed, canceled or rejected task.
          if(!blocking||task.status!=='queued')return task;
          const rejected={...task,status:'blocked',updatedAt:new Date().toISOString()};
          saveTransition(rejected);
          return rejected;
        }
        if(input.parentTaskId){
          const parent=decode(find(input.parentTaskId));
          if(parent ? parent.parentTaskId : !ownsDirectContext(input.parentTaskId))throw Error('Unknown staging context');
        }
        checkQuota();
        const rendered=renderArtifact(input.input?.parts);
        const task={id:crypto.randomUUID(),requesterAgentId,capability:input.capability,objective:input.objective,status:rendered?'completed':blocking?'blocked':'queued',updatedAt:new Date().toISOString(),parentTaskId:input.parentTaskId??null,...(rendered?{result:{stagingArtifact:rendered}}:{})};
        const headroom=task.status==='queued'?QUEUED_TRANSITION_HEADROOM:0;
        rows(storage,'INSERT INTO tasks (id,requester,replay_key,fingerprint,task_json,list_metadata) VALUES (?,?,?,?,?,?)',
          task.id,requesterAgentId,input.idempotencyKey,fp,serializeBounded(task,'Staging task too large',headroom),listMetadata(task));
        return task;
      });
    },
    getTask:id=>decode(find(id)),
    getHistoryInputs(ids) {
      const found=rows(storage,`SELECT id,replay_key,fingerprint FROM tasks WHERE requester=?
        AND id IN (SELECT value FROM json_each(?)) AND length(CAST(fingerprint AS BLOB))<=?
        LIMIT ?`,requesterAgentId,JSON.stringify(ids),MAX_HISTORY_RECEIPT_BYTES,ids.length);
      const inputs=new Map();
      for(const row of found){
        try {
          const receipt=JSON.parse(row.fingerprint);
          const input=receipt?.input;
          if(receipt?.requesterAgentId!==requesterAgentId||receipt.capability!=='a2a-message-intake'||
             receipt.idempotencyKey!==row.replay_key||input?.messageId!==row.replay_key||
             !Array.isArray(input.parts)||input.parts.length<1||input.parts.length>20||
             !input.parts.every(part=>record(part)&&(
               (typeof part.text==='string'&&!own(part,'data'))||(!own(part,'text')&&own(part,'data'))
             )&&!own(part,'raw')&&!own(part,'url')))continue;
          // Project wire fields explicitly even when decoding a legacy receipt.
          // The messageId is a wire field; the separate replay key and the
          // other admission fields never leave this private row.
          inputs.set(row.id,{messageId:input.messageId,parts:input.parts.map(part=>({
            ...(own(part,'text')?{text:part.text}:{data:part.data}),
            ...(typeof part.mediaType==='string'?{mediaType:part.mediaType}:{}),
            ...(record(part.metadata)?{metadata:part.metadata}:{}),
          }))});
        } catch { /* Opaque legacy receipts have no authenticated message projection. */ }
      }
      return inputs;
    },
    hasDirectContext:(id,requester)=>requester===requesterAgentId&&ownsDirectContext(id),
    getTaskForIdempotencyKey:(key,requester)=>requester===requesterAgentId?decode(replay(key)):null,
    cancelTask(id,requester){
      if(requester!==requesterAgentId)return null;
      return storage.transactionSync(()=>{
        const task=decode(find(id));
        if(!task)return null;
        if(task.status!=='queued')return {task,transitioned:false};
        const canceled={...task,status:'canceled',updatedAt:new Date().toISOString()};
        saveTransition(canceled);return {task:canceled,transitioned:true};
      });
    },
    listTasks(input){
      const {pageSize,pageToken,contextId,statuses,statusTimestampAfter}=input;
      if(!Number.isInteger(pageSize)||pageSize<1||pageSize>100)throw invalidCursor();
      const scope=JSON.stringify([requesterAgentId,contextId??null,statuses??null,statusTimestampAfter??null]);
      return storage.transactionSync(()=>{
        const now=Date.now();
        let ids,position=0,expiresAt=now+600000;
        if(pageToken){
          if(typeof pageToken!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(pageToken))throw invalidCursor();
          const saved=rows(storage,'SELECT scope,ids_json,position,expires_at FROM page_cursors WHERE token=? AND requester=?',pageToken,requesterAgentId)[0];
          if(!saved||saved.scope!==scope||saved.expires_at<=now)throw invalidCursor();
          ids=JSON.parse(saved.ids_json);position=saved.position;expiresAt=saved.expires_at;
        }
        // Normal pages read only a compact scalar projection for one bounded
        // requester inventory. SQLite never parses full artifact documents.
        const inventory=rows(storage,'SELECT id,list_metadata FROM tasks WHERE requester=? LIMIT ?',requesterAgentId,MAX_STAGING_TASKS+1);
        if(inventory.length>MAX_STAGING_TASKS)throw Error('Staging inventory exceeds storage limit');
        // Backfill only missing legacy projections, in bounded batches inside
        // the same transaction. Keep the original task and cursor bytes intact.
        const missing=inventory.filter(row=>row.list_metadata===null);
        for(let i=0;i<missing.length;i+=METADATA_BACKFILL_BATCH){
          const batch=missing.slice(i,i+METADATA_BACKFILL_BATCH);
          const legacy=rows(storage,`SELECT id,task_json FROM tasks WHERE requester=? AND list_metadata IS NULL
            AND id IN (SELECT value FROM json_each(?)) LIMIT ?`,requesterAgentId,JSON.stringify(batch.map(row=>row.id)),batch.length);
          const map=new Map(legacy.map(row=>[row.id,listMetadata(decode(row))]));
          for(const row of batch){
            const metadata=map.get(row.id);
            if(metadata===undefined)throw Error('Staging metadata backfill was incomplete');
            rows(storage,'UPDATE tasks SET list_metadata=? WHERE id=? AND requester=? AND list_metadata IS NULL',metadata,row.id,requesterAgentId);
            row.list_metadata=metadata;
          }
        }
        const tasks=inventory.map(row=>{
          const [parentTaskId,status,updatedAt]=JSON.parse(row.list_metadata);
          return {id:row.id,parentTaskId,status,updatedAt};
        }).filter(t=>(!contextId || (t.parentTaskId||t.id)===contextId)&&(!statuses||statuses.includes(t.status))&&(!statusTimestampAfter||Date.parse(t.updatedAt)>=Date.parse(statusTimestampAfter)));
        const matches=new Set(tasks.map(t=>t.id));
        if(!pageToken){
          tasks.sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt)||(a.id>b.id?-1:a.id<b.id?1:0));
          ids=tasks.map(t=>t.id);
        }
        // Freeze membership/order, but read current authorized data and reapply filters.
        const remaining=ids.slice(position).filter(id=>matches.has(id));
        const selected=remaining.slice(0,pageSize);
        let nextPageToken='';
        if(remaining.length>selected.length){
          nextPageToken=crypto.randomUUID();
          rows(storage,'DELETE FROM page_cursors WHERE requester=? AND expires_at<=?',requesterAgentId,now);
          rows(storage,'INSERT INTO page_cursors (token,requester,scope,ids_json,position,expires_at) VALUES (?,?,?,?,?,?)',nextPageToken,requesterAgentId,scope,JSON.stringify(ids),ids.indexOf(selected.at(-1),position)+1,expiresAt);
          // Retain at most 64 issued tokens per requester, with no extension of snapshot lifetime.
          rows(storage,'DELETE FROM page_cursors WHERE rowid IN (SELECT rowid FROM page_cursors WHERE requester=? ORDER BY rowid DESC LIMIT -1 OFFSET 64)',requesterAgentId);
        }
        // Bind the selected IDs as one JSON argument to stay within the SQL bind
        // limit even for a maximum-sized page. Keep ownership on the hydration read.
        const page=selected.length?rows(storage,`SELECT id,task_json FROM tasks WHERE requester=?
          AND id IN (SELECT value FROM json_each(?)) LIMIT ?`,requesterAgentId,JSON.stringify(selected),pageSize):[];
        const byId=new Map(page.map(row=>[row.id,decode(row)]));
        if(selected.some(id=>!byId.has(id)))throw Error('Staging page hydration was incomplete');
        return {tasks:selected.map(id=>byId.get(id)),nextPageToken,pageSize,totalSize:ids.filter(id=>matches.has(id)).length};
      });
    },
  };
}

async function equalSecret(a,b){
  const [x,y]=await Promise.all([crypto.subtle.digest('SHA-256',bytes(a)),crypto.subtle.digest('SHA-256',bytes(b))]);
  const l=new Uint8Array(x),r=new Uint8Array(y);let diff=0;for(let i=0;i<l.length;i++)diff|=l[i]^r[i];return diff===0;
}
async function readBounded(request){
  const length=request.headers.get('content-length');if(length!==null&&(!/^\d+$/.test(length)||Number(length)>MAX_BYTES))return null;
  if(!request.body)return new Uint8Array();
  const reader=request.body.getReader();let size=0;const chunks=[];
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_BYTES){await reader.cancel();return null;}chunks.push(value);}}finally{reader.releaseLock();}
  const all=new Uint8Array(size);let offset=0;for(const c of chunks){all.set(c,offset);offset+=c.byteLength;}return all;
}
async function validate(request,env,compatibleVersion){
  const primary=env.STAGING_BEARER_TOKEN, secondary=env.STAGING_VERIFIER_BEARER_TOKEN;
  if(env.STAGING_ORIGIN!==STAGING_ORIGIN || !validSecret(primary) || (secondary!==undefined && (!validSecret(secondary)||await equalSecret(primary,secondary))))return {response:error(503,-32603,'Staging configuration unavailable')};
  const u=new URL(request.url),artifactId=artifactIdFromPath(u.pathname);
  if(u.origin!==STAGING_ORIGIN||u.search||u.hash||(u.pathname!==RPC&&!artifactId))return {response:error(404,-32600,'Not found')};
  if(artifactId?!['GET','HEAD'].includes(request.method):request.method!=='POST')return {response:error(405,-32600,artifactId?'GET or HEAD required':'POST required',{Allow:artifactId?'GET, HEAD':'POST'})};
  const authorization=request.headers.get('authorization')||'';const token=/^Bearer ([A-Za-z0-9_-]{43,128})$/i.exec(authorization)?.[1];
  const requester=token && await equalSecret(token,primary) ? REQUESTER : token && secondary!==undefined && await equalSecret(token,secondary) ? VERIFIER : null;
  if(!requester)return {response:error(401,-32600,'Authentication required',{'WWW-Authenticate':'Bearer'})};
  if(artifactId)return {artifactId,requester};
  const media=(request.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
  const supportedMedia=['application/json','application/a2a+json'].includes(media);
  let body;try{body=await readBounded(request);}catch{return {response:error(400,-32700,'Invalid body')};}if(body===null)return {response:error(413,-32600,'Request too large')};
  let payload;try{payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));}catch{
    if(!supportedMedia)return {response:error(415,-32005,'Unsupported content type')};
    return {response:error(400,-32700,'Invalid JSON')};
  }
  // Wrong HTTP media never reaches storage or dispatch; a bounded JSON body can supply the correlation ID.
  if(!supportedMedia)return {response:json({jsonrpc:'2.0',id:record(payload)&&payload.jsonrpc==='2.0'?rpcId(payload):null,error:{code:-32005,message:'Unsupported content type'}},415)};
  if(!compatibleVersion(request.headers.get('A2A-Version')??undefined))return {response:json({jsonrpc:'2.0',id:rpcId(payload),error:{code:-32009,message:'Unsupported A2A version'}},400)};
  return {payload,body,requester};
}
const record=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const own=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
const rpcId=p=>record(p)&&(typeof p.id==='string'||(typeof p.id==='number'&&Number.isFinite(p.id)))?p.id:null;
const pushMethods=new Set(['CreateTaskPushNotificationConfig','GetTaskPushNotificationConfig','ListTaskPushNotificationConfigs','DeleteTaskPushNotificationConfig']);
const unsupportedMethods=new Set(['SendStreamingMessage','SubscribeToTask','GetExtendedAgentCard']);
function unsupportedProtocolOperation(p){
  if(!record(p)||p.jsonrpc!=='2.0'||rpcId(p)===null||typeof p.method!=='string'||!record(p.params))return null;
  const reject=(code,message)=>({jsonrpc:'2.0',id:p.id,error:{code,message}});
  if(pushMethods.has(p.method))return reject(-32003,'Push notifications are not supported');
  if(unsupportedMethods.has(p.method))return reject(-32004,'Operation is not supported');
  if(p.method!=='SendMessage')return null;
  const m=p.params.message;
  if(!record(m)||m.role!=='ROLE_USER'||typeof m.messageId!=='string'||!m.messageId.trim()||m.messageId.length>256||!Array.isArray(m.parts)||m.parts.length<1||m.parts.length>20)return null;
  if(record(p.params.configuration)&&own(p.params.configuration,'taskPushNotificationConfig'))return null;
  // Only classify structurally valid parts. Malformed messages retain normal validation.
  for(const part of m.parts){
    if(!record(part)||['text','raw','url','data'].filter(k=>own(part,k)).length!==1||(own(part,'mediaType')&&typeof part.mediaType!=='string')||(own(part,'metadata')&&!record(part.metadata)))return null;
    if(['text','raw','url'].some(k=>own(part,k)&&typeof part[k]!=='string'))return null;
  }
  for(const part of m.parts){
    const media=typeof part.mediaType==='string'?part.mediaType.split(';')[0].trim().toLowerCase():null;
    if(own(part,'raw')||own(part,'url')||(media!==null&&media!==(own(part,'text')?'text/plain':'application/json')))return reject(-32005,'Message media type is not supported');
  }
  return null;
}
async function discoveryRepresentation(value) {
  const body=JSON.stringify(value);
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes(body)));
  const etag='"'+Array.from(digest,v=>v.toString(16).padStart(2,'0')).join('')+'"';
  return {body,etag};
}

export function makeIngress(buildCard,compatibleVersion,{requireSignedDiscovery=false}={}){
  // One in-memory representation per Worker isolate, never shared across deployments.
  // Keep a single in-flight promise so concurrent discovery does not reimport or resign.
  let discovery;
  return async(request,env)=>{
  if(env.STAGING_ORIGIN!==STAGING_ORIGIN)return error(503,-32603,'Staging configuration unavailable');
  const u=new URL(request.url);if(u.origin!==STAGING_ORIGIN||u.search||u.hash)return error(404,-32600,'Not found');
  if(u.pathname===CARD||u.pathname===A2A_AGENT_CARD_JWKS_PATH){
    if(!['GET','HEAD'].includes(request.method))return error(405,-32600,'GET or HEAD required',{Allow:'GET, HEAD'});
    // No fallback to the production binding, even when a staging binding is absent.
    const secret=env.STAGING_AGENT_CARD_SIGNING_JWK;
    const jwks=u.pathname===A2A_AGENT_CARD_JWKS_PATH;
    const unavailable=()=>error(503,-32603,'Staging Agent Card signing unavailable');
    let representation;
    try{
      if(secret===undefined&&!requireSignedDiscovery){
        // Pure unsigned harnesses may exercise legacy discovery; the Worker opts in to required signing.
        if(jwks)return error(404,-32600,'Not found');
        representation=await discoveryRepresentation(buildCard(STAGING_ORIGIN));
      }else{
        if(typeof secret!=='string'||!secret||secret.length>2048){discovery=undefined;return unavailable();}
        if(discovery?.secret!==secret){
          discovery={secret,result:(async()=>{
            const key=await importAgentCardSigningKey(secret);
            if(!key)throw Error('Missing staging signing key');
            const signed=await signAgentCard(buildCard(STAGING_ORIGIN),key,STAGING_ORIGIN+A2A_AGENT_CARD_JWKS_PATH);
            return Promise.all([discoveryRepresentation(signed),discoveryRepresentation(agentCardJwks(key))]);
          })()};
        }
        const entry=discovery, representations=await entry.result;
        if(discovery!==entry)return unavailable();
        representation=representations[jwks?1:0];
      }
    }catch{return unavailable();}
    const {body,etag}=representation;
    // Access-protected discovery can be revalidated but must not be shared-cached.
    const cardHeaders={...headers,'Cache-Control':'private, max-age=0, must-revalidate','Content-Type':'application/json',ETag:etag};
    const matches=(request.headers.get('If-None-Match')||'').split(',').some(v=>v.trim()==='*'||v.trim().replace(/^W\//,'')===etag);
    if(matches)return new Response(null,{status:304,headers:cardHeaders});
    return new Response(request.method==='HEAD'?null:body,{headers:cardHeaders});
  }
  const checked=await validate(request,env,compatibleVersion);if(checked.response)return checked.response;
  if(!env.A2A_STAGING_TASKS)return error(503,-32603,'Staging storage unavailable');
  const stub=env.A2A_STAGING_TASKS.get(env.A2A_STAGING_TASKS.idFromName('isolated-'+checked.requester+'-v1'));
  const forwarded=checked.artifactId?new Request(STAGING_ORIGIN+ARTIFACT_PATH+checked.artifactId,{method:request.method,headers:{Authorization:request.headers.get('authorization')}}):new Request(STAGING_ORIGIN+RPC,{method:'POST',headers:{Authorization:request.headers.get('authorization'),'Content-Type':request.headers.get('content-type'),'A2A-Version':request.headers.get('A2A-Version')||''},body:checked.body});
  try{return await stub.fetch(forwarded);}catch{return error(503,-32603,'Staging storage unavailable');}
};}
export function makeObjectHandler(storage,env,compatibleVersion,createHandler){
  initStore(storage);
  return async request=>{const checked=await validate(request,env,compatibleVersion);if(checked.response)return checked.response;
    try{
      if(checked.artifactId){
        const task=makeTaskDependencies(storage,checked.requester).getTask(checked.artifactId);
        const value=task?.result?.stagingArtifact?.localFile;
        if(task?.status!=='completed'||typeof value!=='string'||bytes(value).length>MAX_ARTIFACT_BYTES)return error(404,-32600,'Not found');
        const content=bytes(value);
        return new Response(request.method==='HEAD'?null:content,{headers:{...headers,'Content-Type':'application/octet-stream','Content-Disposition':'attachment','Content-Length':String(content.length)}});
      }
      const rejection=unsupportedProtocolOperation(checked.payload);
      if(rejection)return json(rejection);
      const payload=checked.payload;
      const deps=makeTaskDependencies(storage,checked.requester);
      const historyLength=historyLengthFor(payload);
      if(historyLength!==undefined&&record(payload)&&payload.jsonrpc==='2.0'&&rpcId(payload)!==null&&
        (!Number.isInteger(historyLength)||historyLength<0||historyLength>2147483647)){
        return json({jsonrpc:'2.0',id:rpcId(payload),error:{code:-32602,message:'historyLength must be a non-negative 32-bit integer'}});
      }
      let handlerDeps=deps;
      if(record(payload)&&payload.jsonrpc==='2.0'&&rpcId(payload)!==null&&payload.method==='SendMessage'&&record(payload.params)&&record(payload.params.message)){
        const configuration=payload.params.configuration;
        if(own(payload.params,'configuration')&&(!record(configuration)||
          (own(configuration,'returnImmediately')&&typeof configuration.returnImmediately!=='boolean'))){
          return json({jsonrpc:'2.0',id:rpcId(payload),error:{code:-32602,message:'Invalid SendMessage configuration'}});
        }
        const blocking=configuration?.returnImmediately!==true;
        handlerDeps={...deps,createTask:input=>deps.createTask(input,{blocking})};
        const message=payload.params.message;
        const hasDirectMarker=Array.isArray(message.parts)&&message.parts.some(part=>record(part)&&record(part.data)&&part.data.operation===DIRECT_OPERATION);
        const existing=hasDirectMarker&&typeof message.messageId==='string'&&message.messageId.length<=256&&deps.getTaskForIdempotencyKey(message.messageId,checked.requester);
        if(existing){
          // Reapply the previous parser and authorization checks. A historical
          // marker was ordinary data, not a request to create a direct reply.
          const legacy={...deps,describeSingleDataPart:data=>renderArtifact([{data}])?'Render staging artifact':undefined,createDirectMessage:undefined,createTask:deps.replayStoredTask};
          return json(addTaskHistory(addRenderedArtifacts(await createHandler(legacy)(payload),payload,deps),payload,deps));
        }
        try{
          renderArtifact(message.parts);
          if(directPart(message.parts)&&(own(message,'taskId')||own(message,'contextId')))throw Error('Direct replies do not accept task context');
        }catch{return json({jsonrpc:'2.0',id:rpcId(payload),error:{code:-32602,message:'Invalid staging render or direct-message request'}});}
      }
      const result=await createHandler(handlerDeps)(payload);
      return json(addTaskHistory(addRenderedArtifacts(result,payload,deps),payload,deps));
    }catch{return error(500,-32603,'Staging request failed');}
  };
}
