import test from 'node:test';
import assert from 'node:assert/strict';
import {reconcileMergedMissions} from '../src/dispatcher-merge-reconciliation.mjs';
const base='a'.repeat(40),head='b'.repeat(40),merge='c'.repeat(40),current='d'.repeat(40),id='mission-coding-'+'e'.repeat(64),digest='6063d9806958746c1f97a97575f4423a35ad2265dfb6b74e52e3d202bce7e330';
const at='2026-11-28T16:10:45.333Z', now=Date.parse('2026-11-28T17:00:00Z');
const details={schemaVersion:1,missionId:id,repository:'GLORIFIER7/GLORIFIER',base,recipeId:'dispatcher-receipt-limit',grantId:'digital-me-grant-'+id.slice(15),workerId:'github-run-1',attempt:1,maximumCostMicrousd:0,at,candidateDigest:digest};
const row={id,requester:'github:32674233',title:'GitHub fix #471',status:'blocked',version:4,verificationState:'pending-external-evidence',lastError:'old',evidenceRefs:['existing'],dispatcher:{phase:'awaiting-review',base,head,pr:1129,digest,recipeId:details.recipeId,grantId:details.grantId,attempts:1,provenance:[{...details,phase:'publishing',outcome:'CANDIDATE_VERIFIED',candidateVerification:{baselinePassed:true,redReproduced:true,greenPassed:true,independentVerifierPassed:true}},{...details,phase:'awaiting-review',outcome:'SIGNED_DRAFT_VERIFIED',head,pr:1129,signatureVerified:true,ciJobsCreated:true}]}};
const proof={status:'MERGED',recipeId:details.recipeId,pr:1129,head,base,mergeSha:merge,mainSha:current,digest,mergedAt:'2026-11-28T16:14:01Z',reviewerId:32674233,protectedSourceVerified:true,checkIds:[1,2,3,4,5,6]};
function fixture(){let saved=structuredClone(row),writes=0;return {get row(){return saved},get writes(){return writes},deps:{rows:[structuredClone(row)],now,sourceSha:current,workerId:'github-run-2',readMerge:async()=>proof,verifyRuntime:async()=>true,store:{get:async()=>structuredClone(saved),save:async(next,version)=>{if(saved.version!==version)return null;writes++;saved={...next,version:version+1};return saved;}}}};}
test('a proven historical merge reconciles without grant renewal or another publication',async()=>{const f=fixture();const r=await reconcileMergedMissions(f.deps);assert.equal(r.reconciled,1);assert.equal(f.row.status,'completed');assert.equal(f.row.dispatcher.phase,'merged-reconciled');assert.equal(f.row.verificationState,'pending-external-evidence');assert.equal(f.row.dispatcher.provenance.at(-1).outcome,'PROTECTED_MERGE_RECONCILED');assert.equal(f.row.dispatcher.provenance.at(-1).mergeSha,merge);assert.equal(f.row.dispatcher.provenance.at(-1).protectedSourceVerified,true);assert.equal(f.row.dispatcher.provenance.at(-1).repairRuntimeVerified,true);assert.equal(f.row.version,5);assert.ok(f.row.evidenceRefs.includes('existing'));await reconcileMergedMissions(f.deps);assert.equal(f.writes,1);});
test('open, unverifiable, or mismatched proof does not mark complete',async()=>{for(const result of [{status:'PENDING'},{...proof,protectedSourceVerified:false},{...proof,head:base},{...proof,mainSha:base},{...proof,digest:'f'.repeat(64)},{...proof,recipeId:'unreviewed'}]){const f=fixture();f.deps.readMerge=async()=>result;await reconcileMergedMissions(f.deps);assert.equal(f.writes,0);assert.equal(f.row.status,'blocked');}});
test('invalid durable provenance prevents external reads and writes',async()=>{const f=fixture();f.deps.rows[0].dispatcher.provenance.pop();f.deps.readMerge=async()=>{assert.fail('unexpected read');};assert.equal((await reconcileMergedMissions(f.deps)).rejected,1);assert.equal(f.writes,0);});
test('CAS failure does not claim completion',async()=>{const f=fixture();f.deps.store.save=async()=>null;assert.equal((await reconcileMergedMissions(f.deps)).pending,1);assert.equal(f.writes,0);});

