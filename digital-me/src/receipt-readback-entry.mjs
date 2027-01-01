// Read-only receipt readback for one Digital Me mission requested by the owner.
// It lets an independent reviewer read the durable mission record from a public
// GitHub-hosted log produced by reviewed code on signed main, without a database
// login of their own. It reuses the scheduler's existing dispatcher login inside a
// READ ONLY transaction, never writes, grants, publishes or reruns anything, and
// prints only allow-listed, format-checked fields (no objective text, errors,
// leases or secrets) plus a SHA-256 of the canonical receipt.
import {createHash} from 'node:crypto';
import {appendFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const repo='GLORIFIER7/GLORIFIER',ownerId='32674233',owner='github:32674233';
export const readbackRole='digital_me_dispatcher_login';
export const readbackHost='ep-wild-tree-b5yekavc.c-7.us-east-2.aws.neon.tech';
const deny=()=>{throw Error('RECEIPT_READBACK_DENIED');};
const requireThat=v=>{if(!v)deny();};

const is={
  sha:v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v),
  hex64:v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),
  time:v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(v)&&Number.isFinite(Date.parse(v)),
  label:v=>typeof v==='string'&&/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v),
  count:v=>Number.isSafeInteger(v)&&v>=0,
  bool:v=>typeof v==='boolean',
  missionId:v=>typeof v==='string'&&/^mission-coding-[a-f0-9]{64}$/.test(v),
  grantId:v=>typeof v==='string'&&/^digital-me-(grant|standing-[a-f0-9]{32})-[a-f0-9]{64}$/.test(v),
  workerId:v=>typeof v==='string'&&/^github-run-\d{1,20}$/.test(v),
  repository:v=>v===repo,
  checkIds:v=>Array.isArray(v)&&v.length<=20&&v.every(n=>Number.isSafeInteger(n)&&n>0),
  evidenceRef:v=>typeof v==='string'&&
    /^https:\/\/github\.com\/GLORIFIER7\/GLORIFIER\/(pull\/[1-9]\d{0,9}|commit\/[a-f0-9]{40})$/.test(v),
};
const dispatcherFields={phase:is.label,recipeId:is.label,grantId:is.grantId,base:is.sha,head:is.sha,pr:is.count,
  digest:is.hex64,attempts:is.count,mergeSha:is.sha};
const eventFields={schemaVersion:is.count,missionId:is.missionId,repository:is.repository,phase:is.label,outcome:is.label,
  at:is.time,workerId:is.workerId,attempt:is.count,recipeId:is.label,grantId:is.grantId,base:is.sha,head:is.sha,pr:is.count,
  candidateDigest:is.hex64,mergeSha:is.sha,mainSha:is.sha,mergedAt:is.time,reviewerId:is.count,mergedById:is.count,checkIds:is.checkIds,
  maximumCostMicrousd:is.count,signatureVerified:is.bool,ciJobsCreated:is.bool,protectedSourceVerified:is.bool,
  repairRuntimeVerified:is.bool,recovered:is.bool,publication:is.label,mergedHead:is.sha};
const candidateFields={baselinePassed:is.bool,redReproduced:is.bool,greenPassed:is.bool,independentVerifierPassed:is.bool};

// Preserve fixed historical omission labels for known schema fields. Unknown keys
// may contain confidential text, so publish only their count at the known path.
function pick(source,fields,path,omitted,knownOmissions=[]){
  const out={};
  if(!source||typeof source!=='object'||Array.isArray(source))return out;
  let unknownFields=0;
  for(const [key,value] of Object.entries(source)){
    if(Object.hasOwn(fields,key)){
      if(fields[key](value))out[key]=Array.isArray(value)?[...value]:value;
      else omitted.add(path+key);
    }else if(knownOmissions.includes(key))omitted.add(path+key);
    else unknownFields++;
  }
  if(unknownFields)omitted.add(path+'unknownFields:'+unknownFields);
  return out;
}

const isObject=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const byCodeUnit=(a,b)=>(a<b?-1:a>b?1:0);

export function canonical(value){
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.keys(value).sort(byCodeUnit).map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
  return JSON.stringify(value);
}

