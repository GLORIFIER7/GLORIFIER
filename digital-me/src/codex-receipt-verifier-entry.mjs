// Runnable entry for the independent Codex merge-receipt verifier (lifecycle steps
// 11-12: verify the merged outcome on signed main, then record a durable receipt).
// It is deliberately separate from the dispatcher: its own database login
// (digital_me_receipt_verifier_login), no App key, no GitHub write token, and only
// the narrowly privileged SQL functions from 20261206_00{1,2}. It never publishes,
// merges, grants, retries a write, or reads a secret value into output.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyAndFinalizeCodexReceipt} from './codex-neon-receipt-verifier.mjs';
import {createGithubEvidence,githubReadApi} from './dispatcher-github-evidence.mjs';
import {createAttestedReadApi} from './dispatcher-ruleset-attestation.mjs';
import {verifyReconciledRuntime} from './dispatcher-repair-recipes.mjs';
import {dispatcherFailureReason} from './dispatcher-failure-reason.mjs';

const repo='GLORIFIER7/GLORIFIER',ownerId='32674233';
export const verifierRole='digital_me_receipt_verifier_login';
export const verifierHost='ep-wild-tree-b5yekavc.c-7.us-east-2.aws.neon.tech';
const root=fileURLToPath(new URL('../../',import.meta.url));
const deny=()=>{throw Error('CODEX_RECEIPT_VERIFIER_DENIED');};
const requireThat=v=>{if(!v)deny();};
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);

// Same TLS and target pinning as the dispatcher, but a different, receipt-only login.
export function verifierConnectionOptions(value){
  requireThat(typeof value==='string'&&value.length>0);
  let u;try{u=new URL(value);}catch{deny();}
  requireThat(['postgres:','postgresql:'].includes(u.protocol)&&u.hostname===verifierHost&&(!u.port||u.port==='5432')&&
    u.username===verifierRole&&u.password&&u.pathname==='/glorifier'&&!u.hash);
  requireThat([...u.searchParams.keys()].every(k=>['sslmode','channel_binding'].includes(k))&&
    u.searchParams.getAll('sslmode').length<=1&&u.searchParams.getAll('channel_binding').length<=1&&
    [null,'require','verify-full'].includes(u.searchParams.get('sslmode'))&&
    [null,'require','prefer'].includes(u.searchParams.get('channel_binding')));
  return Object.freeze({host:verifierHost,port:5432,database:'glorifier',user:verifierRole,password:decodeURIComponent(u.password),
    ssl:{rejectUnauthorized:true,servername:verifierHost},enableChannelBinding:true,connectionTimeoutMillis:10000,
    query_timeout:8000,statement_timeout:8000,application_name:'digital-me-codex-receipt-verifier'});
}

async function connectVerifier(options){
  // Loaded lazily so offline contract tests never need a database driver.
  const {default:pg}=await import('pg');
  const client=new pg.Client(options);
  // Without a listener, a dropped connection ends the process before its failure is classified.
  client.on('error',()=>{});
  try{
    await client.connect();
    const stream=client.connection.stream;
    requireThat(stream.encrypted===true&&stream.authorized===true&&['TLSv1.2','TLSv1.3'].includes(stream.getProtocol()));
    const {rows:[r]}=await client.query('SELECT session_user AS session_role, current_database() AS db');
    requireThat(r?.session_role===verifierRole&&r.db==='glorifier');
    return client;
  }catch(error){await client.end().catch(()=>{});throw error instanceof Error?error:Error('CODEX_RECEIPT_VERIFIER_DENIED');}
}

function checkoutRuntime(base){
  const git=(...args)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.autocrlf=false',...args],
    {cwd:root,env:{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},timeout:60000,stdio:['ignore','pipe','pipe']});
  requireThat(git('rev-parse','HEAD').toString().trim()===base);
  requireThat(git('status','--porcelain','--untracked-files=no').toString().trim()==='');
  return async({sourceSha,recipeId})=>{
    if(sourceSha!==base)return false;
    const temp=mkdtempSync(join(tmpdir(),'glorifier-receipt-')),path=join(temp,'source');let added=false;
    try{git('worktree','add','--detach',path,base);added=true;return await verifyReconciledRuntime(path,{sourceSha,recipeId});}
    finally{try{if(added)git('worktree','remove','--force',path);}finally{rmSync(temp,{recursive:true,force:true});}}
  };
}

