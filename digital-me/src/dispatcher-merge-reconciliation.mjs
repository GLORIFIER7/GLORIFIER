// Reconcile only durable, previously verified publications. No grant or publisher
// is used here: a completed historic repair is not a new execution request.
import {readCodexMissionBinding,validCodexGrantBinding} from './dispatcher-codex-standing-scope.mjs';
import {isReviewedDispatcherRecipe} from './dispatcher-recipe-catalog.mjs';
import {acceptedApproval} from './merge-approval.mjs';
const repo='GLORIFIER7/GLORIFIER',owner='github:32674233';
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const deny=()=>{throw Error('MERGE_RECONCILIATION_DENIED');};
const requireThat=v=>{if(!v)deny();};
// Only these fixed labels reach the log. A refusal without one says no more than that.
const REFUSALS=['MERGE_APPROVAL_NOT_PROVEN','MERGE_CHECKS_NOT_PROVEN','MERGED_SOURCE_CHANGED'];
const refusalReason=error=>REFUSALS.includes(error?.code)?error.code:'RECEIPT_EVIDENCE_DENIED';
// Present only when the independent reviewer approved and the Founder merged.
const mergedBy=proof=>proof.mergedById?{mergedById:proof.mergedById}:{};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function historicGrantMatches(row,p){
  const missionSuffix=row.id.slice(15);
  if(p.grantId==='digital-me-grant-'+missionSuffix)return row.title==='GitHub fix #471'&&!p.codexScope;
  const standing=typeof p.grantId==='string'&&/^digital-me-standing-[a-f0-9]{32}-([a-f0-9]{64})$/.exec(p.grantId);
  if(!standing||standing[1]!==missionSuffix)return false;
  if (p.codexScope) return validCodexGrantBinding(p.codexScope,readCodexMissionBinding(row)) &&
    p.recipeId===p.codexScope.recipeId&&p.base===p.codexScope.sourceSha&&
    p.attempts===1&&p.digest===p.codexScope.candidateDigest;
  return p.recipeId==='dispatcher-receipt-limit';
}
function validate(row){
  if(!row)throw Error('MERGE_RECONCILIATION_DENIED');
  const p=row.dispatcher;
  if(!p)throw Error('MERGE_RECONCILIATION_DENIED');
  requireThat(/^mission-coding-[a-f0-9]{64}$/.test(row.id??'')&&row.requester===owner&&(row.title==='GitHub fix #471'||p.codexScope)&&row.status==='blocked'&&positive(row.version)&&!row.leaseOwner&&!row.leaseExpiresAt&&['awaiting-review','awaiting-merge-proof'].includes(p.phase)&&isReviewedDispatcherRecipe(p.recipeId)&&sha(p.base)&&sha(p.head)&&p.base!==p.head&&positive(p.pr)&&hash(p.digest)&&[1,2].includes(p.attempts)&&historicGrantMatches(row,p)&&Array.isArray(p.provenance)&&p.provenance.length<=5);
  const match=e=>e?.schemaVersion===1&&e.missionId===row.id&&e.repository===repo&&e.base===p.base&&e.recipeId===p.recipeId&&e.grantId===p.grantId&&e.attempt===p.attempts&&e.maximumCostMicrousd===0&&e.candidateDigest===p.digest&&Number.isFinite(Date.parse(e.at));
  // A publication that was interrupted and then recovered keeps its quarantine receipts
  // between the two proofs. Nothing else may stand there.
  const intent=p.provenance.findLastIndex(e=>e?.outcome==='CANDIDATE_VERIFIED');
  const last=p.provenance.at(-1),candidate=p.provenance[intent];
  requireThat(p.provenance.slice(intent+1,-1).every(e=>match(e)&&e.phase==='quarantined'&&e.outcome==='RECONCILIATION_REQUIRED'));
  const recoveredOwner=last?.recovered===true&&!Object.hasOwn(p,'codexScope');
  const observed=p.phase==='awaiting-merge-proof';
  requireThat(observed
    ? recoveredOwner&&last.outcome==='MERGE_OBSERVED'&&sha(last.mergeSha)&&Date.parse(last.mergedAt)>=Date.parse(candidate?.at)&&Date.parse(last.mergedAt)<=Date.parse(last.at)
    : last?.outcome==='SIGNED_DRAFT_VERIFIED'||(recoveredOwner&&last.outcome==='SIGNED_PULL_VERIFIED'));
  requireThat(match(last)&&last.phase===p.phase&&last.head===p.head&&last.pr===p.pr&&last.signatureVerified===true&&last.ciJobsCreated===true&&match(candidate)&&candidate.outcome==='CANDIDATE_VERIFIED'&&candidate.phase==='publishing'&&['baselinePassed','redReproduced','greenPassed','independentVerifierPassed'].every(k=>candidate.candidateVerification?.[k]===true));
  return p;
}
async function readVerifiedMerge(row,p,{now,sourceSha,readMerge,verifyRuntime}){
  const proof=await readMerge({missionId:row.id,base:p.base,head:p.head,pr:p.pr,digest:p.digest,sourceSha,recipeId:p.recipeId});
  const last=p.provenance.at(-1),observed=p.phase==='awaiting-merge-proof';
  // An already merged PR still needs the full independent proof. It can predate the
  // recovery observation, never the verified publication intent or its exact merge.
  if(observed&&(proof?.mergeSha!==last.mergeSha||proof.mergedAt!==last.mergedAt))return null;
  if(proof?.status==='CLOSED_UNMERGED')return observed?null:{closed:true};
  if(proof?.status!=='MERGED'||proof.recipeId!==p.recipeId||proof.pr!==p.pr||proof.head!==p.head||proof.base!==p.base||proof.digest!==p.digest||proof.mainSha!==sourceSha||!sha(proof.mergeSha)||!acceptedApproval(proof,{founderOnly:Boolean(p.codexScope)})||proof.protectedSourceVerified!==true||!Array.isArray(proof.checkIds)||proof.checkIds.length!==6||!proof.checkIds.every(positive)||new Set(proof.checkIds).size!==6||!Number.isFinite(Date.parse(proof.mergedAt))||(!observed&&Date.parse(proof.mergedAt)<Date.parse(last.at))||Date.parse(proof.mergedAt)>now)return null;
  if(Object.hasOwn(proof,'mergedHead')&&!(sha(proof.mergedHead)&&proof.mergedHead!==p.head))return null;
  const bounded=Object.freeze({mergeSha:proof.mergeSha,mergedAt:proof.mergedAt,reviewerId:proof.reviewerId,
    ...mergedBy(proof),...(proof.mergedHead?{mergedHead:proof.mergedHead}:{}),checkIds:Object.freeze([...proof.checkIds])});
  if(await verifyRuntime({sourceSha,recipeId:p.recipeId})!==true)return null;
  return bounded;
}

