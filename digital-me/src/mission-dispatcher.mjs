import { createHash } from 'node:crypto';
import {readCodexMissionBinding,validCodexGrantBinding,sameCodexGrant,codexScopeMatchesCandidate} from './dispatcher-codex-standing-scope.mjs';

// Dispatcher core only. All adapters must be trusted, repository-owned code.
// Do not expose this function as an agent-callable endpoint or enable it before
// dedicated ledger permissions, real GEAS authorization and publisher integration.
const REPO='GLORIFIER7/GLORIFIER', REQUESTER='github:32674233';
const BOT='glorifier-digital-me[bot]', LEASE_MS=300_000, MAX_ATTEMPTS=2;
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const identifier=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(x);
const result=(status,extra={})=>({status,...extra,merged:false,fullyVerified:false});
const iso=n=>new Date(n).toISOString();
// A bounded receipt in the existing mission payload, saved atomically with each
// state transition. It is a checkpoint, not an independent merge attestation.
const appendReceipt=(previous,event)=>[...(Array.isArray(previous)?previous.slice(-4):[]),event];
function admission(row,id) {
  if(!row||row.id!==id||row.requester!==REQUESTER||row.status!=='blocked'||
     !Number.isSafeInteger(row.version)||row.version<1||row.leaseOwner||row.leaseExpiresAt||
     !Array.isArray(row.steps)||row.steps.length!==0||typeof row.objective!=='string'||row.objective.length>4096) return null;
  const codex=readCodexMissionBinding(row);
  if(codex)return row.version===1&&!row.dispatcher?{base:codex.sourceSha,attempts:0,codex}:null;
  let o;try{o=JSON.parse(row.objective);}catch{return null;}
  if(o?.schemaVersion!==1||o.repository!==REPO||o.intent!=='fix'||o.executionAuthorized!==false||
     o.target?.kind!=='issue'||o.target.number!==471||o.target.headSha!==null||
     !Number.isSafeInteger(o.commentId)||o.commentId<1||!sha(o.sourceSnapshotSha))return null;
  const key=`github:${REPO}:comment:${o.commentId}`;
  if(row.idempotencyKey!==key||id!=='mission-coding-'+createHash('sha256').update(key).digest('hex'))return null;
  if(row.dispatcher&&(!['retryable'].includes(row.dispatcher.phase)||
      !Number.isSafeInteger(row.dispatcher.attempts)||row.dispatcher.attempts<1||row.dispatcher.attempts>=MAX_ATTEMPTS))return null;
  if(!row.dispatcher&&row.version!==1)return null;
  return {base:o.sourceSnapshotSha,attempts:row.dispatcher?.attempts??0};
}
function grantValid(g,id,base,now){return g?.repository===REPO&&g.missionId===id&&g.base===base&&identifier(g.recipeId)&&identifier(g.grantId)&&g.revoked===false&&g.executionAuthorized===true&&g.publicationAuthorized===true&&g.maximumCostMicrousd===0&&typeof g.expiresAt==='string'&&Number.isFinite(Date.parse(g.expiresAt))&&Date.parse(g.expiresAt)>now;}
function candidateValid(c,base,recipe){return c?.base===base&&c.recipeId===recipe&&hash(c.digest)&&c.baselinePassed===true&&c.redReproduced===true&&c.greenPassed===true;}
function publicationValid(p,w,id,base,digest){return p?.missionId===id&&p.base===base&&p.digest===digest&&p.head===w?.head&&p.pr===w?.pr&&sha(p.head)&&Number.isSafeInteger(p.pr)&&p.pr>0&&p.author===BOT&&p.verified===true&&p.reason==='valid'&&p.draft===true&&p.ciJobsCreated===true;}