// Fixed labels only; never echo an error message, which could carry a secret.
export function verifierFailureReason(error){
  const message=error?.message;
  if(message==='CODEX_RECEIPT_VERIFIER_DENIED')return {reason:'policy_check'};
  if(typeof message==='string'&&/^INDEPENDENT_CODEX_RECEIPT_[A-Z_]{1,60}$/.test(message))return {reason:'receipt_check',stage:message};
  return dispatcherFailureReason(error);
}

const defaults=Object.freeze({connect:connectVerifier,githubReadApi,createAttestedReadApi,createGithubEvidence,
  verifyAndFinalizeCodexReceipt,checkoutRuntime,now:()=>Date.now()});

// Returns the printable result. Only the owner's manual dispatch, or a schedule,
// on signed main may run it; one mission per run, named by the caller.
export async function runCodexReceiptVerifier(env,overrides={}){
  const d={...defaults,...overrides};
  requireThat(env.GITHUB_REPOSITORY===repo&&env.GITHUB_REF==='refs/heads/main'&&env.GITHUB_RUN_ATTEMPT==='1'&&
    sha(env.GITHUB_SHA)&&/^\d+$/.test(env.GITHUB_RUN_ID??'')&&env.NODE_TLS_REJECT_UNAUTHORIZED!=='0');
  requireThat(env.GITHUB_EVENT_NAME==='schedule'||(env.GITHUB_EVENT_NAME==='workflow_dispatch'&&
    env.GITHUB_ACTOR_ID===ownerId&&env.GITHUB_TRIGGERING_ACTOR==='GLORIFIER7'));
  const missionId=env.DIGITAL_ME_RECEIPT_MISSION_ID;
  requireThat(typeof missionId==='string'&&/^mission-coding-[a-f0-9]{64}$/.test(missionId));
  const base=env.GITHUB_SHA,db=env.DIGITAL_ME_RECEIPT_VERIFIER_DATABASE_URL,token=env.GITHUB_TOKEN,encoded=env.DIGITAL_ME_RULESET_ATTESTATION;
  delete env.DIGITAL_ME_RECEIPT_VERIFIER_DATABASE_URL;delete env.GITHUB_TOKEN;delete env.DIGITAL_ME_RULESET_ATTESTATION;
  requireThat(typeof token==='string'&&token.length>0);
  requireThat(typeof encoded==='string'&&encoded.length>0&&encoded.length<=100000&&/^[A-Za-z0-9+/]+={0,2}$/.test(encoded));
  const options=verifierConnectionOptions(db);
  const attestation=JSON.parse(Buffer.from(encoded,'base64').toString('utf8'));
  const api=d.createAttestedReadApi({api:d.githubReadApi(token),attestation,sourceSha:base,runId:env.GITHUB_RUN_ID});
  // No candidate is published here, so no manifest can be resolved.
  const evidence=d.createGithubEvidence({api,resolveManifest:async()=>deny()});
  const main=await evidence.readMain();
  if(main?.sha!==base||main.verified!==true||main.reason!=='valid')
    return {status:'STALE_SIGNED_MAIN',missionId,recorded:false,fullyVerified:false};
  const runtime=d.checkoutRuntime(base);
  const verifyRuntime=async request=>await runtime(request)===true&&(await evidence.readMain()).sha===base;
  const client=await d.connect(options);
  try{
    const receipt=await d.verifyAndFinalizeCodexReceipt({client,missionId,now:d.now(),sourceSha:base,
      readMerge:evidence.readMergedReceipt,verifyRuntime});
    const recorded=['recorded','already-recorded'].includes(receipt?.status);
    return {...receipt,missionId,sourceSha:base,recorded,fullyVerified:false};
  }finally{await client.end().catch(()=>{});}
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  try{
    const result=await runCodexReceiptVerifier(process.env);
    console.log(JSON.stringify(result));
    if(!['recorded','already-recorded','pending'].includes(result.status))process.exitCode=1;
  }catch(error){
    console.error(JSON.stringify({status:'CODEX_RECEIPT_VERIFIER_DENIED',recorded:false,fullyVerified:false,...verifierFailureReason(error)}));
    process.exitCode=1;
  }
}
