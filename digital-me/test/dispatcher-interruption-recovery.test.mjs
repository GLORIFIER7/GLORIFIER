import test from 'node:test';
import {reconcileMergedMissions} from '../src/dispatcher-merge-reconciliation.mjs';
import assert from 'node:assert/strict';
import {MAX_SETTLEMENTS_PER_TICK,PUBLICATION_SETTLE_MS,readInterruption,recoverInterruptedMissions,runApprovedInterruptionRecovery} from '../src/dispatcher-interruption-recovery.mjs';
import {readdirSync,readFileSync} from 'node:fs';

const now=Date.parse('2026-12-28T10:00:00Z'),ago=ms=>new Date(now-ms).toISOString(),minutes=n=>n*60_000;
const base='a'.repeat(40),head='b'.repeat(40),digest='c'.repeat(64),recipeId='dispatcher-receipt-limit';
const missionId=(n=0)=>'mission-coding-'+n.toString(16).padStart(64,'0');
/** A mission as the dispatcher leaves it: `intent` is the receipt it saves before any outside write. */
function stopped({id=missionId(),status='reconciliation-required',phase='quarantined',attempts=1,intent=false,at=ago(minutes(30)),...row}={}){
  const grantId='digital-me-grant-'+id.slice(15);
  const event=(outcome,step,extra)=>({schemaVersion:1,missionId:id,repository:'GLORIFIER7/GLORIFIER',base,recipeId,grantId,workerId:'github-run-1',attempt:attempts,maximumCostMicrousd:0,phase:step,outcome,at,...extra});
  return {id,requester:'github:32674233',title:'GitHub fix #471',status,version:3,lastError:'old',
    dispatcher:{phase,base,recipeId,grantId,attempts,...(intent?{digest}:{}),
      provenance:[event('CLAIMED','preparing'),...(intent?[event('CANDIDATE_VERIFIED','publishing',{candidateDigest:digest,
          candidateVerification:{baselinePassed:true,redReproduced:true,greenPassed:true,independentVerifierPassed:true}})]:[]),
        ...(phase==='retryable'?[event('CANDIDATE_REJECTED','retryable')]:[]),
        ...(phase==='quarantined'?[event('RECONCILIATION_REQUIRED','quarantined',intent?{candidateDigest:digest}:{})]:[])]},...row};
}
function world(rows,read=async()=>assert.fail('GitHub must not be read')){
  const saved=new Map(rows.map(row=>[row.id,structuredClone(row)])),writes=[];
  const store={get:async id=>structuredClone(saved.get(id)),save:async(next,version)=>{
    if(saved.get(next.id).version!==version)return null;
    saved.set(next.id,{...structuredClone(next),version:version+1});writes.push(next.id);return structuredClone(saved.get(next.id));}};
  return {saved,writes,row:id=>saved.get(id??missionId()),store,
    run:(over={})=>recoverInterruptedMissions({rows:rows.map(row=>structuredClone(row)),store,now,workerId:'github-run-9',readInterruptedPublication:read,...over})};
}
const none={retryable:0,adopted:0,closed:0,exhausted:0,settling:0,unresolved:0,raced:0,deferred:0};

test('a run that died before its publication intent returns to the bounded retry without asking GitHub',async()=>{
  const lease={leaseOwner:'github-run-1',leaseExpiresAt:ago(1)};
  for(const row of [stopped(),stopped({phase:'preparing'}),stopped({status:'executing',phase:'preparing',...lease})]){
    const f=world([row]);
    assert.deepEqual(await f.run(),{...none,retryable:1});
    const after=f.row();
    assert.equal(after.status,'blocked');assert.equal(after.dispatcher.phase,'retryable');assert.equal(after.dispatcher.attempts,1);
    assert.equal(after.dispatcher.provenance.at(-1).outcome,'INTERRUPTED_BEFORE_PUBLICATION');
    for(const key of ['leaseOwner','leaseExpiresAt','lastError'])assert.equal(Object.hasOwn(after,key),false,key);
  }
});

