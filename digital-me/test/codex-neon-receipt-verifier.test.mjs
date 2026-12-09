import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {recoverCodexMergeReceipt,verifyAndFinalizeCodexReceipt} from '../src/codex-neon-receipt-verifier.mjs';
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
test('mismatched or ambiguous finalization never claims success or retries a write',async()=>{
  for(const finish of [()=>({rows:[]}),()=>({rows:[{receipt:{status:'recorded',missionId,version:version+1,pr,head:base,mergeSha,candidateDigest}}]}),()=>{throw Error('interrupted');}]){
    const t=verifierFixture();t.f.finish=finish;
    await assert.rejects(verifyAndFinalizeCodexReceipt(t.f),/UNCONFIRMED|interrupted/);assert.equal(t.writes(),1);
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

const readQuery='SELECT public.read_digital_me_codex_merge_receipt($1::jsonb) AS receipt';
const ack={status:'committed',missionId,version:version+1,pr,head,mergeSha,candidateDigest};
test('a lost acknowledgment recovers the original committed receipt without another write',async()=>{
  const t=verifierFixture();
  let retained, committed, reads=0;
  t.f.finish=intent=>{ committed=intent; throw Error('transport interrupted after commit'); };
  t.f.retainIntent=async intent=>{retained=structuredClone(intent);return true;};
  t.f.readbackClient={async query(sql,params){
    assert.equal(sql,readQuery);assert.deepEqual(JSON.parse(params[0]),committed);
    reads++;return {rows:[{receipt:ack}]};
  }};
  assert.deepEqual(await verifyAndFinalizeCodexReceipt(t.f),ack);
  assert.deepEqual(await recoverCodexMergeReceipt({readbackClient:t.f.readbackClient,intent:retained}),ack);
  assert.equal(reads,2);assert.equal(t.writes(),1);
});
test('ambiguous response, replica absence, and transport interruption never retry the finalizer',async()=>{
  for(const [dbResponse,expected] of [
    [()=>({rows:[{receipt:{status:'absent'}}]}),'indeterminate'],
    [()=>({rows:[{receipt:{...ack,candidateDigest:'0'.repeat(64)}}]}),'indeterminate'],
    [()=>({rows:[]}),'indeterminate'],
    [()=>{throw Error('private connection detail');},'indeterminate'],
  ]){
    const t=verifierFixture();
    t.f.finish=()=>{throw Error('write network interruption');};
    t.f.retainIntent=async()=>true;
    let reads=0;
    t.f.readbackClient={async query(sql){assert.equal(sql,readQuery);reads++;return dbResponse();}};
    assert.deepEqual(await verifyAndFinalizeCodexReceipt(t.f),{status:expected});
    assert.equal(reads,1);assert.equal(t.writes(),1);
  }
});
test('recovery configuration and intent retention fail before a receipt write',async()=>{
  const t=verifierFixture();
  await assert.rejects(verifyAndFinalizeCodexReceipt({...t.f,readbackClient:t.f.client,retainIntent:async()=>true}),/RECOVERY_CONFIGURATION/);
  await assert.rejects(verifyAndFinalizeCodexReceipt({...t.f,readbackClient:{query:async()=>{}},retainIntent:async()=>false}),/INTENT_RETENTION_FAILED/);
  assert.equal(t.writes(),0);
});
test('each incomplete recovery configuration fails before any database operation',async()=>{
  for(const options of [
    {readbackClient:{query:async()=>assert.fail('unexpected read')}},
    {retainIntent:async()=>assert.fail('unexpected retention')},
  ]){
    const t=verifierFixture();
    await assert.rejects(verifyAndFinalizeCodexReceipt({...t.f,...options}),/RECOVERY_CONFIGURATION/);
    assert.equal(t.reads(),0);
    assert.equal(t.writes(),0);
  }
});

test('concurrent recovery observers do not issue any finalizer call',async()=>{
  const intent=await preflightForRecovery();
  let writes=0,reads=0;
  const readbackClient={async query(sql){
    if(sql!==readQuery)writes++;
    assert.equal(sql,readQuery);reads++;await Promise.resolve();
    return {rows:[{receipt:ack}]};
  }};
  assert.deepEqual(await Promise.all([
    recoverCodexMergeReceipt({readbackClient,intent}),recoverCodexMergeReceipt({readbackClient,intent}),
  ]),[ack,ack]);
  assert.equal(reads,2);assert.equal(writes,0);
});
async function preflightForRecovery(){
  const t=verifierFixture();let retained;
  t.f.retainIntent=async intent=>{retained=intent;return true;};
  t.f.readbackClient={async query(){throw Error('not used');}};
  await verifyAndFinalizeCodexReceipt(t.f);
  return retained;
}

test('malformed expected versions are indeterminate before any recovery query',async()=>{
  const valid=await preflightForRecovery();
  for(const expectedVersion of [NaN,0,-1,1n,Symbol('version'),Number.MAX_SAFE_INTEGER]){
    const noQuery={query:async()=>assert.fail('unexpected database read')};
    assert.deepEqual(await recoverCodexMergeReceipt({
      readbackClient:noQuery,intent:{...valid,expectedVersion},
    }),{status:'indeterminate'});
  }
});

test('disabled recovery sanitizes an ambiguous finalization without retrying',async()=>{
  const t=verifierFixture();
  t.f.finish=async()=>{
    const error=Error('private transport metadata',{cause:Error('private server detail')});
    error.detail='private SQL detail';
    throw error;
  };
  await assert.rejects(verifyAndFinalizeCodexReceipt(t.f),error=>{
    assert.equal(error.message,'INDEPENDENT_CODEX_RECEIPT_FINALIZE_UNCONFIRMED');
    assert.equal(error.cause,undefined);
    assert.equal(error.detail,undefined);
    assert.ok(!error.stack.includes('private'));
    return true;
  });
  assert.equal(t.reads(),3);assert.equal(t.writes(),1);
});

test('recovery rejects a replay bound to a different receipt identity without writing',async()=>{
  const t=verifierFixture();
  let retained;
  t.f.retainIntent=async intent=>{retained=structuredClone(intent);return false;};
  t.f.readbackClient={async query(){assert.fail('unexpected read before retention');}};
  await assert.rejects(verifyAndFinalizeCodexReceipt(t.f),/INTENT_RETENTION_FAILED/);
  assert.ok(retained);
  assert.equal(t.writes(),0);

  const replayChanges=[
    {missionId:'mission-coding-'+'f'.repeat(64)},
    {version:version+2},
    {pr:pr+1},
    {head:'f'.repeat(40)},
    {mergeSha:'f'.repeat(40)},
  ];
  let queries=0;
  for(const mismatch of replayChanges){
    const readbackClient={async query(sql,params){
      assert.equal(sql,readQuery);
      assert.deepEqual(JSON.parse(params[0]),retained);
      queries++;
      return {rows:[{receipt:{...ack,...mismatch}}]};
    }};
    assert.deepEqual(await recoverCodexMergeReceipt({readbackClient,intent:retained}),{status:'indeterminate'});
  }
  assert.equal(queries,replayChanges.length);
  assert.equal(t.writes(),0);
});

test('operator finalization diagnostics carry only an advisory category without retry',async()=>{
  let accessors=0;
  const getter=Object.defineProperty({},'code',{get(){accessors++;throw Error('private getter');}});
  const proxy=new Proxy({},{getOwnPropertyDescriptor(){throw Error('private proxy');}});
  const inherited=Object.create({code:'42501'});
  const cases=[
    ['42501','permission-denied'],['22023','invalid-parameter'],
    ['P0001','database-rejection'],['ECONNRESET','transport-interruption'],
    ['private code','unknown'],[{toString(){accessors++;throw Error('private conversion');}},'unknown'],
    [getter,'unknown'],[proxy,'unknown'],[inherited,'unknown'],
  ];
  for(const [code,category] of cases){
    const t=verifierFixture(),events=[];
    const failure=[getter,proxy,inherited].includes(code)?code:
      Object.assign(Error('private message',{cause:Error('private cause')}),{code,detail:'private detail'});
    t.f.finish=()=>{throw failure;};
    t.f.reportFinalizationDiagnostic=(...args)=>{events.push(args);};
    await assert.rejects(verifyAndFinalizeCodexReceipt(t.f),{message:'INDEPENDENT_CODEX_RECEIPT_FINALIZE_UNCONFIRMED'});
    assert.deepEqual(events,[[category]]);
    assert.equal(t.writes(),1);
  }
  assert.equal(accessors,0);
});

test('operator diagnostics cannot block exact readback or trigger another write',async()=>{
  const reporters=[
    ()=>{throw Error('private sink failure');},
    async()=>{throw Error('private sink rejection');},
    ()=>new Promise(()=>{}),
  ];
  for(const report of reporters){
    const t=verifierFixture();
    let retained,reads=0,events=0;
    t.f.finish=()=>{throw Object.assign(Error('private interruption'),{code:'08006'});};
    t.f.retainIntent=async intent=>{retained=structuredClone(intent);return true;};
    t.f.readbackClient={async query(sql,params){
      assert.equal(sql,readQuery);assert.deepEqual(JSON.parse(params[0]),retained);
      reads++;return {rows:[{receipt:ack}]};
    }};
    t.f.reportFinalizationDiagnostic=category=>{
      assert.equal(category,'transport-interruption');events++;return report();
    };
    assert.deepEqual(await verifyAndFinalizeCodexReceipt(t.f),ack);
    assert.equal(events,1);assert.equal(reads,1);assert.equal(t.writes(),1);
  }
});

test('measures the independent verifier and counts only a newly recorded exact receipt',async()=>{
  const recorded=verifierFixture(),replayed=verifierFixture(),events=[];
  const reportSustainabilityMeasurement=event=>events.push(event);
  replayed.f.finish=()=>({rows:[{receipt:{...ack,status:'already-recorded'}}]});
  assert.equal((await verifyAndFinalizeCodexReceipt({...recorded.f,reportSustainabilityMeasurement})).status,'recorded');
  assert.equal((await verifyAndFinalizeCodexReceipt({...replayed.f,reportSustainabilityMeasurement})).status,'already-recorded');
  assert.equal(events.length,2);
  assert.deepEqual(events.map(({status,newIndependentlyVerifiedOutcomes,receiptKey})=>
    [status,newIndependentlyVerifiedOutcomes,receiptKey]),[
    ['recorded',1,missionId+':'+(version+1)],['already-recorded',0,null],
  ]);
  for(const event of events){
    assert.equal(event.schemaVersion,1);
    assert.equal(event.scope,'independent-codex-receipt-verifier');
    assert.ok(Number.isFinite(event.verifierElapsedMs)&&event.verifierElapsedMs>=0);
    assert.equal(event.energyWh,null);
    assert.equal(event.costUsd,null);
    assert.equal(event.computeSeconds,null);
    assert.ok(Object.isFrozen(event));
  }
  assert.equal(recorded.writes(),1);
  assert.equal(replayed.writes(),1);
});

test('recovered, pending and unconfirmed attempts measure work without incrementing independent successes',async()=>{
  const recovered=verifierFixture(),pending=verifierFixture(),unconfirmed=verifierFixture(),events=[];
  const reportSustainabilityMeasurement=event=>events.push(event);
  recovered.f.finish=failure;
  recovered.f.retainIntent=async()=>true;
  recovered.f.readbackClient={query:async()=>({rows:[{receipt:ack}]})};
  pending.f.mission=()=>null;
  unconfirmed.f.finish=()=>({rows:[{receipt:{...ack,head:base,status:'recorded'}}]});
  assert.deepEqual(await verifyAndFinalizeCodexReceipt({...recovered.f,reportSustainabilityMeasurement}),ack);
  assert.deepEqual(await verifyAndFinalizeCodexReceipt({...pending.f,reportSustainabilityMeasurement}),{status:'pending'});
  await assert.rejects(verifyAndFinalizeCodexReceipt({...unconfirmed.f,reportSustainabilityMeasurement}),
    /RECEIPT_UNCONFIRMED/);
  assert.deepEqual(events.map(({status,newIndependentlyVerifiedOutcomes,receiptKey})=>
    [status,newIndependentlyVerifiedOutcomes,receiptKey]),[
    ['committed',0,null],['pending',0,null],['unconfirmed',0,null],
  ]);
  assert.equal(recovered.writes(),1);
  assert.equal(pending.writes(),0);
  assert.equal(unconfirmed.writes(),1);
});

test('sustainability reporting cannot block the exact receipt or initiate another write',async()=>{
  for(const report of [
    ()=>{throw Error('private sink failure');},async()=>{throw Error('private sink rejection');},
    ()=>new Promise(()=>{}),
  ]){
    const t=verifierFixture();
    assert.equal((await verifyAndFinalizeCodexReceipt({...t.f,reportSustainabilityMeasurement:report})).status,'recorded');
    assert.equal(t.writes(),1);
  }
});
