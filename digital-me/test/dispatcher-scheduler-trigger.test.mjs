import test from 'node:test';
import assert from 'node:assert/strict';
import {schedulerTriggerAllowed} from '../src/dispatcher-scheduler-trigger.mjs';

const ci={workflow_run:{name:'GLORIFIER CI',event:'push',head_branch:'main',conclusion:'success',
  head_repository:{full_name:'GLORIFIER7/GLORIFIER'},repository:{full_name:'GLORIFIER7/GLORIFIER'}}};
const run=(patch={})=>({workflow_run:{...ci.workflow_run,...patch}});
const env=(name,extra={})=>({GITHUB_EVENT_NAME:name,...extra});

test('schedule and owner dispatch keep their existing meaning',()=>{
  assert.equal(schedulerTriggerAllowed(env('schedule'),()=>null),true);
  assert.equal(schedulerTriggerAllowed(env('workflow_dispatch',{GITHUB_ACTOR_ID:'32674233',GITHUB_TRIGGERING_ACTOR:'GLORIFIER7'}),()=>null),true);
  assert.equal(schedulerTriggerAllowed(env('workflow_dispatch',{GITHUB_ACTOR_ID:'1',GITHUB_TRIGGERING_ACTOR:'GLORIFIER7'}),()=>null),false);
  assert.equal(schedulerTriggerAllowed(env('workflow_dispatch',{GITHUB_ACTOR_ID:'32674233',GITHUB_TRIGGERING_ACTOR:'someone'}),()=>null),false);
});

test('a successful CI run for a push to main may start a tick',()=>{
  assert.equal(schedulerTriggerAllowed(env('workflow_run'),()=>ci),true);
});

test('CI runs from pull requests, forks, other branches, failures or other workflows never start a tick',()=>{
  for(const patch of [{event:'pull_request'},{event:'pull_request_target'},{head_branch:'feature'},{conclusion:'failure'},
    {conclusion:'cancelled'},{name:'Other workflow'},{head_repository:{full_name:'attacker/GLORIFIER'}},
    {repository:{full_name:'attacker/GLORIFIER'}},{head_repository:null}])
    assert.equal(schedulerTriggerAllowed(env('workflow_run'),()=>run(patch)),false,JSON.stringify(patch));
});

test('an unreadable or malformed event payload is refused, never assumed safe',()=>{
  for(const read of [()=>{throw Error('missing');},()=>null,()=>({}),()=>({workflow_run:'x'})])
    assert.equal(schedulerTriggerAllowed(env('workflow_run'),read),false);
  for(const name of ['push','pull_request','pull_request_target','repository_dispatch','issue_comment',undefined])
    assert.equal(schedulerTriggerAllowed(env(name),()=>ci),false,String(name));
});