test('explicit null guards reject absent rows and dispatcher payloads before property access',async()=>{
  for(const invalid of [null,undefined,{...row,dispatcher:null},{...row,dispatcher:undefined}]){
    const f=fixture();f.deps.rows=[invalid];f.deps.readMerge=async()=>assert.fail('unexpected external read');
    assert.equal((await reconcileMergedMissions(f.deps)).rejected,1);
    assert.equal(f.writes,0);
  }
  const {readFileSync}=await import('node:fs');
  const source=readFileSync(new URL('../src/dispatcher-merge-reconciliation.mjs',import.meta.url),'utf8');
  assert.match(source,/if\s*\(!row\)\s*throw Error\('MERGE_RECONCILIATION_DENIED'\)/);
  assert.match(source,/if\s*\(!p\)\s*throw Error\('MERGE_RECONCILIATION_DENIED'\)/);
});

test('one invalid historical receipt does not prevent a later valid receipt from completing',async()=>{
  const f=fixture();f.deps.rows=[{...structuredClone(row),dispatcher:null},structuredClone(row)];
  const result=await reconcileMergedMissions(f.deps);
  assert.equal(result.reconciled,1);assert.equal(result.rejected,1);assert.equal(f.writes,1);
});
test('unverifiable history is reported without aborting the reconciliation batch',async()=>{
  const f=fixture();f.deps.readMerge=async()=>{throw Error('untrusted response');};
  const result=await reconcileMergedMissions(f.deps);
  assert.equal(result.rejected,1);assert.equal(result.reconciled,0);assert.equal(f.writes,0);
});

test('a second reviewed recipe retains its identity through merge reconciliation',async()=>{
  const f=fixture();
  const recipeId='admission-sqlstate-classification';
  f.deps.rows[0].dispatcher.recipeId=recipeId;
  for(const e of f.deps.rows[0].dispatcher.provenance)e.recipeId=recipeId;
  const observed=structuredClone(f.deps.rows[0]);
  f.deps.store.get=async()=>structuredClone(observed);
  let completed;
  f.deps.store.save=async(next,version)=>{completed=next;return {...next,version:version+1};};
  f.deps.readMerge=async request=>{assert.equal(request.recipeId,recipeId);return {...proof,recipeId};};
  assert.equal((await reconcileMergedMissions(f.deps)).reconciled,1);
  assert.equal(completed.dispatcher.provenance.at(-1).recipeId,recipeId);
});

test('exact-source repair tests must pass before the ledger advances',async()=>{
 for(const verifyRuntime of [async()=>false,async()=>{throw Error('verification failed');}]){
  const f=fixture();
  f.deps.verifyRuntime=async(request)=>{
   assert.deepEqual(request,{sourceSha:current,recipeId:details.recipeId});
   return verifyRuntime();
  };
  assert.equal((await reconcileMergedMissions(f.deps)).reconciled,0);
  assert.equal(f.writes,0);
 }
});

test('standing grant reconciliation binds the exact approved repair and mission',async()=>{
  for(const [grantId,recipeId,expected] of [
    ['digital-me-standing-'+'1'.repeat(32)+'-'+id.slice(15),details.recipeId,1],
    ['digital-me-standing-'+'1'.repeat(32)+'-'+'2'.repeat(64),details.recipeId,0],
    ['digital-me-standing-'+'1'.repeat(32)+'-'+id.slice(15),'admission-sqlstate-classification',0],
  ]){
    const f=fixture(),observed=f.deps.rows[0];
    Object.assign(observed.dispatcher,{grantId,recipeId});
    for(const event of observed.dispatcher.provenance)Object.assign(event,{grantId,recipeId});
    f.deps.store.get=async()=>structuredClone(observed);
    f.deps.readMerge=async()=>{assert.equal(expected,1);return {...proof,recipeId};};
    assert.equal((await reconcileMergedMissions(f.deps)).reconciled,expected);
  }
});

