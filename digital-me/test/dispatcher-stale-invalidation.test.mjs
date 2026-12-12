import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {invalidateStaleMissions,createAncestry,MAX_INVALIDATIONS_PER_TICK} from '../src/dispatcher-stale-invalidation.mjs';

const repo='GLORIFIER7/GLORIFIER',owner='github:32674233';
const main='a'.repeat(40),old='b'.repeat(40),newer='c'.repeat(40);
const now=Date.parse('2026-12-12T15:00:00Z'),workerId='github-run-7';
const mission=(commentId,base=old,extra={})=>{
  const key=`github:${repo}:comment:${commentId}`;
  return {id:'mission-coding-'+createHash('sha256').update(key).digest('hex'),requester:owner,title:'GitHub fix #471',
    status:'blocked',version:1,steps:[],idempotencyKey:key,createdAt:'2026-12-12T09:56:45.000Z',
    objective:JSON.stringify({schemaVersion:1,repository:repo,intent:'fix',executionAuthorized:false,
      target:{kind:'issue',number:471,headSha:null},commentId,sourceSnapshotSha:base}),...extra};
};
function memoryStore(rows){
  const db=new Map(rows.map(r=>[r.id,structuredClone(r)]));const saves=[];
  return {db,saves,get:async id=>structuredClone(db.get(id)??null),
    save:async(next,expected)=>{const cur=db.get(next.id);if(!cur||cur.version!==expected)return null;
      const stored={...structuredClone(next),version:expected+1};db.set(next.id,stored);saves.push(stored);return structuredClone(stored);}};
}
const ancestorOf=(...stale)=>async(base,current)=>current===main&&stale.includes(base);

test('a mission pinned to a superseded main is invalidated with a receipt and nothing rebound',async()=>{
  const row=mission(11);const store=memoryStore([row]);
  const out=await invalidateStaleMissions({rows:[row],store,now,sourceSha:main,workerId,isAncestor:ancestorOf(old)});
  assert.deepEqual(out,{invalidated:1,unproven:0,raced:0,denied:0,deferred:0,readmissionRequired:true,readmission:'/glorifier fix on #471 at current main'});
  const saved=store.db.get(row.id);
  assert.equal(saved.status,'failed');assert.equal(saved.version,2);assert.equal(saved.lastError,'SOURCE_SUPERSEDED');
  // Admission evidence is untouched: same objective, key, comment-derived id and source SHA.
  for(const k of ['objective','idempotencyKey','title','requester','createdAt'])assert.equal(saved[k],row[k],k);
  assert.equal(JSON.parse(saved.objective).sourceSnapshotSha,old);
  assert.equal(saved.dispatcher.base,old);assert.equal(saved.dispatcher.supersededBy,main);
  assert.deepEqual(saved.dispatcher.provenance.map(e=>[e.phase,e.outcome,e.base,e.supersededBy,e.maximumCostMicrousd]),
    [['invalidated','SOURCE_SUPERSEDED',old,main,0]]);
  assert.equal(Object.hasOwn(saved.dispatcher,'grantId'),false);
});

test('retryable history is kept and extended, bounded to the newest five receipts',async()=>{
  const provenance=Array.from({length:5},(_,i)=>({phase:'retryable',outcome:'CANDIDATE_REJECTED',at:'2026-12-0'+(i+1)+'T00:00:00Z'}));
  const row=mission(12,old,{version:3,dispatcher:{phase:'retryable',attempts:1,recipeId:'dispatcher-receipt-limit',grantId:'g',base:old,provenance}});
  const store=memoryStore([row]);
  assert.equal((await invalidateStaleMissions({rows:[row],store,now,sourceSha:main,workerId,isAncestor:ancestorOf(old)})).invalidated,1);
  const d=store.db.get(row.id).dispatcher;
  assert.equal(d.recipeId,'dispatcher-receipt-limit');assert.equal(d.grantId,'g');assert.equal(d.attempts,1);
  assert.equal(d.provenance.length,5);assert.equal(d.provenance.at(-1).outcome,'SOURCE_SUPERSEDED');
  assert.deepEqual(d.provenance[0],provenance[1]);
});