// Attribution only for a mission that passed the dispatcher's Codex path: the stored
// objective has the Codex proposal shape that intake writes after verifying the Codex
// bot through GitHub, AND the dispatcher saved a codexScope matching it, which it does
// only after its own binding check and live verifyCodexAdmission pass. Owner-lane
// missions have no AI collaborator and get none. Fixed values only; nothing is copied
// from objective text. `admission` is dispatcher-codex-standing-scope.mjs, loaded by
// runReceiptReadback after the database URL is removed; without it there is no attribution.
function codexAttribution(row,admission){
  if(typeof admission?.readCodexMissionBinding!=='function'||typeof admission.validCodexGrantBinding!=='function')return {};
  const codex=admission.readCodexMissionBinding(row);
  const p=row.dispatcher;
  const scope=p&&typeof p==='object'&&!Array.isArray(p)&&Object.hasOwn(p,'codexScope')?p.codexScope:undefined;
  return codex&&codex.missionId===row.id&&admission.validCodexGrantBinding(scope,codex)===true
    ?{attribution:{collaboratorId:'codex',intent:'fix'}}:{};
}

export function buildReceipt(row,admission){
  if(!row||typeof row!=='object'||!is.missionId(row.id)||row.requester!==owner)throw Error('RECEIPT_READBACK_DENIED');
  const omitted=new Set();
  // A stored container of the wrong type is withheld whole, so it is named whole. A stored null counts, as in pick.
  const typed=(value,ok,path,empty)=>{
    if(ok(value))return value;
    if(value!==undefined)omitted.add(path);
    return empty;
  };
  const {provenance:stored,...flat}=typed(row.dispatcher,isObject,'dispatcher',{});
  const dispatcher=pick(flat,dispatcherFields,'dispatcher.',omitted,['note','codexScope']);
  // Keep the last five events, but name each by its position in the stored array.
  const all=typed(stored,Array.isArray,'dispatcher.provenance',[]),start=Math.max(0,all.length-5);
  if(start>0)omitted.add(`dispatcher.provenance[0..${start-1}]`);
  const provenance=all.slice(start).map((event,offset)=>{
    const path=`dispatcher.provenance[${start+offset}]`;
    if(!isObject(event)){omitted.add(path);return {};}
    const {candidateVerification:checks,...fields}=event;
    const picked=pick(fields,eventFields,path+'.',omitted,['error']);
    if(checks!==undefined){
      if(!isObject(checks))omitted.add(path+'.candidateVerification');
      picked.candidateVerification=pick(checks,candidateFields,path+'.candidateVerification.',omitted,['log']);
    }
    return picked;
  });
  const evidenceRefs=typed(row.evidenceRefs,Array.isArray,'evidenceRefs',[]).filter((ref,i)=>{
    if(is.evidenceRef(ref))return true;
    omitted.add(`evidenceRefs[${i}]`);
    return false;
  });
  const attribution=codexAttribution(row,admission);
  const receipt={schemaVersion:1,repository:repo,missionId:row.id,requester:row.requester,...attribution,
    status:typed(row.status,is.label,'status',null),
    version:typed(row.version,is.count,'version',null),
    verificationState:typed(row.verificationState,is.label,'verificationState',null),
    updatedAt:typed(row.updatedAt,is.time,'updatedAt',null),
    dispatcher:{...dispatcher,provenance},evidenceRefs,omitted:[...omitted].sort(byCodeUnit)};
  const text=canonical(receipt);
  return {receipt,receiptCanonical:text,receiptSha256:createHash('sha256').update(text).digest('hex')};
}

// Explicit throws keep the parsed values definitely assigned for static analysis.
function parseUrl(value){try{return new URL(value);}catch{throw Error('RECEIPT_READBACK_DENIED');}}
function decodePassword(value){try{return decodeURIComponent(value);}catch{throw Error('RECEIPT_READBACK_DENIED');}}

export function readbackConnectionOptions(value){
  requireThat(typeof value==='string'&&value.length>0);
  const u=parseUrl(value);
  requireThat(['postgres:','postgresql:'].includes(u.protocol)&&u.hostname===readbackHost&&(!u.port||u.port==='5432')&&
    u.username===readbackRole&&u.password&&u.pathname==='/glorifier'&&!u.hash);
  requireThat([...u.searchParams.keys()].every(k=>['sslmode','channel_binding'].includes(k))&&
    u.searchParams.getAll('sslmode').length<=1&&u.searchParams.getAll('channel_binding').length<=1&&
    [null,'require','verify-full'].includes(u.searchParams.get('sslmode'))&&
    [null,'require','prefer'].includes(u.searchParams.get('channel_binding')));
  // WHATWG URL keeps the password percent-encoded; a malformed escape is denied.
  const password=decodePassword(u.password);
  return Object.freeze({host:readbackHost,port:5432,database:'glorifier',user:readbackRole,password,
    ssl:{rejectUnauthorized:true,servername:readbackHost},enableChannelBinding:true,connectionTimeoutMillis:10000,
    query_timeout:8000,statement_timeout:8000,application_name:'digital-me-receipt-readback'});
}

