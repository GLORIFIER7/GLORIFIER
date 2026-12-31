// Settles owner missions that stopped part-way: the runner died, its lease ran out, or
// GitHub's answer was lost. Before this module `reconciliation-required` was final, so one
// killed run retired its mission for good, even when nothing had left the ledger yet.
//
// The dispatcher records its publication intent in the ledger BEFORE its first outside
// write. That decides everything here:
//  - no intent recorded: nothing can have left the ledger, so the mission may be tried again;
//  - intent recorded: GitHub is read, never written, for the mission's one possible branch.
//    A verified draft is adopted as it stands. A verified partial result, or none, returns to
//    the bounded retry, whose publisher continues from what exists. Anything else is unclear
//    and stays quarantined, unchanged.
// Every write is a compare-and-set, so a worker that is still alive loses its claim instead
// of racing. No grant is read or issued, and no attempt is added to the two a mission has.
import {isDeepStrictEqual as same} from 'node:util';
import {isReviewedDispatcherRecipe} from './dispatcher-recipe-catalog.mjs';

const repo='GLORIFIER7/GLORIFIER',owner='github:32674233';
// A signed source merge must not activate new historical-row mutations. This
// opt-in is intentionally not supplied by any existing production workflow.
export async function runApprovedInterruptionRecovery({sourceSha,approvedSourceSha},recover){
  if(typeof sourceSha!=='string'||!(/^[a-f0-9]{40}$/).test(sourceSha)||approvedSourceSha!==sourceSha)
    return {status:'INTERRUPTION_RECOVERY_NOT_AUTHORIZED'};
  return recover();
}

export const MAX_ATTEMPTS=2;
export const MAX_SETTLEMENTS_PER_TICK=10;
// The publication lease is five minutes and is not renewed. The rest covers a GitHub request
// that was already on its way when the worker died.
export const PUBLICATION_SETTLE_MS=600_000;
const PARTIAL=Object.freeze({ABSENT:'PUBLICATION_NOT_STARTED',BRANCH_ONLY:'PUBLICATION_BRANCH_ONLY',COMMIT_ONLY:'PUBLICATION_COMMIT_ONLY'});
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const issuedAt=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)&&
  Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value?Date.parse(value):NaN;

// WorkerAutopilotMissionStore returns the actual payload from UPDATE ... RETURNING.
// A version alone does not confirm that the quarantine or evidence was preserved.
// JSONB keys may come back in a different order.
export function recoveryAcknowledged(saved,next,version){
  return saved?.version===version+1&&saved.id===next.id&&saved.requester===next.requester&&
    saved.status===next.status&&saved.verificationState===next.verificationState&&
    !saved.leaseOwner&&!saved.leaseExpiresAt&&!saved.nextRunAt&&
    same(saved.dispatcher,next.dispatcher)&&same(saved.evidenceRefs,next.evidenceRefs);
}

const ownGrant=(grantId,mission,recipeId)=>typeof grantId==='string'&&(grantId==='digital-me-grant-'+mission||
  recipeId==='dispatcher-receipt-limit'&&/^digital-me-standing-[a-f0-9]{32}-[a-f0-9]{64}$/.test(grantId)&&grantId.endsWith('-'+mission));

