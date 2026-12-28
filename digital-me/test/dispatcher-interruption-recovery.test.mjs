import test from 'node:test';
import assert from 'node:assert/strict';
import {MAX_SETTLEMENTS_PER_TICK,PUBLICATION_SETTLE_MS,readInterruption,recoverInterruptedMissions} from '../src/dispatcher-interruption-recovery.mjs';

const now=Date.parse('2026-12-28T10:00:00Z'),ago=ms=>new Date(now-ms).toISOString(),minutes=n=>n*60_000;
const base='a'.repeat(40),head='b'.repeat(40),digest='c'.repeat(64),recipeId='dispatcher-receipt-limit';
const missionId=(n=0)=>'mission-coding-'+n.toString(16).padStart(64,'0');
/** A mission as the dispatcher leaves it: `intent` is the receipt it saves before any outside write. */
function stopped({id=missionId(),status='reconciliation-required',phase='quarantined',attempts=1,intent=false,at=ago(minutes(30)),...row}={}){
  const grantId='digital-me-grant-'+id.slice(15);
  const event=(outcome,step,extra)=>({schemaVersion:1,missionId:id,repository:'GLORIFIER7/GLORIFIER',base,recipeId,grantId,workerId:'github-run-1',attempt:attempts,maximumCostMicrousd:0,phase:step,outcome,at,...extra});
  return {id,requester:'github:32674233',title:'GitHub fix #471',status,version:3,lastError:'old',
    dispatcher:{phase,base,recipeId,grantId,attempts,...(intent?{digest}:{}),
      provenance:[event('CLAIMED','preparing'),...(intent?[event('CANDIDATE_VERIFIED','publishing',{candidateDigest:digest})]:[]),
        ...(phase==='quarantined'?[event('RECONCILIATION_REQUIRED','quarantined')]:[])]},...row};
}
function world(rows,read=async()=>assert.fail('GitHub must not be read')){
  const saved=new Map(rows.map(row=>[row.id,structuredClone(row)])),writes=[];
  const store={get:async id=>structuredClone(saved.get(id)),save:async(next,version)=>{
    if(saved.get(next.id).version!==version)return null;
    saved.set(next.id,{...structuredClone(next),version:version+1});writes.push(next.id);return structuredClone(saved.get(next.id));}};
  return {saved,writes,row:id=>saved.get(id??missionId()),store,
    run:(over={})=>recoverInterruptedMissions({rows:rows.map(row=>structuredClone(row)),store,now,workerId:'github-run-9',readInterruptedPublication:read,...over})};
}
const none={retryable:0,adopted:0,exhausted:0,settling:0,unresolved:0,raced:0,deferred:0};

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
  for(let tick=0;tick<MAX_SETTLEMENTS_PER_TICK+1&&f.writes.length===0;tick++)await f.run({now:now+tick*minutes(1)});
  assert.deepEqual(f.writes,[missionId(99)]);
});

test('one tick settles a bounded number and says how many it left',async()=>{
  const rows=Array.from({length:MAX_SETTLEMENTS_PER_TICK+3},(_,n)=>stopped({id:missionId(n)})),f=world(rows);
  assert.deepEqual(await f.run(),{...none,retryable:MAX_SETTLEMENTS_PER_TICK,deferred:3});
  for(const over of [{rows:Array(101).fill(null)},{now:0},{workerId:'other'},{store:{}},{readInterruptedPublication:null}])
    await assert.rejects(()=>f.run(over),/INTERRUPTION_RECOVERY_DENIED/);
});
