import test from 'node:test';
import assert from 'node:assert/strict';
import {runSchedulerTick} from '../src/dispatcher-scheduler-runtime.mjs';
const base='a'.repeat(40), missionId='mission-coding-'+'b'.repeat(64), digest='c'.repeat(64);
const request={missionId,base,recipeId:'admission-sqlstate-classification'};
const candidate={...request,status:'candidate-created',digest,changes:[{path:'reviewed'}],baselinePassed:true,redReproduced:true,greenPassed:true};
const fixture=()=>({enabled:true,sourceSha:base,readMain:async()=>({sha:base,verified:true,reason:'valid'}),recoverExpired:async()=>0,getAuthorization:async()=>({...request,grantId:'grant-1'}),withCheckout:async fn=>fn('checkout'),prepare:async()=>candidate,verify:async()=>true,publish:async()=>({pr:12,head:'d'.repeat(40)}),readPublication:async()=>({verified:true})});
test('a registered second recipe can prepare, independently verify and publish',async()=>{
 const d=fixture();
 d.dispatchTick=async io=>{assert.equal((await io.getAuthorization(request)).recipeId,request.recipeId);const c=await io.prepare(request);assert.equal(await io.verifyCandidate(c),true);const p=await io.publish(c,{...request,digest});assert.equal((await io.readPublication({...request,digest},p)).verified,true);return {status:'TICK_COMPLETE',results:[{status:'SIGNED_DRAFT_VERIFIED',...p}]};};
 assert.equal((await runSchedulerTick(d)).outcome.status,'PUBLISHED');
});
test('an unregistered recipe cannot be authorized or prepared',async()=>{
 const d=fixture(),bad={...request,recipeId:'unreviewed'};d.getAuthorization=async()=>bad;d.dispatchTick=async io=>{assert.equal(await io.getAuthorization(bad),null);await assert.rejects(()=>io.prepare(bad),/SCHEDULER_CANDIDATE_DENIED/);return {status:'TICK_COMPLETE',results:[]};};await runSchedulerTick(d);
});
test('readback must use exactly the published digest',async()=>{
 const d=fixture(),r={...request,recipeId:'dispatcher-receipt-limit'},c={...candidate,...r};d.prepare=async()=>c;
 d.dispatchTick=async io=>{await io.prepare(r);assert.equal(await io.verifyCandidate(c),true);const p=await io.publish(c,{...r,digest});await assert.rejects(()=>io.readPublication({...r,digest:'e'.repeat(64)},p),/SCHEDULER_CANDIDATE_DENIED/);return {status:'TICK_COMPLETE',results:[]};};await runSchedulerTick(d);
});
test('a publication consumes candidate verification and one tick never performs another write',async()=>{
 const d=fixture();let writes=0;d.publish=async()=>{writes++;return {pr:12,head:'d'.repeat(40)};};
 d.dispatchTick=async io=>{const c=await io.prepare(request);assert.equal(await io.verifyCandidate(c),true);const p=await io.publish(c,{...request,digest});assert.equal(await io.verifyCandidate(c),false);await assert.rejects(()=>io.prepare(request),/SCHEDULER_CANDIDATE_DENIED/);await assert.rejects(()=>io.publish(c,{...request,digest}),/SCHEDULER_CANDIDATE_DENIED/);assert.equal((await io.readPublication({...request,digest},p)).verified,true);return {status:'TICK_COMPLETE',results:[{status:'SIGNED_DRAFT_VERIFIED',...p}]};};
 assert.equal((await runSchedulerTick(d)).outcome.status,'PUBLISHED');assert.equal((await runSchedulerTick(d)).outcome.status,'PUBLISHED');assert.equal(writes,2);
});
const now=Date.parse('2026-11-28T12:00:00Z');
const row=(id,recipeId)=>({id,requester:'github:32674233',title:'GitHub fix #471',status:'executing',version:2,leaseOwner:'old',leaseExpiresAt:'2026-11-28T11:00:00Z',dispatcher:{phase:'publishing',attempts:1,base,recipeId,grantId:'grant-1',digest,provenance:[]}});
test('unknown expired recipe is quarantined without trusting its identifier or starving reviewed work',async()=>{
 const {quarantineExpired}=await import('../src/dispatcher-scheduler-runtime.mjs');
 const bad=row(missionId,'unreviewed'),good=row('mission-coding-'+'d'.repeat(64),'dispatcher-receipt-limit');
 const rows=[bad,good],saved=new Map();let writes=0,ticks=0;
 const store={save:(next,version)=>{assert.equal(version,2);assert.equal(next.status,'reconciliation-required');assert.equal(next.leaseOwner,undefined);assert.equal(next.leaseExpiresAt,undefined);saved.set(next.id,next);writes++;return Promise.resolve({...next,version:version+1});}};
 const d={enabled:true,sourceSha:base,readMain:async()=>({sha:base,verified:true,reason:'valid'}),recoverExpired:()=>quarantineExpired({rows:rows.filter(r=>!saved.has(r.id)),store,now}),dispatchTick:async()=>{ticks++;return {status:'TICK_COMPLETE',results:[{status:'ALREADY_APPLIED'}]};}};
 assert.equal((await runSchedulerTick(d)).recovered,2);assert.equal((await runSchedulerTick(d)).recovered,0);assert.equal(ticks,2);assert.equal(writes,2);
 const unknown=saved.get(bad.id).dispatcher.provenance.at(-1),reviewed=saved.get(good.id).dispatcher.provenance.at(-1);
 assert.equal(unknown.recipeId,null);assert.equal(unknown.outcome,'UNREVIEWED_RECIPE_QUARANTINED');assert.equal(unknown.candidateDigest,undefined);assert.ok(!JSON.stringify(unknown).includes('"unreviewed"'));
 assert.equal(reviewed.recipeId,good.dispatcher.recipeId);assert.equal(reviewed.outcome,'RECONCILIATION_REQUIRED');assert.equal(reviewed.candidateDigest,digest);
 assert.equal(saved.get(bad.id).dispatcher.recipeId,'unreviewed');assert.equal(saved.get(bad.id).dispatcher.digest,digest);
});
test('quarantine CAS conflict remains fail closed',async()=>{
 const {quarantineExpired}=await import('../src/dispatcher-scheduler-runtime.mjs');
 await assert.rejects(()=>quarantineExpired({rows:[row(missionId,'unreviewed')],store:{save:async()=>null},now}),/SCHEDULER_RECOVERY_INCOMPLETE/);
});