/** What the ledger alone proves about a stopped mission, or null when the row is not one. */
export function readInterruption(row,now){
  const d=row?.dispatcher;
  if(!positive(now)||!d||typeof row.id!=='string'||!/^mission-coding-[a-f0-9]{64}$/.test(row.id??'')||row.requester!==owner||row.title!=='GitHub fix #471'||
     !positive(row.version)||Object.hasOwn(d,'codexScope')||!isReviewedDispatcherRecipe(d.recipeId)||!sha(d.base)||
     !ownGrant(d.grantId,row.id.slice(15),d.recipeId)||
     !Number.isSafeInteger(d.attempts)||d.attempts<1||d.attempts>MAX_ATTEMPTS||!Array.isArray(d.provenance)||d.provenance.length>5)return null;
  const spent=d.attempts===MAX_ATTEMPTS;
  // The current attempt is a contiguous suffix. Do not filter out contradictory
  // receipts and turn a possible publication into a pre-publication retry.
  const first=d.provenance.findIndex(e=>e?.attempt===d.attempts);
  if(first<0||d.provenance.slice(0,first).some(e=>!positive(e?.attempt)||e.attempt>=d.attempts))return null;
  const events=d.provenance.slice(first),claim=events[0];
  if(!/^github-run-\d+$/.test(claim.workerId??'')||claim.phase!=='preparing'||claim.outcome!=='CLAIMED'||
     Object.hasOwn(claim,'candidateDigest')||events.some((e,i)=>e?.schemaVersion!==1||e.repository!==repo||
       e.missionId!==row.id||e.attempt!==d.attempts||e.workerId!==claim.workerId||e.maximumCostMicrousd!==0||
       e.base!==d.base||e.recipeId!==d.recipeId||e.grantId!==d.grantId||!(issuedAt(e.at)<=now)||
       (i>0&&issuedAt(e.at)<issuedAt(events[i-1].at))))return null;
  if(row.status==='blocked'){
    return spent&&d.phase==='retryable'&&!row.leaseOwner&&!row.leaseExpiresAt&&events.length===2&&
      events[1].phase==='retryable'&&['DENIED','CANDIDATE_REJECTED'].includes(events[1].outcome)&&
      !Object.hasOwn(d,'digest')&&!Object.hasOwn(events[1],'candidateDigest')?{kind:'exhausted',spent}:null;
  }
  if(!['preparing','publishing','quarantined'].includes(d.phase))return null;
  if(row.status==='executing'){
    if(d.phase==='quarantined'||row.leaseOwner!==claim.workerId||!(issuedAt(row.leaseExpiresAt)<=now))return null;
  }else if(row.status!=='reconciliation-required'||row.leaseOwner||row.leaseExpiresAt)return null;
  if(d.phase==='quarantined'){
    const last=events.pop();
    if(last.phase!=='quarantined'||last.outcome!=='RECONCILIATION_REQUIRED'||last.candidateDigest!==d.digest)return null;
  }
  if(!Object.hasOwn(d,'digest')){
    return d.phase!=='publishing'&&events.length===1?{kind:'before-publication',spent}:null;
  }
  const intent=events[1];
  if(d.phase==='preparing'||events.length!==2||intent.phase!=='publishing'||intent.outcome!=='CANDIDATE_VERIFIED'||
     !hash(d.digest)||intent.candidateDigest!==d.digest||
     !['baselinePassed','redReproduced','greenPassed','independentVerifierPassed'].every(k=>intent.candidateVerification?.[k]===true))return null;
  const at=issuedAt(intent.at);
  return {kind:'publication',spent,intentAt:at,settled:now-at>=PUBLICATION_SETTLE_MS};
}

function settle(row,{now,workerId,phase,status,outcome,extra={},details={}}){
  const d=row.dispatcher,at=new Date(now).toISOString();
  const event={schemaVersion:1,missionId:row.id,repository:repo,base:d.base,recipeId:d.recipeId,grantId:d.grantId,workerId,
    attempt:d.attempts,maximumCostMicrousd:0,phase,outcome,at,recovered:true,...(hash(d.digest)?{candidateDigest:d.digest}:{}),...details};
  const next={...row,status,updatedAt:at,dispatcher:{...d,phase,...extra,provenance:[...d.provenance.slice(-4),event]}};
  delete next.leaseOwner;delete next.leaseExpiresAt;delete next.nextRunAt;
  if(status==='failed')next.lastError=outcome;
  // The generic lease recovery may have left its own marks on a row it cannot interpret.
  if(status==='blocked'){delete next.lastError;next.verificationState='not-started';}
  if(phase==='awaiting-review'||phase==='awaiting-merge-proof'){
    next.verificationState='pending-external-evidence';
    next.evidenceRefs=[...new Set([...(Array.isArray(row.evidenceRefs)?row.evidenceRefs:[]),
      `https://github.com/${repo}/pull/${extra.pr}`,`https://github.com/${repo}/commit/${extra.head}`])];
  }
  return next;
}