function validReceiptRow(row){
  try{return validate(row);}catch{return null;}
}
async function readReceiptDependency(stage,operation){
  try{return await operation();}catch{throw Error('INDEPENDENT_CODEX_RECEIPT_'+stage+'_FAILED');}
}

// This builds a read-only compare-and-set intent; it is not an attestation or
// a write capability. Callers must be the separately approved verifier, and
// the database must independently enforce the role and every expected field.
export async function preflightCodexMergeReceipt({observed,readMission,now,sourceSha,readMerge,verifyRuntime}){
  requireThat(Number.isSafeInteger(now)&&now>0&&sha(sourceSha)&&typeof readMission==='function'&&typeof readMerge==='function'&&typeof verifyRuntime==='function');
  const snapshot=structuredClone(observed);
  const p=validReceiptRow(snapshot);
  if(!p?.codexScope)return null;
  const matches=live=>live?.id===snapshot.id&&live.version===snapshot.version&&live.objective===snapshot.objective&&same(validReceiptRow(live),p);
  const read=()=>readReceiptDependency('MISSION_READ',()=>readMission(snapshot.id));
  if(!matches(await read()))return null;
  const proof=await readVerifiedMerge(snapshot,p,{now,sourceSha,
    readMerge:request=>readReceiptDependency('MERGE_READ',()=>readMerge(request)),
    verifyRuntime:request=>readReceiptDependency('RUNTIME_VERIFY',()=>verifyRuntime(request))});
  if(!proof||proof.closed||!matches(await read()))return null;
  return Object.freeze({schemaVersion:1,repository:repo,missionId:snapshot.id,expectedVersion:snapshot.version,
    expectedStatus:'blocked',expectedPhase:'awaiting-review',recipeId:p.recipeId,grantId:p.grantId,
    base:p.base,head:p.head,pr:p.pr,candidateDigest:p.digest,sourceSha,checkedAt:new Date(now).toISOString(),
    mergeSha:proof.mergeSha,mergedAt:proof.mergedAt,reviewerId:proof.reviewerId,checkIds:proof.checkIds});
}