test('after the intent, only what GitHub is proven to hold decides',async()=>{
  const seen=[];
  for(const [status,outcome] of [['ABSENT','PUBLICATION_NOT_STARTED'],['BRANCH_ONLY','PUBLICATION_BRANCH_ONLY'],['COMMIT_ONLY','PUBLICATION_COMMIT_ONLY']]){
    const f=world([stopped({intent:true})],async request=>{seen.push(request);return {status};});
    assert.deepEqual(await f.run(),{...none,retryable:1});
    assert.equal(f.row().dispatcher.phase,'retryable');assert.equal(f.row().dispatcher.provenance.at(-1).outcome,outcome);
  }
  assert.deepEqual(seen[0],{missionId:missionId(),base,digest,recipeId});
  const f=world([stopped({intent:true})],async()=>({status:'DRAFT',pr:41,head,signatureVerified:true,ciJobsCreated:true}));
  assert.deepEqual(await f.run(),{...none,adopted:1});
  const {dispatcher,evidenceRefs}=f.row(),receipt=dispatcher.provenance.at(-1);
  assert.deepEqual([dispatcher.phase,dispatcher.pr,dispatcher.head,dispatcher.attempts],['awaiting-review',41,head,1]);
  assert.deepEqual([receipt.outcome,receipt.recovered,receipt.signatureVerified,receipt.candidateDigest],['SIGNED_DRAFT_VERIFIED',true,true,digest]);
  assert.equal(evidenceRefs.length,2);
});

test('an unclear answer changes nothing: no retry, no adoption, no new state',async()=>{
  const answers=[async()=>{throw Error('network');},async()=>null,async()=>({status:'OTHER'}),async()=>({status:'DRAFT'}),
    async()=>({status:'DRAFT',pr:41,head,signatureVerified:false,ciJobsCreated:true}),async()=>({status:'DRAFT',pr:41,head:base,signatureVerified:true,ciJobsCreated:true}),
    async()=>({status:'DRAFT',pr:41,head,signatureVerified:true,ciJobsCreated:false})];
  for(const read of answers){
    const row=stopped({intent:true}),f=world([row],read);
    assert.deepEqual(await f.run(),{...none,unresolved:1});assert.deepEqual(f.row(),row);assert.deepEqual(f.writes,[]);
  }
});

test('GitHub gets time to finish a request that was already on its way',async()=>{
  const f=world([stopped({intent:true,at:ago(PUBLICATION_SETTLE_MS-1)})]);
  assert.deepEqual(await f.run(),{...none,settling:1});assert.deepEqual(f.writes,[]);
  assert.equal(readInterruption(stopped({intent:true,at:ago(PUBLICATION_SETTLE_MS)}),now).settled,true);
});

test('the second attempt is the last, however it ends',async()=>{
  for(const [row,read] of [[stopped({attempts:2})],[stopped({attempts:2,intent:true}),async()=>({status:'COMMIT_ONLY'})],[stopped({attempts:2,status:'blocked',phase:'retryable'})]]){
    const f=world([row],read);
    assert.deepEqual(await f.run(),{...none,exhausted:1});
    assert.equal(f.row().status,'failed');assert.equal(f.row().lastError,'RETRY_LIMIT_REACHED');assert.equal(f.row().dispatcher.phase,'exhausted');
  }
  // A draft that exists is still the mission's result, even from the last attempt.
  const f=world([stopped({attempts:2,intent:true})],async()=>({status:'DRAFT',pr:41,head,signatureVerified:true,ciJobsCreated:true}));
  assert.deepEqual(await f.run(),{...none,adopted:1});
});

test('a worker that is still alive, or another writer, always wins',async()=>{
  const live=stopped({status:'executing',phase:'publishing',intent:true,leaseOwner:'github-run-1',leaseExpiresAt:new Date(now+1).toISOString()});
  assert.equal(readInterruption(live,now),null);
  const f=world([stopped()]);
  assert.deepEqual(await f.run({store:{get:async()=>({...stopped(),version:4}),save:async()=>assert.fail('stale write')}}),{...none,raced:1});
  assert.deepEqual(await f.run({store:{...f.store,save:async()=>null}}),{...none,raced:1});
});