export async function dispatchMission(id,deps={}){
  const {store,now,workerId,getAuthorization,readMain,prepare,verifyCandidate,publish,readPublication,verifyCodexAdmission}=deps;
  if(typeof id!=='string'||!/^mission-coding-[a-f0-9]{64}$/.test(id)||!identifier(workerId)||typeof store?.get!=='function'||typeof store?.save!=='function'||![now,getAuthorization,readMain,prepare,verifyCandidate,publish,readPublication].every(f=>typeof f==='function'))return result('DENIED');
  let row=await store.get(id), info=admission(row,id);
  if(!info)return result('NOT_ELIGIBLE');
  const {base,attempts,codex}=info;
  let grant;
  try{grant=await getAuthorization({missionId:id,repository:REPO,base});
    const m=await readMain();if(!grantValid(grant,id,base,now())||m?.sha!==base||m.verified!==true||m.reason!=='valid')return result('DENIED',{preClaim:true});
    if (codex ? !validCodexGrantBinding(grant.codexScope,codex) ||
        typeof verifyCodexAdmission!=='function' || await verifyCodexAdmission(grant.codexScope)!==true
      : Object.hasOwn(grant,'codexScope')) return result('DENIED',{preClaim:true});
  }catch{return result('DENIED');}
  // Snapshot trusted authorization fields; a mutated adapter result cannot change the binding.
  const recipeId=grant.recipeId,grantId=grant.grantId;
  const codexScope=codex?Object.freeze({...grant.codexScope,paths:Object.freeze([...grant.codexScope.paths])}):undefined;
  const boundedExpiry=(at,g)=>Math.min(at+LEASE_MS,Date.parse(g.expiresAt));
  const stamp=now();
  let expires=boundedExpiry(stamp,grant);
  if(!Number.isSafeInteger(stamp)||stamp<0||expires<=stamp)return result('DENIED');
  const receipt=(phase,outcome,at,details={})=>({schemaVersion:1,missionId:id,repository:REPO,base,recipeId,grantId,workerId,attempt:attempts+1,maximumCostMicrousd:0,phase,outcome,at,...details});
  const claim={...row,status:'executing',leaseOwner:workerId,leaseExpiresAt:iso(expires),updatedAt:iso(stamp),dispatcher:{phase:'preparing',attempts:attempts+1,recipeId,grantId,base,...(codexScope?{codexScope}:{}),provenance:appendReceipt(row.dispatcher?.provenance,receipt('preparing','CLAIMED',iso(stamp)))}};
  row=await store.save(claim,row.version);
  if(!row)return result('NOT_ELIGIBLE');
  const own=async()=>{const r=await store.get(id);return r?.version===row.version&&r.status==='executing'&&r.leaseOwner===workerId&&r.leaseExpiresAt===iso(expires)&&now()<expires;};
  const transition=async(phase,status,outcome,extra={},details={})=>{
    const at=iso(now());
    const candidateDigest=extra.digest??row.dispatcher.digest;
    const event=receipt(phase,outcome,at,{...(hash(candidateDigest)?{candidateDigest}:{}),...details});
    const next={...row,status,updatedAt:at,dispatcher:{...row.dispatcher,phase,...extra,provenance:appendReceipt(row.dispatcher.provenance,event)}};
    if(status!=='executing'){delete next.leaseOwner;delete next.leaseExpiresAt;delete next.nextRunAt;}
    if(phase==='awaiting-review'){
      next.verificationState='pending-external-evidence';
      const prior=Array.isArray(row.evidenceRefs)?row.evidenceRefs:[];
      next.evidenceRefs=[...new Set([...prior,`https://github.com/${REPO}/pull/${extra.pr}`,`https://github.com/${REPO}/commit/${extra.head}`])];
    }
    if(status==='reconciliation-required')next.verificationState='reconciliation-required';
    const saved=await store.save(next,row.version);if(saved)row=saved;return Boolean(saved);
  };
  const quarantine=async()=>{try{await transition('quarantined','reconciliation-required','RECONCILIATION_REQUIRED');}catch{/* persistent publishing marker must be reconciled */}return result('RECONCILIATION_REQUIRED');};
  const stop=async(status)=>{try{if(codex||!await own())return quarantine();return await transition('retryable','blocked',status)?result(status):result('RECONCILIATION_REQUIRED');}catch{return result('RECONCILIATION_REQUIRED');}};
  const authorized=async()=>{const g=await getAuthorization({missionId:id,repository:REPO,base});const m=await readMain();return grantValid(g,id,base,now())&&g.recipeId===recipeId&&g.grantId===grantId&&(codex?sameCodexGrant(g.codexScope,codexScope):!Object.hasOwn(g,'codexScope'))&&m?.sha===base&&m.verified===true&&m.reason==='valid';};
  // Renew only during candidate work. Drain any renewal before changing phase
  // or handing the publisher a fence with a fixed version and expiry.
  let renewal, leaseLost=false, checkingOwnership=false;
  const heartbeat=setInterval(()=>{
    if(renewal||leaseLost||checkingOwnership)return;
    renewal=(async()=>{
      const at=now();
      if(at>=expires||!await own()){leaseLost=true;return;}
      const renewalGrant=await getAuthorization({missionId:id,repository:REPO,base});
      const checkedAt=now();
      if(!grantValid(renewalGrant,id,base,checkedAt)||renewalGrant.grantId!==grantId||renewalGrant.recipeId!==recipeId||
         (codex?!sameCodexGrant(renewalGrant.codexScope,codexScope):Object.hasOwn(renewalGrant,'codexScope'))||
         checkedAt>=expires||!await own()){leaseLost=true;return;}
      const nextExpiry=boundedExpiry(checkedAt,renewalGrant);
      const saved=await store.save({...row,updatedAt:iso(checkedAt),leaseExpiresAt:iso(nextExpiry)},row.version,{owner:workerId,expiresAt:iso(expires)});
      if(!saved){leaseLost=true;return;}
      row=saved;
      expires=nextExpiry;
    })().catch(()=>{leaseLost=true;}).finally(()=>{renewal=null;});
  },LEASE_MS/3);
  heartbeat.unref();
  const drain=async()=>{clearInterval(heartbeat);await renewal;return !leaseLost&&await own();};
  // Candidate admission reads the same lease version as renewal. Prevent a
  // new renewal from starting during the check, and finish an in-flight one
  // before revalidating the grant and durable lease.
  const candidateAuthority=async()=>{
    checkingOwnership=true;
    try{
      await renewal;
      if(leaseLost)return 'lost';
      if(!await authorized())return 'denied';
      return await own()?'authorized':'lost';
    }finally{checkingOwnership=false;}
  };
  let candidate;
  try{
    // A grant can be revoked while the durable claim is written. Revalidate
    // immediately before starting candidate work, and again before verification.
    const admission=await candidateAuthority();
    if(admission==='denied')return await drain()?stop('DENIED'):quarantine();
    if(admission==='lost'){await drain();return quarantine();}
    candidate=await prepare({missionId:id,base,recipeId,...(codexScope?{codexScope}:{})});
    const verificationAdmission=await candidateAuthority();
    if(verificationAdmission==='denied')return await drain()?stop('DENIED'):quarantine();
    if(verificationAdmission==='lost'){await drain();return quarantine();}
    if(codex&&candidate?.status==='already-applied'){await drain();return quarantine();}
    if(candidate?.status==='already-applied'&&!await drain())return quarantine();
    if(candidate?.status==='already-applied')return await transition('already-applied','blocked','ALREADY_APPLIED')?result('ALREADY_APPLIED'):result('RECONCILIATION_REQUIRED');
    if(!candidateValid(candidate,base,recipeId)||(codex&&!codexScopeMatchesCandidate(codexScope,candidate)))return await drain()?stop('CANDIDATE_REJECTED'):quarantine();
    if(leaseLost||now()>=expires){await drain();return quarantine();}
    // Immutable binding passed separately; verifier must reproduce and inspect the exact manifest.
    candidate=Object.freeze({...candidate});
    const verified=await verifyCandidate(candidate);
    if(!await drain())return quarantine();
    if(verified!==true)return stop('CANDIDATE_REJECTED');
    if(!await authorized())return stop('DENIED');
    if(!await own())return quarantine();
  }catch{try{if(await drain())return stop('CANDIDATE_REJECTED');}catch{/* uncertain lease */}return quarantine();}
  // Durable intent BEFORE external writes. Never automatically retry from this phase.
  try{
    if(!await transition('publishing','executing','CANDIDATE_VERIFIED',{digest:candidate.digest},{candidateVerification:{baselinePassed:true,redReproduced:true,greenPassed:true,independentVerifierPassed:true}}))return result('RECONCILIATION_REQUIRED');
    if(!await own()||!await authorized()||!await own())return quarantine();
    // Adapter MUST recheck this fence immediately before GitHub mutation and use a
    // deterministic branch, expectedHeadOid and exact digest. Uncertain writes quarantine.
    const fence=Object.freeze({missionId:id,base,recipeId,grantId,workerId,version:row.version,leaseExpiresAt:iso(expires),digest:candidate.digest,...(codexScope?{codexScope}:{})});
    const written=await publish(candidate,fence);
    const observed=await readPublication(fence,written);
    if(!await own()||!publicationValid(observed,written,id,base,candidate.digest))return quarantine();
    if(!await transition('awaiting-review','blocked','SIGNED_DRAFT_VERIFIED',{pr:observed.pr,head:observed.head},{pr:observed.pr,head:observed.head,signatureVerified:true,ciJobsCreated:true}))return result('RECONCILIATION_REQUIRED');
    return result('SIGNED_DRAFT_VERIFIED',{pr:observed.pr,head:observed.head});
  }catch{return quarantine();}
}

