import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {preflightCodexMergeReceipt,reconcileMergedMissions} from '../src/dispatcher-merge-reconciliation.mjs';
import {recipeId,recipePaths} from '../src/dispatcher-scheduler-evidence-recipe.mjs';

const repository='GLORIFIER7/GLORIFIER', base='a'.repeat(40), proposalHead='b'.repeat(40),
  head='c'.repeat(40), mergeSha='d'.repeat(40), mainSha='e'.repeat(40), candidateDigest='a'.repeat(64),
  pr=1299, proposalNumber=1300, commentId=12345, version=7;
const idempotencyKey='github:'+repository+':comment:'+commentId;
const missionId='mission-coding-'+createHash('sha256').update(idempotencyKey).digest('hex');
const grantId='digital-me-standing-'+'1'.repeat(32)+'-'+missionId.slice(15);
const at='2026-12-04T15:00:00Z', mergedAt='2026-12-04T16:00:00Z', now=Date.parse('2026-12-04T17:00:00Z');
const codexScope={missionId,sourceSha:base,proposalHead,proposalNumber,commentId,submitter:'github:199175422',
  paths:recipePaths,recipeId,candidateDigest,maximumCostMicrousd:0};
const evidence={schemaVersion:1,missionId,repository,base,recipeId,grantId,attempt:1,maximumCostMicrousd:0,at,candidateDigest};
const row={id:missionId,idempotencyKey,requester:'github:32674233',title:'GitHub proposal #'+proposalNumber,status:'blocked',version,
  objective:JSON.stringify({schemaVersion:2,repository,intent:'fix',executionAuthorized:false,
    submitter:codexScope.submitter,commentId,sourceSnapshotSha:base,target:{kind:'pull_request',number:proposalNumber,headSha:proposalHead}}),
  dispatcher:{phase:'awaiting-review',base,head,pr,digest:candidateDigest,recipeId,grantId,attempts:1,codexScope,provenance:[
    {...evidence,phase:'publishing',outcome:'CANDIDATE_VERIFIED',candidateVerification:{baselinePassed:true,redReproduced:true,greenPassed:true,independentVerifierPassed:true}},
    {...evidence,phase:'awaiting-review',outcome:'SIGNED_DRAFT_VERIFIED',head,pr,signatureVerified:true,ciJobsCreated:true}]}};
const proof={status:'MERGED',recipeId,pr,head,base,mergeSha,mainSha,digest:candidateDigest,mergedAt,
  reviewerId:32674233,protectedSourceVerified:true,checkIds:[1,2,3,4,5,6]};
function deps(){
  return {observed:structuredClone(row),readMission:async()=>structuredClone(row),now,sourceSha:mainSha,
    readMerge:async()=>structuredClone(proof),verifyRuntime:async()=>true};
}

test('preflight reads exact merge/runtime inputs and returns a frozen intent, not a write',async()=>{
  const f=deps();
  f.readMerge=async request=>{
    assert.deepEqual(request,{missionId,base,head,pr,digest:candidateDigest,sourceSha:mainSha,recipeId});
    return proof;
  };
  f.verifyRuntime=async request=>{assert.deepEqual(request,{sourceSha:mainSha,recipeId});return true;};
  const result=await preflightCodexMergeReceipt(f);
  assert.deepEqual(result,{schemaVersion:1,repository,missionId,expectedVersion:version,expectedStatus:'blocked',
    expectedPhase:'awaiting-review',recipeId,grantId,base,head,pr,candidateDigest,sourceSha:mainSha,
    checkedAt:new Date(now).toISOString(),mergeSha,mergedAt,reviewerId:32674233,checkIds:[1,2,3,4,5,6]});
  assert(Object.isFrozen(result)&&Object.isFrozen(result.checkIds));
  assert.notEqual(result.checkIds,proof.checkIds);
});
for(const [label,change] of Object.entries({
  absent:f=>{f.readMission=async()=>null;},
  stale:f=>{f.readMission=async()=>({...row,version:version+1});},
  drift:f=>{f.readMission=async()=>({...row,objective:'{}'});},
  race:f=>{let calls=0;f.readMission=async()=>({...row,version:calls++?version+1:version});},
  pending:f=>{f.readMerge=async()=>({status:'PENDING'});},
  head:f=>{f.readMerge=async()=>({...proof,head:proposalHead});},
  main:f=>{f.readMerge=async()=>({...proof,mainSha:base});},
  pr:f=>{f.readMerge=async()=>({...proof,pr:proposalNumber});},
  digest:f=>{f.readMerge=async()=>({...proof,digest:'b'.repeat(64)});},
  checks:f=>{f.readMerge=async()=>({...proof,checkIds:[1,2,3,4,5,5]});},
  reviewer:f=>{f.readMerge=async()=>({...proof,reviewerId:199175422});},
  // The database accepts only the Founder's own approval on a Codex receipt.
  independentReviewer:fixture=>{fixture.readMerge=()=>Promise.resolve({...proof,reviewerId:362188814,mergedById:32674233});},
  runtime:f=>{f.verifyRuntime=async()=>false;},
  nonCodex:f=>{delete f.observed.dispatcher.codexScope;},
})){
  test('preflight withholds intent on '+label,async()=>{const f=deps();change(f);assert.equal(await preflightCodexMergeReceipt(f),null);});
}
test('the scheduler does not verify or finalize a Codex row itself',async()=>{
  const result=await reconcileMergedMissions({...deps(),rows:[structuredClone(row)],workerId:'github-run-1',
    store:{get:async()=>structuredClone(row),save:async()=>assert.fail('write')},
    readMerge:async()=>assert.fail('verify'),verifyRuntime:async()=>assert.fail('runtime')});
  assert.deepEqual(result,{reconciled:0,pending:1,rejected:0,closed:0});
});