test('rows that are not a plain owner mission, or whose receipts do not add up, stay untouched',async()=>{
  const intent=stopped({intent:true}),d=intent.dispatcher;
  const bad=[null,{...stopped(),requester:'github:1'},{...stopped(),title:'GitHub proposal #7'},{...stopped(),version:0},
    {...intent,dispatcher:{...d,codexScope:{}}},{...intent,dispatcher:{...d,recipeId:'unreviewed'}},{...intent,dispatcher:{...d,grantId:'other'}},{...intent,dispatcher:{...d,grantId:'digital-me-standing-'+'1'.repeat(32)+'-'+'2'.repeat(64)}},
    {...intent,dispatcher:{...d,attempts:3}},{...intent,dispatcher:{...d,digest:'f'.repeat(64)}},{...intent,dispatcher:{...d,digest:undefined}},
    {...intent,dispatcher:{...d,provenance:[d.provenance[0]]}},{...intent,dispatcher:{...d,provenance:[...d.provenance,d.provenance[1]]}},
    {...stopped(),dispatcher:{...stopped().dispatcher,provenance:[]}},stopped({status:'completed',phase:'merged-reconciled'}),stopped({status:'blocked',phase:'retryable'})];
  for(const row of bad){
    assert.equal(readInterruption(row,now),null,JSON.stringify(row));
  }
  const f=world([bad[1],stopped({id:missionId(1)})]);
  assert.deepEqual(await f.run(),{...none,unresolved:1,retryable:1},'one bad row must not stop the next');
});

test('missions that stay unclear do not keep later ones from being settled',async()=>{
  const unclear=Array.from({length:MAX_SETTLEMENTS_PER_TICK},(_,n)=>stopped({id:missionId(n),intent:true}));
  const f=world([...unclear,stopped({id:missionId(99)})],async()=>{throw Error('unclear');});
  for(let tick=0;tick<MAX_SETTLEMENTS_PER_TICK+1&&f.writes.length===0;tick++)await f.run({now:now+tick*minutes(60)});
  assert.deepEqual(f.writes,[missionId(99)]);
});

test('one tick settles a bounded number and says how many it left',async()=>{
  const rows=Array.from({length:MAX_SETTLEMENTS_PER_TICK+3},(_,n)=>stopped({id:missionId(n)})),f=world(rows);
  assert.deepEqual(await f.run(),{...none,retryable:MAX_SETTLEMENTS_PER_TICK,deferred:3});
  for(const over of [{rows:Array(101).fill(null)},{now:0},{workerId:'other'},{store:{}},{readInterruptedPublication:null}])
    await assert.rejects(()=>f.run(over),/INTERRUPTION_RECOVERY_DENIED/);
});

test('hourly runs at the same minute cover every page even when all earlier reads are unclear',async()=>{
  const at=Date.parse('2026-12-28T10:22:00Z');
  for(const size of [20,60,99,100]){
    const rows=Array.from({length:size},(_,n)=>stopped({id:missionId(n),intent:true}));
    const seen=new Set();
    const f=world(rows,async request=>{seen.add(request.missionId);throw Error('unclear');});
    for(let hour=0;hour<Math.ceil(size/MAX_SETTLEMENTS_PER_TICK);hour++){
      const result=await f.run({now:at+hour*minutes(60)});
      assert.equal(result.unresolved,MAX_SETTLEMENTS_PER_TICK);
    }
    assert.equal(seen.size,size);
    assert.deepEqual(f.writes,[]);
  }
});

test('an interrupted publication records closure or review readiness without inventing a draft',async()=>{
  const signed={pr:41,head,signatureVerified:true};
  const closed=world([stopped({intent:true})],async()=>({...signed,status:'CLOSED_UNMERGED'}));
  assert.deepEqual(await closed.run(),{...none,closed:1});
  assert.equal(closed.row().status,'failed');
  assert.equal(closed.row().dispatcher.phase,'closed-unmerged');
  assert.equal(closed.row().dispatcher.provenance.at(-1).outcome,'DRAFT_CLOSED_UNMERGED');
  const ready=world([stopped({intent:true})],async()=>({...signed,status:'REVIEW_READY',ciJobsCreated:true}));
  assert.deepEqual(await ready.run(),{...none,adopted:1});
  assert.equal(ready.row().dispatcher.phase,'awaiting-review');
  assert.equal(ready.row().dispatcher.provenance.at(-1).outcome,'SIGNED_PULL_VERIFIED');
});

