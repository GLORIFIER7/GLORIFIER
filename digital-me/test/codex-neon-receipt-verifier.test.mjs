import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {verifyAndFinalizeCodexReceipt} from '../src/codex-neon-receipt-verifier.mjs';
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


function verifierFixture(){
  const f=deps();let reads=0,writes=0;
  f.missionId=missionId;f.client={async query(sql,params){
    if(sql==='SELECT public.read_digital_me_codex_review_mission($1::text) AS mission'){
      assert.deepEqual(params,[missionId]);return {rows:[{mission:f.mission(++reads)}]};
    }
    assert.equal(sql,'SELECT public.finalize_digital_me_codex_merge_receipt($1::jsonb) AS receipt');
    assert.equal(reads,3);writes++;
    const intent=JSON.parse(params[0]);
    assert.equal(intent.head,head);assert.equal(intent.expectedVersion,version);assert.equal(intent.mergeSha,mergeSha);
    return f.finish(intent);
  }};
  f.mission=()=>structuredClone(row);
  f.finish=intent=>({rows:[{receipt:{status:'recorded',missionId,version:version+1,pr,head,mergeSha,candidateDigest}}]});
  return {f,reads:()=>reads,writes:()=>writes};
}
test('independent client sends one exact CAS only after three bound reads',async()=>{
  const t=verifierFixture();
  assert.deepEqual(await verifyAndFinalizeCodexReceipt(t.f),{status:'recorded',missionId,version:version+1,pr,head,mergeSha,candidateDigest});
  assert.equal(t.reads(),3);assert.equal(t.writes(),1);
});
test('no CAS on absent, in-flight version change, pending proof, or failed runtime',async()=>{
  for(const mutate of [f=>{f.mission=()=>null;},f=>{f.mission=i=>({...row,version:i===3?version+1:version});},
    f=>{f.readMerge=async()=>({status:'PENDING'});},f=>{f.verifyRuntime=async()=>false;}]){
    const t=verifierFixture();mutate(t.f);
    assert.deepEqual(await verifyAndFinalizeCodexReceipt(t.f),{status:'pending'});assert.equal(t.writes(),0);
  }
});
test('stale and exact duplicate database acknowledgments have distinct results',async()=>{
  const t=verifierFixture();t.f.finish=()=>({rows:[{receipt:{status:'stale'}}]});
  assert.equal((await verifyAndFinalizeCodexReceipt(t.f)).status,'pending');
  const replay=verifierFixture();replay.f.finish=()=>({rows:[{receipt:{status:'already-recorded',missionId,version:version+1,pr,head,mergeSha,candidateDigest}}]});
  assert.equal((await verifyAndFinalizeCodexReceipt(replay.f)).status,'already-recorded');
});
test('mismatched finalization acknowledgment never claims success or retries a write',async()=>{
  for(const finish of [()=>({rows:[]}),()=>({rows:[{receipt:{status:'recorded',missionId,version:version+1,pr,head:base,mergeSha,candidateDigest}}]})]){
    const t=verifierFixture();t.f.finish=finish;
    await assert.rejects(verifyAndFinalizeCodexReceipt(t.f),{message:'INDEPENDENT_CODEX_RECEIPT_UNCONFIRMED'});assert.equal(t.writes(),1);
  }
});
test('bad target and mission read mismatch fail before proof or finalization',async()=>{
  const t=verifierFixture();await assert.rejects(verifyAndFinalizeCodexReceipt({...t.f,missionId:'unsafe'}),/INVALID/);assert.equal(t.reads(),0);
  t.f.mission=()=>({...row,id:'different'});
  await assert.rejects(verifyAndFinalizeCodexReceipt(t.f),/SCOPE/);assert.equal(t.writes(),0);
});

const failure=()=>{throw Error('private transport metadata');};
for(const [label,stage,mutate] of [
  ['initial mission read','MISSION_READ',f=>{f.mission=failure;}],
  ['first scoped reread','MISSION_READ',f=>{f.mission=i=>i===2?failure():structuredClone(row);}],
  ['final scoped reread','MISSION_READ',f=>{f.mission=i=>i===3?failure():structuredClone(row);}],
  ['merge evidence','MERGE_READ',f=>{f.readMerge=async()=>failure();}],
  ['runtime evidence','RUNTIME_VERIFY',f=>{f.verifyRuntime=async()=>failure();}],
]){
  test('sanitizes failure from '+label+' without finalizing',async()=>{
    const t=verifierFixture();mutate(t.f);
    await assert.rejects(verifyAndFinalizeCodexReceipt(t.f),{message:'INDEPENDENT_CODEX_RECEIPT_'+stage+'_FAILED'});
    assert.equal(t.writes(),0);
  });
}

test('finalization query rejection is sanitized and remains ambiguous without retry',async()=>{
  const t=verifierFixture();
  t.f.finish=async()=>{const error=Error('private transport metadata',{cause:Error('private server detail')});error.detail='private SQL detail';throw error;};
  await assert.rejects(verifyAndFinalizeCodexReceipt(t.f),error=>{
    assert.equal(error.message,'INDEPENDENT_CODEX_RECEIPT_FINALIZE_UNCONFIRMED');
    assert.equal(error.cause,undefined);
    assert.equal(error.detail,undefined);
    assert.ok(!error.stack.includes('private'));
    return true;
  });
  assert.equal(t.reads(),3);assert.equal(t.writes(),1);
});
