import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyPublicationGateFromGitHub} from '../src/publication-gate-reader.mjs';

const base='https://api.github.com/repos/GLORIFIER7/GLORIFIER';
const env={GITHUB_TOKEN:'t0k',GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER',GITHUB_RUN_ID:'4242'};
const good={
  [`${base}/environments/digital-me-publication-approval`]:{name:'digital-me-publication-approval',can_admins_bypass:false,
    protection_rules:[{type:'required_reviewers',prevent_self_review:true,reviewers:[{type:'User',reviewer:{id:7}}]}],
    deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}},
  [`${base}/environments/digital-me-publication-approval/deployment-branch-policies?per_page=100`]:{branch_policies:[{name:'main',type:'branch'}]},
  [`${base}/actions/runs/4242/approvals`]:[{state:'approved',user:{id:7,login:'zernaeus'},environments:[{name:'digital-me-publication-approval'}]}],
  [`${base}/actions/runs/4242`]:{id:4242,triggering_actor:{id:32674233,login:'GLORIFIER7'}},
};
function fake(routes,status={}){
  const calls=[];
  const fetchImpl=async(url,init)=>{
    calls.push({url,init});
    const s=status[url]??(Object.hasOwn(routes,url)?200:404);
    return {status:s,ok:s>=200&&s<300,json:async()=>structuredClone(routes[url])};
  };
  return {fetchImpl,calls};
}
const code=async(p,c)=>assert.rejects(p,e=>e.code===c,c);

test('reads exactly the four gate endpoints with the run token and verifies the gate',async()=>{
  const {fetchImpl,calls}=fake(good);
  assert.deepEqual(await verifyPublicationGateFromGitHub({env,fetchImpl}),{reviewerCount:1,approvers:['zernaeus']});
  assert.deepEqual(calls.map(c=>c.url).sort(),Object.keys(good).sort());
  for(const {init} of calls){
    assert.equal(init.method,'GET');assert.equal(init.redirect,'error');
    assert.equal(init.headers.Authorization,'Bearer t0k');
  }
});

test('the triggering actor comes from the live run, so a self-approval is refused',async()=>{
  const routes={...good,[`${base}/actions/runs/4242`]:{triggering_actor:{id:7,login:'zernaeus'}}};
  await code(verifyPublicationGateFromGitHub({env,fetchImpl:fake(routes).fetchImpl}),'GATE_SELF_APPROVED');
  const noActor={...good,[`${base}/actions/runs/4242`]:{}};
  await code(verifyPublicationGateFromGitHub({env,fetchImpl:fake(noActor).fetchImpl}),'GATE_TRIGGERING_ACTOR_UNKNOWN');
});

test('a missing environment reads as unconfigured and fails closed',async()=>{
  const routes={...good};delete routes[`${base}/environments/digital-me-publication-approval`];
  await code(verifyPublicationGateFromGitHub({env,fetchImpl:fake(routes).fetchImpl}),'GATE_ENVIRONMENT_MISSING');
});

test('any refused, failed or unreadable read fails closed',async()=>{
  for(const url of Object.keys(good))
    for(const s of [401,403,500])
      await code(verifyPublicationGateFromGitHub({env,fetchImpl:fake(good,{[url]:s}).fetchImpl}),'GATE_READ_FAILED');
  await code(verifyPublicationGateFromGitHub({env,fetchImpl:async()=>{throw new TypeError('network');}}),'GATE_READ_FAILED');
  await code(verifyPublicationGateFromGitHub({env,fetchImpl:async()=>({status:200,ok:true,json:async()=>{throw new SyntaxError('bad');}})}),'GATE_READ_FAILED');
});

test('a missing token, another repository or a malformed run id reads nothing',async()=>{
  for(const bad of [{...env,GITHUB_TOKEN:''},{...env,GITHUB_TOKEN:undefined}]){
    const {fetchImpl,calls}=fake(good);
    await code(verifyPublicationGateFromGitHub({env:bad,fetchImpl}),'GATE_TOKEN_MISSING');assert.equal(calls.length,0);
  }
  for(const bad of [{...env,GITHUB_REPOSITORY:'someone/fork'},{...env,GITHUB_RUN_ID:'1/../../x'},{...env,GITHUB_RUN_ID:''}]){
    const {fetchImpl,calls}=fake(good);
    await code(verifyPublicationGateFromGitHub({env:bad,fetchImpl}),'GATE_RUN_UNKNOWN');assert.equal(calls.length,0);
  }
});