/** Bounded, one page of rows. `readInterruptedPublication` must only read. */
export async function recoverInterruptedMissions({rows,store,now,workerId,readInterruptedPublication}){
  if(!Array.isArray(rows)||rows.length>100||!positive(now)||!/^github-run-\d+$/.test(workerId??'')||
     typeof store?.get!=='function'||typeof store?.save!=='function'||typeof readInterruptedPublication!=='function')throw Error('INTERRUPTION_RECOVERY_DENIED');
  const out={retryable:0,adopted:0,closed:0,exhausted:0,settling:0,unresolved:0,raced:0,deferred:0};
  let settled=0;
  // At the scheduled hourly cadence every stable row gets a turn within one full
  // rotation. Advancing by minutes instead can repeat the same ten rows forever.
  const pages=Math.ceil(rows.length/MAX_SETTLEMENTS_PER_TICK);
  const start=pages?(Math.floor(now/3_600_000)%pages)*MAX_SETTLEMENTS_PER_TICK:0;
  for(const observed of [...rows.slice(start),...rows.slice(0,start)]){
    const found=readInterruption(observed,now);
    if(!found){out.unresolved++;continue;}
    if(found.kind==='publication'&&!found.settled){out.settling++;continue;}
    if(settled>=MAX_SETTLEMENTS_PER_TICK){out.deferred++;continue;}
    settled++;
    try{
      const row=await store.get(observed.id);
      if(!row||row.id!==observed.id||row.version!==observed.version||row.status!==observed.status||
         row.objective!==observed.objective||row.idempotencyKey!==observed.idempotencyKey||
         row.leaseOwner!==observed.leaseOwner||row.leaseExpiresAt!==observed.leaseExpiresAt||
         !same(row.dispatcher,observed.dispatcher)||!same(readInterruption(row,now),found)){out.raced++;continue;}
      const d=row.dispatcher,base={now,workerId};
      let next,counter;
      const retry=(outcome,details)=>{
        counter=found.spent?'exhausted':'retryable';
        return found.spent?settle(row,{...base,phase:'exhausted',status:'failed',outcome:'RETRY_LIMIT_REACHED',details})
          :settle(row,{...base,phase:'retryable',status:'blocked',outcome,details});
      };
      if(found.kind==='publication'){
        const seen=await readInterruptedPublication({missionId:row.id,base:d.base,digest:d.digest,recipeId:d.recipeId});
        const ownPull=positive(seen?.pr)&&sha(seen.head)&&seen.head!==d.base&&seen.signatureVerified===true;
        if(ownPull&&seen.status==='CLOSED_UNMERGED'){
          counter='closed';
          const publication={pr:seen.pr,head:seen.head};
          next=settle(row,{...base,phase:'closed-unmerged',status:'failed',outcome:'DRAFT_CLOSED_UNMERGED',
            extra:publication,details:{...publication,signatureVerified:true}});
        }else if(ownPull&&seen.ciJobsCreated===true&&['DRAFT','REVIEW_READY','MERGE_OBSERVED'].includes(seen.status)){
          const merged=seen.status==='MERGE_OBSERVED';
          if(merged&&!(sha(seen.mergeSha)&&typeof seen.mergedAt==='string'&&Date.parse(seen.mergedAt)>=found.intentAt&&Date.parse(seen.mergedAt)<=now))
            throw Error('INTERRUPTED_PUBLICATION_UNCLEAR');
          counter='adopted';
          next=settle(row,{...base,phase:merged?'awaiting-merge-proof':'awaiting-review',status:'blocked',
            outcome:merged?'MERGE_OBSERVED':seen.status==='DRAFT'?'SIGNED_DRAFT_VERIFIED':'SIGNED_PULL_VERIFIED',
            extra:{pr:seen.pr,head:seen.head},details:{pr:seen.pr,head:seen.head,signatureVerified:true,ciJobsCreated:true,
              ...(merged?{mergeSha:seen.mergeSha,mergedAt:seen.mergedAt}:{})}});
        }else if(Object.hasOwn(PARTIAL,seen?.status??''))next=retry(PARTIAL[seen.status],{publication:PARTIAL[seen.status]});
        else throw Error('INTERRUPTED_PUBLICATION_UNCLEAR');
      }else next=retry(found.kind==='exhausted'?'RETRY_LIMIT_REACHED':'INTERRUPTED_BEFORE_PUBLICATION');
      const saved=await store.save(next,row.version);
      if(!recoveryAcknowledged(saved,next,row.version)){out.raced++;continue;}
      out[counter]++;
    }catch{out.unresolved++;}
  }
  return out;
}