test('a draft closed without a merge ends the mission once, with a receipt',async()=>{
  const f=fixture();f.deps.readMerge=async()=>({status:'CLOSED_UNMERGED'});f.deps.verifyRuntime=async()=>assert.fail('nothing was merged');
  assert.deepEqual(await reconcileMergedMissions(f.deps),{reconciled:0,pending:0,rejected:0,closed:1});
  assert.equal(f.row.status,'failed');assert.equal(f.row.dispatcher.phase,'closed-unmerged');assert.equal(f.row.lastError,'DRAFT_CLOSED_UNMERGED');
  assert.equal(f.row.dispatcher.provenance.at(-1).pr,1129);
  assert.equal((await reconcileMergedMissions(f.deps)).closed,0);assert.equal(f.writes,1);
  const raced=fixture();raced.deps.readMerge=async()=>({status:'CLOSED_UNMERGED'});raced.deps.store.save=async()=>null;
  assert.equal((await reconcileMergedMissions(raced.deps)).pending,1);
});
test('a recovered publication reconciles; any other receipt between its two proofs does not',async()=>{
  const quarantine={...details,phase:'quarantined',outcome:'RECONCILIATION_REQUIRED'};
  for(const [between,expected] of [[[quarantine],1],[[quarantine,quarantine],1],[[{...quarantine,outcome:'PUBLISH_FAILED'}],0],[[{...quarantine,attempt:2}],0]]){
    const [candidate,draft]=row.dispatcher.provenance,f=fixture();
    const recovered={...structuredClone(row),dispatcher:{...row.dispatcher,provenance:[candidate,...between,draft]}};
    f.deps.rows=[recovered];f.deps.store.get=async()=>structuredClone(recovered);
    assert.equal((await reconcileMergedMissions(f.deps)).reconciled,expected,JSON.stringify(between));
  }
});
test('the merge receipt names the updated branch head that was reviewed and merged',async()=>{
  const mergedHead='f'.repeat(40),f=fixture();f.deps.readMerge=async()=>({...proof,mergedHead});
  assert.equal((await reconcileMergedMissions(f.deps)).reconciled,1);
  assert.equal(f.row.dispatcher.provenance.at(-1).mergedHead,mergedHead);assert.equal(f.row.dispatcher.head,head);
  for(const bad of [head,'short',null]){const g=fixture();g.deps.readMerge=async()=>({...proof,mergedHead:bad});assert.equal((await reconcileMergedMissions(g.deps)).pending,1);}
});
test('an independent approval with the Founder\'s merge writes a receipt that names both',async()=>{
  const mission=fixture();mission.deps.readMerge=()=>Promise.resolve({...proof,reviewerId:362188814,mergedById:32674233});
  assert.equal((await reconcileMergedMissions(mission.deps)).reconciled,1);
  const receipt=mission.row.dispatcher.provenance.at(-1);
  assert.equal(receipt.reviewerId,362188814);assert.equal(receipt.mergedById,32674233);
  for(const bad of [{reviewerId:362188814},{reviewerId:362188814,mergedById:362188814},{reviewerId:7,mergedById:32674233}]){
    const other=fixture();other.deps.readMerge=()=>Promise.resolve({...proof,...bad});
    const result=await reconcileMergedMissions(other.deps);
    assert.equal(result.reconciled,0,JSON.stringify(bad));assert.equal(other.writes,0);
  }
});
test('a refusal is counted under a known reason; anything else stays generic',async()=>{
  for(const [code,reason] of [['MERGE_APPROVAL_NOT_PROVEN','MERGE_APPROVAL_NOT_PROVEN'],['MERGED_SOURCE_CHANGED','MERGED_SOURCE_CHANGED'],
    ['MERGE_CHECKS_NOT_PROVEN','MERGE_CHECKS_NOT_PROVEN'],['secret detail','RECEIPT_EVIDENCE_DENIED'],[undefined,'RECEIPT_EVIDENCE_DENIED'],['constructor','RECEIPT_EVIDENCE_DENIED']]){
    const mission=fixture();mission.deps.readMerge=()=>Promise.reject(Object.assign(Error('untrusted response'),{code}));
    assert.deepEqual(await reconcileMergedMissions(mission.deps),{reconciled:0,pending:0,rejected:1,closed:0,rejections:{[reason]:1}});
    assert.equal(mission.writes,0);
  }
});
