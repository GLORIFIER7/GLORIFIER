import {recoveryAcknowledged} from './dispatcher-interruption-recovery.mjs';
import {createHash} from 'node:crypto';
import {readCodexMissionBinding,validCodexGrantBinding} from './dispatcher-codex-standing-scope.mjs';
import {isReviewedDispatcherRecipe} from './dispatcher-recipe-catalog.mjs';
const repo='GLORIFIER7/GLORIFIER', owner='github:32674233';
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const mission=v=>typeof v==='string'&&/^mission-coding-[a-f0-9]{64}$/.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const fail=()=>{throw Error('SCHEDULER_CANDIDATE_DENIED');};
const fingerprint=c=>createHash('sha256').update(JSON.stringify(c)).digest('hex');
const identity=(c,r)=>c?.missionId===r.missionId&&c.base===r.base&&c.recipeId===r.recipeId;

// Classify scheduler health separately from the dispatcher protocol status. A
// pre-claim denial never authorizes work; it must not mask a later valid repair.
function tickOutcome(result){
  let preClaimDenied=0,terminal=null;
  const outcome=(status,failed)=>({status,failed,preClaimDenied});
  if(result?.status!=='TICK_COMPLETE'||!Array.isArray(result.results))return outcome('FAILED',true);
  for(const item of result.results){
    if(terminal!==null)return outcome('FAILED',true);
    if(item?.status==='NOT_ELIGIBLE')continue;
    if(item?.status==='DENIED'&&item.preClaim===true){preClaimDenied++;continue;}
    if(item?.status==='SIGNED_DRAFT_VERIFIED'&&Number.isSafeInteger(item.pr)&&item.pr>0&&sha(item.head))terminal='PUBLISHED';
    else if(item?.status==='ALREADY_APPLIED')terminal='ALREADY_APPLIED';
    else return outcome('FAILED',true);
  }
  return terminal!==null?outcome(terminal,false):preClaimDenied?outcome('BLOCKED',true):outcome('IDLE',false);
}

// This read-only admission check is also run before constructing the ledger.
export async function checkSchedulerStartup({sourceSha,readMain}){
  if(!sha(sourceSha)||typeof readMain!=='function')throw Error('SCHEDULER_SOURCE_DENIED');
  let m;
  try{m=await readMain();}catch(cause){throw Error('SCHEDULER_SOURCE_DENIED',{cause});}
  if(!sha(m?.sha)||m.verified!==true||m.reason!=='valid')throw Error('SCHEDULER_SOURCE_DENIED');
  return m.sha===sourceSha;
}

// Reuse the dispatcher core and existing mission store; no new authority or ledger.
export async function runSchedulerTick(d){
  if(d?.enabled!==true)return {status:'DISABLED',merged:false,fullyVerified:false};
  const m=await d.readMain();
  if(!sha(d.sourceSha)||m?.sha!==d.sourceSha||m.verified!==true||m.reason!=='valid')throw Error('SCHEDULER_SOURCE_DENIED');
  const recovered=await d.recoverExpired();
  if(!Number.isSafeInteger(recovered)||recovered<0)throw Error('SCHEDULER_RECOVERY_INCOMPLETE');
  // One claim per tick. Keep the publication scope separate from consumed proof.
  let prepared, verified, publication;
  const requestOk=r=>mission(r?.missionId)&&r.base===d.sourceSha&&isReviewedDispatcherRecipe(r.recipeId);
  const candidateOk=(c,r)=>identity(c,r)&&c.status==='candidate-created'&&hash(c.digest)&&Array.isArray(c.changes)&&c.baselinePassed===true&&c.redReproduced===true&&c.greenPassed===true;
  const result=await d.dispatchTick({enabled:true,workerId:d.workerId,store:d.store,now:d.now,readMain:d.readMain,verifyCodexAdmission:d.verifyCodexAdmission,
    getAuthorization:async r=>{const g=await d.getAuthorization(r);return isReviewedDispatcherRecipe(g?.recipeId)?g:null;},
    prepare:async r=>{
      if(publication)fail();
      prepared=undefined;verified=undefined;
      if(!requestOk(r))fail();
      const c=await d.withCheckout(checkout=>d.prepare(checkout,r));
      if(c?.status==='already-applied')return c;
      if(!candidateOk(c,r))fail();prepared={request:Object.freeze({...r}),fingerprint:fingerprint(c),digest:c.digest};return c;
    },
    verifyCandidate:async c=>{
      verified=undefined;
      if(publication||!prepared||fingerprint(c)!==prepared.fingerprint)return false;
      const ok=await d.withCheckout(checkout=>d.verify(checkout,prepared.request,c));
      if(ok===true)verified=prepared.fingerprint;
      return ok===true;
    },
    publish:async(c,fence)=>{
      if(publication||!verified||verified!==fingerprint(c)||!identity(c,fence)||fence.digest!==c.digest)fail();
      publication=Object.freeze({request:prepared.request,digest:prepared.digest});
      prepared=undefined;verified=undefined;
      return d.publish(c,fence);
    },
    readPublication:async(fence,written)=>{if(!publication||!identity(fence,publication.request)||fence.digest!==publication.digest)fail();return d.readPublication(fence,written);}
  });
  return {...result,recovered,outcome:tickOutcome(result),merged:false,fullyVerified:false};
}

// Expired work is quarantined, never replayed. CAS prevents overwriting a renewal.
export async function quarantineExpired({rows,store,now}){
  if(!Number.isSafeInteger(now)||!Array.isArray(rows)||rows.length>100)throw Error('SCHEDULER_RECOVERY_INCOMPLETE');
  for(const row of rows){
    const p=row?.dispatcher;
    if(!mission(row?.id)||row.requester!==owner||(row.title!=='GitHub fix #471'&&!validCodexGrantBinding(p?.codexScope,readCodexMissionBinding(row)))||row.status!=='executing'||
       !Number.isSafeInteger(row.version)||!row.leaseOwner||!Number.isFinite(Date.parse(row.leaseExpiresAt))||Date.parse(row.leaseExpiresAt)>now||
       !['preparing','publishing'].includes(p?.phase)||!sha(p.base)||![1,2].includes(p.attempts))throw Error('SCHEDULER_RECOVERY_INCOMPLETE');
    // Unknown recipes are quarantined as data, never authorized or replayed.
    const reviewed=isReviewedDispatcherRecipe(p.recipeId);
    const at=new Date(now).toISOString();
    const event={schemaVersion:1,missionId:row.id,repository:repo,base:p.base,recipeId:reviewed?p.recipeId:null,grantId:p.grantId,workerId:row.leaseOwner,attempt:p.attempts,maximumCostMicrousd:0,phase:'quarantined',outcome:reviewed?'RECONCILIATION_REQUIRED':'UNREVIEWED_RECIPE_QUARANTINED',at,...(reviewed&&hash(p.digest)?{candidateDigest:p.digest}:{})};
    const next={...row,status:'reconciliation-required',verificationState:'reconciliation-required',updatedAt:at,dispatcher:{...p,phase:'quarantined',provenance:[...(Array.isArray(p.provenance)?p.provenance.slice(-4):[]),event]}};
    delete next.leaseOwner;delete next.leaseExpiresAt;delete next.nextRunAt;
    if(!recoveryAcknowledged(await store.save(next,row.version),next,row.version))throw Error('SCHEDULER_RECOVERY_INCOMPLETE');
  }
  return rows.length;
}
