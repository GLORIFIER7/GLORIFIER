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