async function readMissionRow(options,missionId){
  // Loaded lazily so offline contract tests never need a database driver.
  const {default:pg}=await import('pg');
  const client=new pg.Client(options);
  // Without a listener, a dropped connection ends the process before its failure is classified.
  client.on('error',()=>{});
  try{
    await client.connect();
    const stream=client.connection.stream;
    requireThat(stream.encrypted===true&&stream.authorized===true&&['TLSv1.2','TLSv1.3'].includes(stream.getProtocol()));
    const {rows:[who]}=await client.query('SELECT current_user AS role, session_user AS session_role, current_database() AS db');
    requireThat(who?.role===readbackRole&&who.session_role===readbackRole&&who.db==='glorifier');
    await client.query('BEGIN READ ONLY');
    try{
      await client.query("SELECT set_config('glorifier.requester',$1,true),set_config('glorifier.allow_all','false',true)",[owner]);
      const {rows}=await client.query(`SELECT id, payload FROM public.glorifier_autopilot_missions
        WHERE id=$1 AND requester=$2 LIMIT 2`,[missionId,owner]);
      await client.query('ROLLBACK');
      requireThat(rows.length<=1);
      return rows[0]?{id:rows[0].id,payload:rows[0].payload}:null;
    }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
  }finally{await client.end().catch(()=>{});}
}

const defaults=Object.freeze({readMissionRow});

// Only the owner's manual dispatch on signed main, first attempt, may run it.
export async function runReceiptReadback(env,overrides={}){
  const d={...defaults,...overrides};
  requireThat(env.GITHUB_REPOSITORY===repo&&env.GITHUB_REF==='refs/heads/main'&&env.GITHUB_RUN_ATTEMPT==='1'&&
    is.sha(env.GITHUB_SHA)&&/^\d+$/.test(env.GITHUB_RUN_ID??'')&&env.NODE_TLS_REJECT_UNAUTHORIZED!=='0'&&
    env.GITHUB_EVENT_NAME==='workflow_dispatch'&&env.GITHUB_ACTOR_ID===ownerId&&env.GITHUB_TRIGGERING_ACTOR==='GLORIFIER7');
  const missionId=env.DIGITAL_ME_RECEIPT_MISSION_ID;
  requireThat(is.missionId(missionId));
  const db=env.DIGITAL_ME_DISPATCHER_DATABASE_URL;
  delete env.DIGITAL_ME_DISPATCHER_DATABASE_URL;
  const found=await d.readMissionRow(readbackConnectionOptions(db),missionId);
  const base={sourceSha:env.GITHUB_SHA,runId:env.GITHUB_RUN_ID,missionId,readOnly:true,fullyVerified:false};
  if(!found)return {status:'RECEIPT_NOT_FOUND',...base};
  // The database column decides which row was read; a payload naming another id is refused.
  if(found.id!==missionId||found.payload?.id!==found.id)return {status:'RECEIPT_ID_MISMATCH',...base};
  // Loaded only now, after the database URL has left the environment.
  const admission=await import('./dispatcher-codex-standing-scope.mjs');
  return {status:'RECEIPT_READBACK',...base,...buildReceipt(found.payload,admission)};
}

// The log already holds the receipt when the summary is written, so a summary that
// fails gets its own label and never turns the same run into a denial.
export function reportReadback(result,summaryPath,{log=console.log,warn=console.error}={}){
  log(JSON.stringify(result));
  if(summaryPath&&result.receipt)try{
    appendFileSync(summaryPath,
      '## Digital Me receipt readback (read-only)\n\nsource `'+result.sourceSha+'`, run '+result.runId+'\n\nreceipt SHA-256 `'+
      result.receiptSha256+'` (over the canonical JSON below)\n\n```json\n'+result.receiptCanonical+'\n```\n');
  }catch{warn(JSON.stringify({status:'RECEIPT_SUMMARY_NOT_WRITTEN',readOnly:true}));}
  return result.status==='RECEIPT_READBACK';
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  try{
    if(!reportReadback(await runReceiptReadback(process.env),process.env.GITHUB_STEP_SUMMARY))process.exitCode=1;
  }catch{
    // Fixed label only; never echo an error message, which could carry a secret.
    console.error(JSON.stringify({status:'RECEIPT_READBACK_DENIED',readOnly:true,fullyVerified:false}));
    process.exitCode=1;
  }
}