test('a merge between publication intent and recovery needs the exact independent proof',async()=>{
  const sourceSha='d'.repeat(40),mergeSha='e'.repeat(40),mergedAt=ago(minutes(10));
  const verified={status:'MERGED',recipeId,pr:41,head,base,mergeSha,mainSha:sourceSha,digest,mergedAt,reviewerId:32674233,
    protectedSourceVerified:true,checkIds:[1,2,3,4,5,6]};
  const recover=async(status,at=mergedAt)=>{
    const row=stopped({intent:true,phase:'publishing'});
    const f=world([row],async()=>({status,pr:41,head,signatureVerified:true,ciJobsCreated:true,mergeSha,mergedAt:at}));
    const report=await f.run();
    return {f,report,reconcile:(proof,passed=true)=>reconcileMergedMissions({rows:[structuredClone(f.row())],store:f.store,now:now+minutes(5),
      sourceSha,workerId:'github-run-10',readMerge:async()=>proof,verifyRuntime:async()=>passed})};
  };
  const {f,report,reconcile}=await recover('MERGE_OBSERVED');
  assert.equal(report.adopted,1);
  assert.equal(f.row().dispatcher.phase,'awaiting-merge-proof');
  assert.equal(f.row().dispatcher.provenance.at(-1).outcome,'MERGE_OBSERVED');
  assert.equal(f.row().dispatcher.provenance.at(-1).at,ago(0));
  for(const edit of [{mergeSha:head},{mergedAt:ago(minutes(12))},{reviewerId:7},{checkIds:[]},{status:'CLOSED_UNMERGED'}]){
    assert.equal((await reconcile({...verified,...edit})).pending,1);
  }
  assert.equal((await reconcile(verified,false)).pending,1);
  assert.equal(f.row().status,'blocked');
  assert.equal((await reconcile(verified)).reconciled,1);
  assert.equal(f.row().status,'completed');
  for(const at of [ago(minutes(35)),ago(-1)]){
    const invalid=await recover('MERGE_OBSERVED',at);
    assert.equal(invalid.report.unresolved,1);
    assert.deepEqual(invalid.f.writes,[]);
  }
  const ready=await recover('REVIEW_READY');
  assert.equal((await ready.reconcile(verified)).pending,1,'a review-ready receipt cannot predate an existing merge');
  assert.equal((await ready.reconcile({...verified,mergedAt:ago(-minutes(1))})).reconciled,1);
});

test('new historical recovery is inert without exact source opt-in',async()=>{
  const sourceSha='a'.repeat(40);
  let calls=0;
  const recover=async()=>{calls++;return {status:'fixture'};};
  for(const approvedSourceSha of [undefined,'','true','b'.repeat(40),true]){
    assert.deepEqual(await runApprovedInterruptionRecovery({sourceSha,approvedSourceSha},recover),
      {status:'INTERRUPTION_RECOVERY_NOT_AUTHORIZED'});
  }
  assert.equal(calls,0);
  assert.deepEqual(await runApprovedInterruptionRecovery({sourceSha,approvedSourceSha:sourceSha},recover),{status:'fixture'});
  assert.equal(calls,1);
});

test('every Digital Me entry that opens the ledger listens for a dropped connection',()=>{
  const folder=new URL('../src/',import.meta.url);
  const openers=readdirSync(folder).filter(name=>name.endsWith('.mjs')).map(name=>[name,readFileSync(new URL(name,folder),'utf8')]).filter(([,text])=>text.includes('new pg.Client('));
  assert.ok(openers.length>=3);
  for(const [name,text] of openers)assert.equal(text.split("client.on('error'").length,text.split('new pg.Client(').length,name);
});

test('a fresh read that changes the mission scope or renews the lease prevents recovery even at the observed version',async()=>{
  const original=stopped({status:'executing',phase:'preparing',leaseOwner:'github-run-1',leaseExpiresAt:ago(1)});
  for(const changes of [{id:missionId(2)},{requester:'github:2'},{title:'GitHub proposal #77'},
    {leaseOwner:'github-run-3'},{leaseExpiresAt:ago(-1)},{objective:'changed'}]){
    const fixture=world([original]);
    const report=await fixture.run({store:{...fixture.store,get:()=>Promise.resolve({...original,...changes})}});
    assert.deepEqual(report,{...none,raced:1});
    assert.deepEqual(fixture.writes,[]);
  }
});

