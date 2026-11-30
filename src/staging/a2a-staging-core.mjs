// Staging only. No production binding, provider invocation, or network egress.
export const STAGING_ORIGIN = 'https://glorifier-a2a-staging.glorifier.workers.dev';
const RPC = '/api/a2a/v1';
const CARD = '/.well-known/agent-card.json';
const MAX_BYTES = 65536;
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
const rows = (storage,query,...args) => storage.sql.exec(query,...args).toArray();
const decode = row => row ? JSON.parse(row.task_json) : null;

export function initStore(storage) {
  rows(storage,`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, requester TEXT NOT NULL, replay_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, task_json TEXT NOT NULL,
    UNIQUE(requester,replay_key))`);
}

export function makeTaskDependencies(storage, requesterAgentId, maxTasks=512) {
  if (!requesterAgentId || !Number.isInteger(maxTasks) || maxTasks<1 || maxTasks>512) throw Error('Invalid staging storage scope');
  const find = id => rows(storage,'SELECT * FROM tasks WHERE id=? AND requester=?',id,requesterAgentId)[0];
  const replay = key => rows(storage,'SELECT * FROM tasks WHERE requester=? AND replay_key=?',requesterAgentId,key)[0];
  const invalidCursor = () => namedError('A2AInvalidPageTokenError','Invalid staging page token');
  return {
    requesterAgentId,
    createTask(input) {
      if(input.requesterAgentId!==requesterAgentId || input.capability!=='a2a-message-intake' || typeof input.idempotencyKey!=='string' || !input.idempotencyKey.trim() || input.idempotencyKey.length>256 || typeof input.objective!=='string' || !input.objective.trim()) throw Error('Invalid staging task');
      const fp=fingerprint(input);
      if(bytes(fp).length>MAX_BYTES) throw Error('Staging task too large');
      return storage.transactionSync(()=>{
        const previous=replay(input.idempotencyKey);
        if(previous){if(previous.fingerprint!==fp) throw namedError('A2AIdempotencyConflictError','Replay payload differs');return decode(previous);}
        if(input.parentTaskId){const parent=decode(find(input.parentTaskId));if(!parent || parent.parentTaskId)throw Error('Unknown staging context');}
        if(rows(storage,'SELECT COUNT(*) AS n FROM tasks WHERE requester=?',requesterAgentId)[0].n>=maxTasks)throw Error('Staging task limit reached');
        const task={id:crypto.randomUUID(),requesterAgentId,capability:input.capability,objective:input.objective,status:'queued',updatedAt:new Date().toISOString(),parentTaskId:input.parentTaskId??null};
        rows(storage,'INSERT INTO tasks (id,requester,replay_key,fingerprint,task_json) VALUES (?,?,?,?,?)',task.id,requesterAgentId,input.idempotencyKey,fp,JSON.stringify(task));
        return task;
      });
    },
    getTask:id=>decode(find(id)),
    getTaskForIdempotencyKey:(key,requester)=>requester===requesterAgentId?decode(replay(key)):null,
    cancelTask(id,requester){
      if(requester!==requesterAgentId)return null;
      return storage.transactionSync(()=>{
        const task=decode(find(id));if(!task || task.status!=='queued')return task;
        const canceled={...task,status:'canceled',updatedAt:new Date().toISOString()};
        rows(storage,'UPDATE tasks SET task_json=? WHERE id=? AND requester=?',JSON.stringify(canceled),id,requesterAgentId);return canceled;
      });
    },
    listTasks(input){
      const {pageSize,pageToken,contextId,statuses,statusTimestampAfter}=input;
      if(!Number.isInteger(pageSize)||pageSize<1||pageSize>100)throw invalidCursor();
      const scope=JSON.stringify([requesterAgentId,contextId??null,statuses??null,statusTimestampAfter??null]);
      const tasks=rows(storage,'SELECT task_json FROM tasks WHERE requester=? ORDER BY id',requesterAgentId).map(decode).filter(t=>(!contextId || (t.parentTaskId||t.id)===contextId)&&(!statuses||statuses.includes(t.status))&&(!statusTimestampAfter||Date.parse(t.updatedAt)>=Date.parse(statusTimestampAfter)));
      let start=0;
      if(pageToken){try{const cursor=JSON.parse(pageToken);if(cursor.scope!==scope||typeof cursor.after!=='string'||Object.keys(cursor).length!==2)throw invalidCursor();if(!find(cursor.after))throw invalidCursor();const i=tasks.findIndex(t=>t.id>cursor.after);start=i<0?tasks.length:i;}catch{throw invalidCursor();}}
      const page=tasks.slice(start,start+pageSize);
      return {tasks:page,nextPageToken:start+page.length<tasks.length?JSON.stringify({scope,after:page.at(-1).id}):'',pageSize,totalSize:tasks.length};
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
  const u=new URL(request.url);if(u.origin!==STAGING_ORIGIN||u.search||u.hash||u.pathname!==RPC)return {response:error(404,-32600,'Not found')};
  if(request.method!=='POST')return {response:error(405,-32600,'POST required',{Allow:'POST'})};
  const authorization=request.headers.get('authorization')||'';const token=/^Bearer ([A-Za-z0-9_-]{43,128})$/i.exec(authorization)?.[1];
  const requester=token && await equalSecret(token,primary) ? REQUESTER : token && secondary!==undefined && await equalSecret(token,secondary) ? VERIFIER : null;
  if(!requester)return {response:error(401,-32600,'Authentication required',{'WWW-Authenticate':'Bearer'})};
  if(!compatibleVersion(request.headers.get('A2A-Version')??undefined))return {response:error(400,-32600,'Unsupported A2A version')};
  const media=(request.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();if(!['application/json','application/a2a+json'].includes(media))return {response:error(415,-32600,'Unsupported content type')};
  let body;try{body=await readBounded(request);}catch{return {response:error(400,-32700,'Invalid body')};}if(body===null)return {response:error(413,-32600,'Request too large')};
  try{return {payload:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body)),body,requester};}catch{return {response:error(400,-32700,'Invalid JSON')};}
}
export function makeIngress(buildCard,compatibleVersion){return async(request,env)=>{
  if(env.STAGING_ORIGIN!==STAGING_ORIGIN)return error(503,-32603,'Staging configuration unavailable');
  const u=new URL(request.url);if(u.origin!==STAGING_ORIGIN||u.search||u.hash)return error(404,-32600,'Not found');
  if(u.pathname===CARD){if(!['GET','HEAD'].includes(request.method))return error(405,-32600,'GET or HEAD required',{Allow:'GET, HEAD'});if(request.method==='HEAD')return new Response(null,{headers:{...headers,'Content-Type':'application/json'}});return json(buildCard(STAGING_ORIGIN));}
  const checked=await validate(request,env,compatibleVersion);if(checked.response)return checked.response;
  if(!env.A2A_STAGING_TASKS)return error(503,-32603,'Staging storage unavailable');
  const stub=env.A2A_STAGING_TASKS.get(env.A2A_STAGING_TASKS.idFromName('isolated-'+checked.requester+'-v1'));
  const forwarded=new Request(STAGING_ORIGIN+RPC,{method:'POST',headers:{Authorization:request.headers.get('authorization'),'Content-Type':request.headers.get('content-type'),'A2A-Version':request.headers.get('A2A-Version')||''},body:checked.body});
  try{return await stub.fetch(forwarded);}catch{return error(503,-32603,'Staging storage unavailable');}
};}
export function makeObjectHandler(storage,env,compatibleVersion,createHandler){
  initStore(storage);
  return async request=>{const checked=await validate(request,env,compatibleVersion);if(checked.response)return checked.response;
    try{return json(await createHandler(makeTaskDependencies(storage,checked.requester))(checked.payload));}catch{return error(500,-32603,'Staging request failed');}
  };
}