// Closing the draft without merging is how a reviewer refuses or cancels a mission. The
// mission ends there; the same repair needs a new admission and a new grant.
async function endClosedMission(row,p,{store,now,workerId}){
  const at=new Date(now).toISOString();
  const event={schemaVersion:1,missionId:row.id,repository:repo,base:p.base,recipeId:p.recipeId,grantId:p.grantId,workerId,attempt:p.attempts,maximumCostMicrousd:0,phase:'closed-unmerged',outcome:'DRAFT_CLOSED_UNMERGED',at,candidateDigest:p.digest,pr:p.pr,head:p.head};
  const next={...row,status:'failed',updatedAt:at,lastError:'DRAFT_CLOSED_UNMERGED',dispatcher:{...p,phase:'closed-unmerged',provenance:[...p.provenance.slice(-4),event]}};
  delete next.nextRunAt;delete next.leaseOwner;delete next.leaseExpiresAt;
  const saved=await store.save(next,row.version);
  if(!saved)return false;
  requireThat(saved.version===row.version+1&&saved.status==='failed');
  return true;
}

export async function reconcileMergedMissions({rows,store,now,sourceSha,workerId,readMerge,verifyRuntime}){
  requireThat(Array.isArray(rows)&&rows.length<=100&&Number.isSafeInteger(now)&&now>0&&sha(sourceSha)&&/^github-run-\d+$/.test(workerId)&&typeof store?.get==='function'&&typeof store?.save==='function'&&typeof readMerge==='function'&&typeof verifyRuntime==='function');
  let reconciled=0,pending=0,rejected=0,closed=0;const rejections={};
  for(const observed of rows){
    // A denied historic receipt must not starve unrelated missions. No raw
    // error, API payload, or unvalidated identifier is emitted.
    try{
      const p=validate(observed),row=await store.get(observed.id);
      if(!row||row.version!==observed.version){pending++;continue;}
      requireThat(same(row.dispatcher,p)&&row.status===observed.status);validate(row);
      // The scheduler's restricted dispatcher cannot attest independent
      // completion. Preserve the awaiting-review state for the evidence owner.
      if(p.codexScope){pending++;continue;}
      const proof=await readVerifiedMerge(row,p,{now,sourceSha,readMerge,verifyRuntime});
      if(!proof){pending++;continue;}
      if(proof.closed){if(await endClosedMission(row,p,{store,now,workerId}))closed++;else pending++;continue;}
      const at=new Date(now).toISOString(),event={schemaVersion:1,missionId:row.id,repository:repo,base:p.base,recipeId:p.recipeId,grantId:p.grantId,workerId,attempt:p.attempts,maximumCostMicrousd:0,phase:'merged-reconciled',outcome:'PROTECTED_MERGE_RECONCILED',at,candidateDigest:p.digest,pr:p.pr,head:p.head,mergeSha:proof.mergeSha,...(proof.mergedHead?{mergedHead:proof.mergedHead}:{}),mainSha:sourceSha,mergedAt:proof.mergedAt,reviewerId:proof.reviewerId,...mergedBy(proof),checkIds:proof.checkIds,protectedSourceVerified:true,repairRuntimeVerified:true};
      const next={...row,status:'completed',verificationState:'pending-external-evidence',updatedAt:at,dispatcher:{...p,phase:'merged-reconciled',mergeSha:proof.mergeSha,provenance:[...p.provenance.slice(-4),event]},evidenceRefs:[...new Set([...(Array.isArray(row.evidenceRefs)?row.evidenceRefs:[]),'https://github.com/'+repo+'/pull/'+p.pr,'https://github.com/'+repo+'/commit/'+proof.mergeSha])]};
      delete next.lastError;delete next.nextRunAt;delete next.leaseOwner;delete next.leaseExpiresAt;
      const saved=await store.save(next,row.version);
      if(!saved){pending++;continue;}
      requireThat(saved.version===row.version+1&&saved.status==='completed'&&saved.dispatcher?.mergeSha===proof.mergeSha);reconciled++;
    }catch(error){rejected++;const reason=refusalReason(error);rejections[reason]=(rejections[reason]??0)+1;}
  }
  return {reconciled,pending,rejected,closed,...(rejected?{rejections}:{})};
}
