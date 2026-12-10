import test from 'node:test';
import assert from 'node:assert/strict';
import {verifySchedulerWake} from '../src/dispatcher-scheduler-wake.mjs';

const root='/repos/GLORIFIER7/GLORIFIER', sha='a'.repeat(40);
const repo={id:1377237797,full_name:'GLORIFIER7/GLORIFIER'};
const run={id:48308984059,workflow_id:364904712,path:'.github/workflows/ci.yml',
  event:'push',head_branch:'main',head_sha:sha,run_attempt:1,status:'completed',conclusion:'success',
  repository:repo,head_repository:repo};
const event={action:'completed',repository:repo,workflow_run:run};
const signed={sha,commit:{verification:{verified:true,reason:'valid'}}};
const denied={message:'SCHEDULER_WAKE_DENIED'};

test('an eligible wake rereads the exact native push run and current signed main',async()=>{
  const reads=[];
  const api=async path=>{reads.push(path);return reads.length===1?run:signed;};
  assert.equal(await verifySchedulerWake({event,sourceSha:sha,api}),String(run.id));
  assert.deepEqual(reads,[root+'/actions/runs/'+run.id,root+'/commits/main']);
});
test('malformed, untrusted, rerun or stale envelopes make no API calls',async()=>{
  for(const change of [{id:'1?x=1'},{id:Number.MAX_SAFE_INTEGER+1},{workflow_id:1},
    {path:'.github/workflows/other.yml'},{event:'pull_request'},{head_branch:'feature'},
    {head_sha:'b'.repeat(40)},{run_attempt:2},{status:'in_progress'},{conclusion:'failure'},
    {head_repository:{...repo,id:1}},{repository:{...repo,full_name:'other/GLORIFIER'}}]){
    await assert.rejects(verifySchedulerWake({event:{...event,workflow_run:{...run,...change}},sourceSha:sha,
      api:async()=>assert.fail('unexpected network read')}),denied);
  }
  for(const change of [{action:'requested'},{repository:{...repo,id:1}}]){
    await assert.rejects(verifySchedulerWake({event:{...event,...change},sourceSha:sha,
      api:async()=>assert.fail('unexpected network read')}),denied);
  }
});
test('REST disagreement, moved or unsigned main, and upstream failures are hard denials',async()=>{
  for(const response of [{...run,id:99},{...run,run_attempt:2},{...run,conclusion:'failure'},null]){
    await assert.rejects(verifySchedulerWake({event,sourceSha:sha,api:async path=>{
      assert.ok(path.includes('/actions/runs/'));return response;
    }}),denied);
  }
  for(const response of [{...signed,sha:'b'.repeat(40)},
    {sha,commit:{verification:{verified:false,reason:'unsigned'}}},null]){
    await assert.rejects(verifySchedulerWake({event,sourceSha:sha,api:async path=>path.includes('/actions/runs/')?run:response}),denied);
  }
  await assert.rejects(verifySchedulerWake({event,sourceSha:sha,api:async()=>{throw Error('private diagnostic');}}),denied);
});