test('current, newer, unproven and non-owner work is never invalidated',async()=>{
  const rows=[mission(21,main),mission(22,newer),mission(23,old),
    {...mission(24),requester:'github:1'},{...mission(25),title:'GitHub proposal #9'},
    mission(26,old,{dispatcher:{phase:'awaiting-review',attempts:1}}),mission(27,old,{leaseOwner:'x',leaseExpiresAt:'2026-12-12T16:00:00Z'}),
    {...mission(28),status:'reconciliation-required'},{...mission(29),objective:'not json'}];
  const store=memoryStore(rows);const asked=[];
  const out=await invalidateStaleMissions({rows,store,now,sourceSha:main,workerId,
    isAncestor:async(b,c)=>{asked.push(b);return false;}});
  assert.deepEqual(asked,[newer,old]);
  assert.equal(out.invalidated,0);assert.equal(out.unproven,2);assert.equal(store.saves.length,0);
  assert.equal(out.readmissionRequired,false);
});

test('a concurrent change wins: version, status or dispatcher drift is not overwritten',async()=>{
  for(const drift of [r=>{r.version=2;},r=>{r.status='executing';},r=>{r.dispatcher={phase:'retryable',attempts:1};}]){
    const row=mission(31);const store=memoryStore([row]);drift(store.db.get(row.id));
    const out=await invalidateStaleMissions({rows:[row],store,now,sourceSha:main,workerId,isAncestor:ancestorOf(old)});
    assert.equal(out.raced,1);assert.equal(store.saves.length,0);
  }
});

test('database refusal is counted, not thrown, and later rows still proceed',async()=>{
  const rows=[mission(41),mission(42)];const store=memoryStore(rows);let first=true;
  const save=store.save;store.save=async(...a)=>{if(first){first=false;throw Object.assign(Error('denied'),{code:'42501'});}return save(...a);};
  const out=await invalidateStaleMissions({rows,store,now,sourceSha:main,workerId,isAncestor:ancestorOf(old)});
  assert.equal(out.denied,1);assert.equal(out.invalidated,1);
});

test('work per tick is bounded and the remainder is deferred, not dropped',async()=>{
  const rows=Array.from({length:MAX_INVALIDATIONS_PER_TICK+3},(_,i)=>mission(100+i));const store=memoryStore(rows);
  const out=await invalidateStaleMissions({rows,store,now,sourceSha:main,workerId,isAncestor:ancestorOf(old)});
  assert.equal(out.invalidated,MAX_INVALIDATIONS_PER_TICK);assert.equal(out.deferred,3);
});

test('invalid inputs are refused before any read',async()=>{
  const store=memoryStore([]);
  for(const bad of [{rows:null},{sourceSha:'x'},{workerId:'me'},{isAncestor:null},{now:0},{limit:MAX_INVALIDATIONS_PER_TICK+1},{rows:Array(101).fill(mission(1))}])
    await assert.rejects(invalidateStaleMissions({rows:[],store,now,sourceSha:main,workerId,isAncestor:ancestorOf(),...bad}),/STALE_INVALIDATION_DENIED/);
});

test('ancestry needs GitHub to prove current main strictly descends from the mission base',async()=>{
  const reply=over=>async path=>{assert.equal(path,`/repos/${repo}/compare/${old}...${main}?per_page=1`);
    return {status:'ahead',ahead_by:3,behind_by:0,base_commit:{sha:old},merge_base_commit:{sha:old},...over};};
  assert.equal(await createAncestry(reply({}))(old,main),true);
  for(const over of [{status:'behind'},{status:'diverged'},{behind_by:1},{ahead_by:0},{merge_base_commit:{sha:newer}},{base_commit:{sha:newer}}])
    assert.equal(await createAncestry(reply(over))(old,main),false,JSON.stringify(over));
  assert.equal(await createAncestry(async()=>{throw Error('x');})(old,main),false);
  assert.equal(await createAncestry(reply({}))(main,main),false);
  assert.equal(await createAncestry(reply({}))('bad',main),false);
});