// One scheduler tick, not a daemon. A trusted scheduler must provide the scoped
// store and adapters and enforce a free execution budget. No generic workers.
export async function dispatchTick(deps={}){
  if(deps.enabled!==true)return result('DISABLED');
  if(typeof deps.store?.listCodingDispatchPage!=='function')return result('DENIED');
  const results=[];
  let cursor=deps.cursor??null;
  // The scheduler persists this cursor between ticks. One claim per tick.
  for(let page=0;page<4;page++){
    let rows;
    try{rows=await deps.store.listCodingDispatchPage(REQUESTER,100,cursor);}catch{return result('INVENTORY_INCOMPLETE',{results,cursor});}
    if(!Array.isArray(rows)||rows.length>100)return result('INVENTORY_INCOMPLETE',{results,cursor});
    for(const row of rows){
      if(!row||typeof row.createdAt!=='string'||typeof row.id!=='string')return result('INVENTORY_INCOMPLETE',{results,cursor});
      cursor={createdAt:row.createdAt,id:row.id};
      if(!admission(row,row.id))continue;
      let outcome;
      try{outcome=await dispatchMission(row.id,deps);}catch{outcome=result('RECONCILIATION_REQUIRED');}
      results.push(outcome);
      if(outcome.status!=='NOT_ELIGIBLE'&&!(outcome.status==='DENIED'&&outcome.preClaim===true)){
        return result('TICK_COMPLETE',{results,cursor});
      }
    }
    if(rows.length<100)return result('TICK_COMPLETE',{results,cursor:null});
  }
  return result('TICK_COMPLETE',{results,cursor});
}
