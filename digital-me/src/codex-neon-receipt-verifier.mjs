// Called only by a separately controlled verifier, never by the dispatcher.
// The narrowly privileged SQL functions own the transaction and enforce the login.
import {performance} from 'node:perf_hooks';
import {preflightCodexMergeReceipt} from './dispatcher-merge-reconciliation.mjs';

const outcome=status=>Object.freeze({status});
const matchesReceipt=(receipt,intent)=>receipt?.missionId===intent.missionId&&
  receipt.version===intent.expectedVersion+1&&receipt.pr===intent.pr&&receipt.head===intent.head&&
  receipt.mergeSha===intent.mergeSha&&receipt.candidateDigest===intent.candidateDigest;

// Advisory operator signal only: no category proves commit state or permits a retry.
// The caller may inject a separately controlled sink; the verifier never logs directly.
function reportFinalizationFailure(report,error){
  if(typeof report!=='function')return;
  let category='unknown';
  try{
    // Never read an inherited code, invoke a getter, or coerce an untrusted value.
    switch(Object.getOwnPropertyDescriptor(error,'code')?.value){
      case '42501': category='permission-denied'; break;
      case '22023': category='invalid-parameter'; break;
      case 'P0001': category='database-rejection'; break;
      case '08006': case 'ECONNRESET': case 'EPIPE': case 'ETIMEDOUT':
        category='transport-interruption'; break;
    }
  }catch{/* Hostile objects and nonstandard errors remain unknown. */}
  void Promise.resolve().then(()=>report(category)).catch(()=>{});
}

// Recovery requires the retained preflight intent. It never re-runs the write,
// derives authority from the existing receipt, or indicates that retry is safe.
export async function recoverCodexMergeReceipt({readbackClient,intent}){
  if(typeof readbackClient?.query!=='function'||!intent||
    !/^mission-coding-[a-f0-9]{64}$/.test(intent.missionId??'')||
    !Number.isSafeInteger(intent.expectedVersion)||intent.expectedVersion<1||
    intent.expectedVersion>=Number.MAX_SAFE_INTEGER)return outcome('indeterminate');
  try{
    const encoded=JSON.stringify(intent);
    if(!encoded||encoded.length>4096)return outcome('indeterminate');
    const submitted=JSON.parse(encoded);
    const {rows}=await readbackClient.query(
      'SELECT public.read_digital_me_codex_merge_receipt($1::jsonb) AS receipt',[encoded]);
    const receipt=Array.isArray(rows)&&rows.length===1?rows[0]?.receipt:null;
    // Missing evidence (including an older reader's 'absent') never proves non-commit.
    if(receipt?.status!=='committed'||!matchesReceipt(receipt,submitted))return outcome('indeterminate');
    return Object.freeze({status:'committed',missionId:receipt.missionId,version:receipt.version,
      pr:receipt.pr,head:receipt.head,mergeSha:receipt.mergeSha,candidateDigest:receipt.candidateDigest});
  }catch{return outcome('indeterminate');}
}

// The optional independently controlled telemetry sink observes this verifier
// attempt only. It is not a receipt, a retry signal, or an authority to write.
// Verifier wall time includes wait time; total compute, cost, and energy are
// unknown here. A recovered commit may already have been observed elsewhere.
export async function verifyAndFinalizeCodexReceipt(options){
  const report=options?.reportSustainabilityMeasurement;
  if(typeof report!=='function')return finalizeCodexReceipt(options);
  const started=performance.now();
  let result;
  try{
    result=await finalizeCodexReceipt(options);
    return result;
  }finally{
    const status=result?.status??'unconfirmed',recorded=status==='recorded';
    const measurement=Object.freeze({
      schemaVersion:1,scope:'independent-codex-receipt-verifier',
      status,newIndependentlyVerifiedOutcomes:recorded?1:0,
      receiptKey:recorded?result.missionId+':'+result.version:null,
      verifierElapsedMs:performance.now()-started,
      energyWh:null,costUsd:null,computeSeconds:null,
    });
    void Promise.resolve().then(()=>report(measurement)).catch(()=>{});
  }
}

async function finalizeCodexReceipt({
  client,missionId,now,sourceSha,readMerge,verifyRuntime,readbackClient,retainIntent,reportFinalizationDiagnostic,
}){
  if(typeof missionId!=='string'||!/^mission-coding-[a-f0-9]{64}$/.test(missionId)||
    typeof client?.query!=='function'||typeof sourceSha!=='string'||!(/^[a-f0-9]{40}$/).test(sourceSha)||
    !Number.isSafeInteger(now)||now<=0||typeof readMerge!=='function'||typeof verifyRuntime!=='function')
    throw Error('INDEPENDENT_CODEX_RECEIPT_INVALID');
  const recoveryEnabled=readbackClient!==undefined||retainIntent!==undefined;
  if(recoveryEnabled&&(typeof retainIntent!=='function'||typeof readbackClient?.query!=='function'||readbackClient===client))
    throw Error('INDEPENDENT_CODEX_RECEIPT_RECOVERY_CONFIGURATION');
  const readMission=async id=>{
    if(id!==missionId)throw Error('INDEPENDENT_CODEX_RECEIPT_SCOPE');
    let result;
    try{result=await client.query('SELECT public.read_digital_me_codex_review_mission($1::text) AS mission',[id]);}
    catch{throw Error('INDEPENDENT_CODEX_RECEIPT_MISSION_READ_FAILED');}
    const rows=result?.rows;
    if(!Array.isArray(rows)||rows.length!==1)throw Error('INDEPENDENT_CODEX_RECEIPT_READ');
    const mission=rows[0]?.mission;
    if(mission!=null&&mission.id!==id)throw Error('INDEPENDENT_CODEX_RECEIPT_SCOPE');
    return mission;
  };
  const observed=await readMission(missionId);
  if(observed==null)return Object.freeze({status:'pending'});
  const intent=await preflightCodexMergeReceipt({observed,readMission,now,sourceSha,readMerge,verifyRuntime});
  if(!intent||!Number.isSafeInteger(intent.expectedVersion+1))return Object.freeze({status:'pending'});
  // Opt-in only with a durable, independently controlled intent sink and a
  // separate verifier connection. A failed retention must precede any CAS.
  if(recoveryEnabled){
    try{if(await retainIntent(intent)!==true)throw Error();}
    catch{throw Error('INDEPENDENT_CODEX_RECEIPT_INTENT_RETENTION_FAILED');}
  }
  let rows;
  try{
    ({rows}=await client.query('SELECT public.finalize_digital_me_codex_merge_receipt($1::jsonb) AS receipt',[JSON.stringify(intent)]));
  }catch(error){
    reportFinalizationFailure(reportFinalizationDiagnostic,error);
    if(recoveryEnabled)return recoverCodexMergeReceipt({readbackClient,intent});
    throw Error('INDEPENDENT_CODEX_RECEIPT_FINALIZE_UNCONFIRMED');
  }
  const receipt=Array.isArray(rows)&&rows.length===1?rows[0]?.receipt:null;
  if(receipt?.status==='stale')return outcome('pending');
  if(!['recorded','already-recorded'].includes(receipt?.status)||!matchesReceipt(receipt,intent)){
    if(recoveryEnabled)return recoverCodexMergeReceipt({readbackClient,intent});
    throw Error('INDEPENDENT_CODEX_RECEIPT_UNCONFIRMED');
  }
  return Object.freeze({status:receipt.status,missionId:receipt.missionId,version:receipt.version,
    pr:receipt.pr,head:receipt.head,mergeSha:receipt.mergeSha,candidateDigest:receipt.candidateDigest});
}
