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
