import test from 'node:test';
import assert from 'node:assert/strict';
import {schedulerTriggerAllowed} from '../src/dispatcher-scheduler-trigger.mjs';
const env=(name,extra={})=>({GITHUB_EVENT_NAME:name,GITHUB_REF:'refs/heads/main',...extra});

test('schedule and owner dispatch keep their existing meaning',()=>{
  assert.equal(schedulerTriggerAllowed(env('schedule')),true);
  assert.equal(schedulerTriggerAllowed(env('workflow_dispatch',{GITHUB_ACTOR_ID:'32674233',GITHUB_TRIGGERING_ACTOR:'GLORIFIER7'})),true);
  assert.equal(schedulerTriggerAllowed(env('workflow_dispatch',{GITHUB_ACTOR_ID:'1',GITHUB_TRIGGERING_ACTOR:'GLORIFIER7'})),false);
  assert.equal(schedulerTriggerAllowed(env('workflow_dispatch',{GITHUB_ACTOR_ID:'32674233',GITHUB_TRIGGERING_ACTOR:'someone'})),false);
});

test('a push to main may start a tick; a push anywhere else may not',()=>{
  assert.equal(schedulerTriggerAllowed(env('push')),true);
  for(const ref of ['refs/heads/feature','refs/tags/main','refs/pull/1/merge',undefined])
    assert.equal(schedulerTriggerAllowed(env('push',{GITHUB_REF:ref})),false,String(ref));
});

test('fork-reachable and comment events never start a tick',()=>{
  for(const name of ['pull_request','pull_request_target','workflow_run','repository_dispatch','issue_comment','merge_group',undefined])
    assert.equal(schedulerTriggerAllowed(env(name)),false,String(name));
});
