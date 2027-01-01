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
  Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value?Date.parse(value):Number.NaN;

// WorkerAutopilotMissionStore returns the actual payload from UPDATE ... RETURNING.
// A version alone does not confirm that the quarantine or evidence was preserved.
// JSONB keys may come back in a different order.
function sameRecoveryIdentity(saved,next,version){
  return saved?.version===version+1&&saved.id===next.id&&saved.requester===next.requester&&
    saved.title===next.title&&saved.objective===next.objective&&saved.idempotencyKey===next.idempotencyKey&&
    saved.status===next.status&&saved.verificationState===next.verificationState;
}
function leaseCleared(row){
  return !row.leaseOwner&&!row.leaseExpiresAt;
}
export function recoveryAcknowledged(saved,next,version){
  return sameRecoveryIdentity(saved,next,version)&&leaseCleared(saved)&&!saved.nextRunAt&&
    same(saved.dispatcher,next.dispatcher)&&same(saved.evidenceRefs,next.evidenceRefs);
}
const ownGrant=(grantId,mission,recipeId)=>typeof grantId==='string'&&(grantId===`digital-me-grant-${mission}`||
  recipeId==='dispatcher-receipt-limit'&&/^digital-me-standing-[a-f0-9]{32}-[a-f0-9]{64}$/.test(grantId)&&grantId.endsWith(`-${mission}`));

function ownerMission(row){
  return typeof row.id==='string'&&/^mission-coding-[a-f0-9]{64}$/.test(row.id)&&
    row.requester===owner&&row.title==='GitHub fix #471'&&positive(row.version);
}
function reviewedGrant(row,d){
  return !Object.hasOwn(d,'codexScope')&&isReviewedDispatcherRecipe(d.recipeId)&&sha(d.base)&&
    ownGrant(d.grantId,row.id.slice(15),d.recipeId);
}
function boundedAttempts(d){
  return Number.isSafeInteger(d.attempts)&&d.attempts>=1&&d.attempts<=MAX_ATTEMPTS&&
    Array.isArray(d.provenance)&&d.provenance.length<=5;
}
function validClaim(claim){
  return /^github-run-\d+$/.test(claim.workerId??'')&&claim.phase==='preparing'&&claim.outcome==='CLAIMED'&&
    !Object.hasOwn(claim,'candidateDigest');
}
const holds=(record,expected)=>Object.entries(expected).every(([key,value])=>record?.[key]===value);
function matchesMission(event,row,d){
  return holds(event,{schemaVersion:1,repository:repo,missionId:row.id,attempt:d.attempts,
    base:d.base,recipeId:d.recipeId,grantId:d.grantId});
}
function currentReceipt(event,claim,now){
  return event.workerId===claim.workerId&&event.maximumCostMicrousd===0&&issuedAt(event.at)<=now;
}
function monotonicReceipt(event,index,events){
  return index===0||issuedAt(event.at)>=issuedAt(events[index-1].at);
}
function currentAttempt(row,d,now){
  // The current attempt must be a contiguous suffix, not a filtered sequence.
  const first=d.provenance.findIndex(event=>event?.attempt===d.attempts);
  if(first<0||d.provenance.slice(0,first).some(event=>!positive(event?.attempt)||event.attempt>=d.attempts))return null;
  const events=d.provenance.slice(first),claim=events[0];
  if(!validClaim(claim))return null;
  if(!events.every((event,index)=>matchesMission(event,row,d)&&currentReceipt(event,claim,now)&&monotonicReceipt(event,index,events)))return null;
  return events;
}
function exhaustedReceipt(events,d){
  if(events.length!==2||Object.hasOwn(d,'digest'))return false;
  const receipt=events[1];
  return receipt.phase==='retryable'&&['DENIED','CANDIDATE_REJECTED'].includes(receipt.outcome)&&
    !Object.hasOwn(receipt,'candidateDigest');
}
function exhaustedMission(row,d,events,spent){
  if(!spent||d.phase!=='retryable'||!leaseCleared(row))return null;
  return exhaustedReceipt(events,d)?{kind:'exhausted',spent}:null;
}
function stoppedLease(row,d,claim,now){
  if(row.status==='executing'){
    return d.phase!=='quarantined'&&row.leaseOwner===claim.workerId&&issuedAt(row.leaseExpiresAt)<=now;
  }
  return row.status==='reconciliation-required'&&leaseCleared(row);
}
function removeQuarantineReceipt(d,events){
  if(d.phase!=='quarantined')return true;
  const last=events.pop();
  return last.phase==='quarantined'&&last.outcome==='RECONCILIATION_REQUIRED'&&last.candidateDigest===d.digest;
}
function stoppedAttempt(row,d,events,now){
  return ['preparing','publishing','quarantined'].includes(d.phase)&&
    stoppedLease(row,d,events[0],now)&&removeQuarantineReceipt(d,events);
}
function verifiedIntent(d,events){
  if(d.phase==='preparing'||events.length!==2||!hash(d.digest))return false;
  const intent=events[1];
  return holds(intent,{phase:'publishing',outcome:'CANDIDATE_VERIFIED',candidateDigest:d.digest})&&
    holds(intent.candidateVerification,{baselinePassed:true,redReproduced:true,greenPassed:true,independentVerifierPassed:true});
}
function publicationState(d,events,spent,now){
  if(!Object.hasOwn(d,'digest')){
    return d.phase!=='publishing'&&events.length===1?{kind:'before-publication',spent}:null;
  }
  if(!verifiedIntent(d,events))return null;
  const at=issuedAt(events[1].at);
  return {kind:'publication',spent,intentAt:at,settled:now-at>=PUBLICATION_SETTLE_MS};
}

function eligibleInterruption(row,d,now){
  return positive(now)&&Boolean(d)&&ownerMission(row)&&reviewedGrant(row,d)&&boundedAttempts(d);
}

/** What the ledger alone proves about a stopped mission, or null when the row is not one. */
export function readInterruption(row,now){
  const d=row?.dispatcher;
  if(!eligibleInterruption(row,d,now))return null;
  const spent=d.attempts===MAX_ATTEMPTS;
  const events=currentAttempt(row,d,now);
  if(!events)return null;
  if(row.status==='blocked')return exhaustedMission(row,d,events,spent);
  return stoppedAttempt(row,d,events,now)?publicationState(d,events,spent,now):null;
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
