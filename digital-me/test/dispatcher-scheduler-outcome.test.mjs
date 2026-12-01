import test from 'node:test';
import assert from 'node:assert/strict';
import {runSchedulerTick} from '../src/dispatcher-scheduler-runtime.mjs';
const sourceSha='a'.repeat(40);
const tick=async(results,status='TICK_COMPLETE')=>runSchedulerTick({enabled:true,sourceSha,readMain:async()=>({sha:sourceSha,verified:true,reason:'valid'}),recoverExpired:async()=>0,dispatchTick:async()=>({status,results})});
test('pre-claim denial followed by a verified publication is not a failed tick',async()=>{
 const r=await tick([{status:'DENIED',preClaim:true},{status:'SIGNED_DRAFT_VERIFIED',pr:123,head:'b'.repeat(40)}]);
 assert.deepEqual(r.outcome,{status:'PUBLISHED',failed:false,preClaimDenied:1});
 assert.equal(r.fullyVerified,false);assert.equal(r.merged,false);
});
test('idle, blocked and already-applied ticks remain distinct',async()=>{
 assert.deepEqual((await tick([])).outcome,{status:'IDLE',failed:false,preClaimDenied:0});
 assert.deepEqual((await tick([{status:'NOT_ELIGIBLE'}])).outcome,{status:'IDLE',failed:false,preClaimDenied:0});
 assert.deepEqual((await tick([{status:'DENIED',preClaim:true}])).outcome,{status:'BLOCKED',failed:true,preClaimDenied:1});
 assert.deepEqual((await tick([{status:'ALREADY_APPLIED'}])).outcome,{status:'ALREADY_APPLIED',failed:false,preClaimDenied:0});
});
test('unknown, incomplete, post-claim denied and uncertain outcomes fail closed',async()=>{
 for(const results of [[{status:'DENIED'}],[{status:'CANDIDATE_REJECTED'}],[{status:'RECONCILIATION_REQUIRED'}],[{status:'UNKNOWN'}],null,[null],[{status:'SIGNED_DRAFT_VERIFIED'}],[{status:'SIGNED_DRAFT_VERIFIED',pr:1,head:'b'.repeat(40)},{status:'ALREADY_APPLIED'}]]){
  assert.equal((await tick(results)).outcome.failed,true);
 }
 assert.equal((await tick([],'INVENTORY_INCOMPLETE')).outcome.failed,true);
});
