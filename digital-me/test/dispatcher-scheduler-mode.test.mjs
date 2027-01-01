import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveSchedulerMode,publicationOutput} from '../src/dispatcher-scheduler-mode.mjs';

test('routine ticks run only without the App key',()=>{
  assert.equal(resolveSchedulerMode({DIGITAL_ME_DISPATCHER_MODE:'routine'},undefined),'routine');
  assert.equal(resolveSchedulerMode({DIGITAL_ME_DISPATCHER_MODE:'routine'},''),'routine');
  assert.throws(()=>resolveSchedulerMode({DIGITAL_ME_DISPATCHER_MODE:'routine'},'pem'),/DISPATCHER_ROUTINE_HOLDS_SIGNING_KEY/);
});

test('publication ticks run only with the App key',()=>{
  assert.equal(resolveSchedulerMode({DIGITAL_ME_DISPATCHER_MODE:'publish'},'pem'),'publish');
  for(const pem of [undefined,''])assert.throws(()=>resolveSchedulerMode({DIGITAL_ME_DISPATCHER_MODE:'publish'},pem),/DISPATCHER_SIGNING_KEY_MISSING/);
});

test('an unknown or missing mode is refused rather than guessed',()=>{
  for(const mode of [undefined,'','Publish','both','routine '])
    assert.throws(()=>resolveSchedulerMode({DIGITAL_ME_DISPATCHER_MODE:mode},'pem'),/DISPATCHER_MODE_INVALID/);
});

test('a routine tick asks for the signing job only when a granted mission waits',()=>{
  assert.equal(publicationOutput({mode:'routine',eligibleMissions:0}),'publication_required=false\n');
  assert.equal(publicationOutput({mode:'routine',eligibleMissions:2}),'publication_required=true\n');
  assert.equal(publicationOutput({mode:'publish',eligibleMissions:2}),'publication_required=false\n');
  assert.throws(()=>publicationOutput({mode:'routine',eligibleMissions:-1}));
  for(const mode of [undefined,'','unknown','Routine'])
    assert.throws(()=>publicationOutput({mode,eligibleMissions:0}),/DISPATCHER_MODE_INVALID/);
});

test('keyless handoff distinguishes pending approval from an empty queue and never claims execution',async()=>{
  const {publicationHandoff}=await import('../src/dispatcher-scheduler-mode.mjs');
  const waiting=publicationHandoff({mode:'routine',eligibleMissions:1,failed:false});
  assert.deepEqual(waiting,{publicationRequired:true,status:'PUBLICATION_APPROVAL_REQUIRED'});
  assert.equal(publicationHandoff({mode:'routine',eligibleMissions:0,failed:false}).status,'NO_ELIGIBLE_MISSION');
  for(const failed of [true,undefined]){
    assert.deepEqual(publicationHandoff({mode:'routine',eligibleMissions:1,failed}),{publicationRequired:false,status:'TICK_FAILED'});
  }
  assert.deepEqual(publicationHandoff({mode:'publish',eligibleMissions:1,failed:false}),{publicationRequired:false,status:'PUBLISH_JOB'});
  assert.throws(()=>publicationHandoff({mode:'routine',eligibleMissions:101,failed:false}));
});
