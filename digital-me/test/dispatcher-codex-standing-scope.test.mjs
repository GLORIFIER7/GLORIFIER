import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {recipeId,recipePaths} from '../src/dispatcher-scheduler-evidence-recipe.mjs';
import {codexScopeMatchesCandidate,verifyCodexStandingProposal} from '../src/dispatcher-codex-standing-scope.mjs';

const repo='GLORIFIER7/GLORIFIER',sourceSha='a'.repeat(40),proposalHead='b'.repeat(40);
const missionId='mission-coding-'+createHash('sha256').update(`github:${repo}:comment:55`).digest('hex');
const changes=recipePaths.map((path,index)=>({path,before:'c'.repeat(40),after:String(index+1).repeat(40),contents:'YQ=='}));
const candidateDigest=createHash('sha256').update(JSON.stringify(changes)).digest('hex');
const scope={missionId,sourceSha,proposalHead,proposalNumber:9001,commentId:55,submitter:'github:199175422',
  recipeId,candidateDigest,paths:recipePaths,maximumCostMicrousd:0};
const candidate={missionId,base:sourceSha,recipeId,digest:candidateDigest,changes};
const actor={id:199175422,login:'chatgpt-codex-connector[bot]',type:'Bot'};
function evidence(){
  return {
    comment:{id:55,user:actor,issue_url:`https://api.github.com/repos/${repo}/issues/9001`,
      body:'/glorifier propose '+proposalHead,created_at:'2026-12-04T15:40:00Z',updated_at:'2026-12-04T15:40:00Z'},
    pr:{number:9001,state:'open',user:actor,head:{sha:proposalHead,repo:{full_name:repo}},base:{ref:'main',repo:{full_name:repo}}},
    diff:{status:'ahead',ahead_by:1,behind_by:0,base_commit:{sha:sourceSha},merge_base_commit:{sha:sourceSha},
      commits:[{sha:proposalHead}],files:changes.map(c=>({filename:c.path,sha:c.after,status:'modified'}))},
  };
}
function api(e){return async p=>p.includes('/issues/comments/')?e.comment:p.includes('/pulls/')?e.pr:e.diff;}
test('reviewed standing scope, candidate bytes and exact open proposal agree',async()=>{
  assert.equal(codexScopeMatchesCandidate(scope,candidate),true);
  assert.equal(await verifyCodexStandingProposal(scope,candidate,api(evidence())),true);
});
test('wrong identity, comment, path, byte digest or nonzero budget are denied without reading GitHub',async()=>{
  for(const patch of [{submitter:'github:2'},{maximumCostMicrousd:1},{paths:[...recipePaths,'package.json']},
    {commentId:56},{proposalHead:sourceSha},{candidateDigest:'d'.repeat(64)}]){
    let called=0;
    assert.equal(await verifyCodexStandingProposal({...scope,...patch},candidate,async()=>{called++;}),false);
    assert.equal(called,0);
  }
  assert.equal(codexScopeMatchesCandidate(scope,{...candidate,changes:changes.map(c=>({...c,contents:'Yg=='}))}),false);
});
test('base changes, edited PR comment, head drift, extra files, and output mismatch are denied',async()=>{
  for(const change of [e=>{e.diff.merge_base_commit.sha=proposalHead;},e=>{e.comment.updated_at='2026-12-04T15:41:00Z';},
    e=>{e.pr.head.sha='e'.repeat(40);},e=>{e.diff.files.push({filename:'package.json'});},
    e=>{e.diff.files[0].sha=sourceSha;},e=>{e.diff.files[0].status='renamed';}]){
    const e=evidence();change(e);
    assert.equal(await verifyCodexStandingProposal(scope,candidate,api(e)),false);
  }
});
test('closing or moving the proposal after the diff read is denied',async()=>{
  const e=evidence(), read=api(e);
  assert.equal(await verifyCodexStandingProposal(scope,candidate,async p=>{
    if(p.includes('/compare/'))e.pr.state='closed';
    return read(p);
  }),false);
});

test('dispatcher claims one exact authenticated agent mission then does not replay it',async()=>{
  const {dispatchMission}=await import('../src/mission-dispatcher.mjs');
  const now=Date.parse('2026-12-04T16:00:00Z');
  const outputSha='f'.repeat(40);
  let row={id:missionId,requester:'github:32674233',title:'GitHub proposal #9001',
    idempotencyKey:`github:${repo}:comment:55`,status:'blocked',version:1,steps:[],
    objective:JSON.stringify({schemaVersion:2,repository:repo,intent:'fix',commentId:55,
      target:{kind:'pull_request',number:9001,headSha:proposalHead},sourceSnapshotSha:sourceSha,
      submitter:'github:199175422',executionAuthorized:false})};
  const grant={repository:repo,missionId,base:sourceSha,recipeId,grantId:'pilot-exact',revoked:false,
    executionAuthorized:true,publicationAuthorized:true,maximumCostMicrousd:0,codexScope:scope,
    expiresAt:new Date(now+80_000).toISOString()};
  let auth=true,writes=0;
  const deps={now:()=>now,workerId:'verified-run',store:{get:async()=>structuredClone(row),
    save:async(next,version)=>{if(version!==row.version)return null;row=structuredClone({...next,version:version+1});return row;}},
    getAuthorization:async()=>grant,readMain:async()=>({sha:sourceSha,verified:true,reason:'valid'}),
    verifyCodexAdmission:async()=>auth,prepare:async()=>({...candidate,baselinePassed:true,redReproduced:true,greenPassed:true}),
    verifyCandidate:async()=>true,publish:async(_candidate,fence)=>{
      assert.deepEqual(fence.codexScope,scope);
      assert.equal(fence.leaseExpiresAt,grant.expiresAt);
      writes++;
      return {head:outputSha,pr:888};
    },readPublication:async()=>({head:outputSha,pr:888,missionId,base:sourceSha,digest:candidateDigest,
      author:'glorifier-digital-me[bot]',verified:true,reason:'valid',draft:true,ciJobsCreated:true})};
  auth=false;
  assert.equal((await dispatchMission(missionId,deps)).status,'DENIED');
  assert.equal(row.version,1);
  auth=true;
  grant.codexScope={...scope,proposalHead:'e'.repeat(40)};
  assert.equal((await dispatchMission(missionId,deps)).status,'DENIED');
  grant.codexScope=scope;
  assert.equal((await dispatchMission(missionId,deps)).status,'SIGNED_DRAFT_VERIFIED');
  assert.equal((await dispatchMission(missionId,deps)).status,'NOT_ELIGIBLE');
  assert.equal(writes,1);
});