test('ambiguous or incomplete current-attempt receipts cannot be used for retry or publication adoption',async()=>{
  const invalid=[];
  for (const change of [
    {schemaVersion:2},{repository:'other/repo'},{maximumCostMicrousd:1},{at:ago(-1)},
    {workerId:'github-run-2'},{candidateVerification:{greenPassed:false}},{candidateVerification:undefined},
  ]) {
    const row=stopped({intent:true});
    Object.assign(row.dispatcher.provenance[1],change);
    invalid.push(row);
  }
  const mixed=stopped({intent:true});
  delete mixed.dispatcher.digest;
  mixed.dispatcher.provenance[1].grantId='other';
  const reversed=stopped({intent:true});
  reversed.dispatcher.provenance.reverse();
  const missing=stopped({intent:true});
  missing.dispatcher.provenance.shift();
  const duplicate=stopped();
  duplicate.dispatcher.provenance.unshift({...duplicate.dispatcher.provenance[0]});
  const wrongPhase=stopped();
  wrongPhase.dispatcher.provenance[0].phase='publishing';
  const partial=stopped();
  partial.dispatcher.provenance[1].candidateDigest=digest;
  invalid.push(mixed,reversed,missing,duplicate,wrongPhase,partial);
  for(const row of invalid){
    assert.equal(readInterruption(row,now),null);
    const fixture=world([row],()=>Promise.resolve({status:'ABSENT'}));
    assert.deepEqual(await fixture.run(),{...none,unresolved:1});
    assert.deepEqual(fixture.writes,[]);
  }
});

test('an acknowledgement missing the saved receipt cannot count as recovered',async()=>{
  for(const altered of [{dispatcher:{}},{leaseOwner:'other'},{requester:'other'},{id:missionId(7)},
    {title:'GitHub proposal #77'},{objective:'changed'},{idempotencyKey:'changed'},
    {verificationState:'verified'}]){
    const fixture=world([stopped({objective:'fixture objective',idempotencyKey:'fixture-key'})]);
    const store={...fixture.store,save:(next,version)=>Promise.resolve({...next,version:version+1,...altered})};
    assert.deepEqual(await fixture.run({store}),{...none,raced:1});
  }
});

test('a prior attempt and JSONB key reordering preserve one valid recovery receipt',async()=>{
  const row=stopped({attempts:2,intent:true});
  row.dispatcher.provenance.unshift(...stopped().dispatcher.provenance);
  const fixture=world([row],()=>Promise.resolve({status:'DRAFT',pr:41,head,signatureVerified:true,ciJobsCreated:true}));
  const store={...fixture.store,save:async(next,version)=>{
    const saved=await fixture.store.save(next,version);
    return {...saved,dispatcher:Object.fromEntries(Object.entries(saved.dispatcher).reverse())};
  }};
  assert.deepEqual(await fixture.run({store}),{...none,adopted:1});
  assert.equal(fixture.row().dispatcher.provenance.length,5);
  assert.equal(fixture.row().dispatcher.provenance.at(-1).outcome,'SIGNED_DRAFT_VERIFIED');
  assert.deepEqual(await fixture.run({store}),{...none,raced:1});
  assert.deepEqual(fixture.writes,[missionId()]);
});

test('interruption receipt ordering and independent proof gates remain fail closed',()=>{
  const valid=stopped({intent:true});
  assert.equal(readInterruption(valid,now).kind,'publication');
  for(const key of ['baselinePassed','redReproduced','greenPassed','independentVerifierPassed']){
    const row=structuredClone(valid);
    row.dispatcher.provenance[1].candidateVerification[key]=false;
    assert.equal(readInterruption(row,now),null,key);
  }
  const reversed=structuredClone(valid);
  reversed.dispatcher.provenance[1].at=ago(minutes(31));
  assert.equal(readInterruption(reversed,now),null);
  const expired=stopped({status:'executing',phase:'publishing',intent:true,leaseOwner:'github-run-1',leaseExpiresAt:ago(0)});
  assert.equal(readInterruption(expired,now).kind,'publication');
  expired.leaseExpiresAt=ago(-1);
  assert.equal(readInterruption(expired,now),null);
});
