import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyPublishingSigner } from '../src/signer-readback.mjs';
const source='a'.repeat(40),now=1000000;
const env={GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER',GITHUB_REF:'refs/heads/main',
  GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_ACTOR_ID:'32674233',
  GITHUB_TRIGGERING_ACTOR:'GLORIFIER7',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:source,
  DIGITAL_ME_CONFIRM_SIGNER_READBACK:'true',DIGITAL_ME_APP_PRIVATE_KEY:'fixture'};
function fixture({wrongScope=false,wrongMain=false,wrongApp=false,revokeStatuses=[204]}={}){
  const calls=[];
  const options={now:()=>now,sign:(app,pem)=>{
    assert.equal(app,'5876036');assert.equal(pem,'fixture');return 'test-jwt';
  },fetcher:async(url,{method,body})=>{
    const p=new URL(url).pathname;calls.push([method,p]);
    if(p.endsWith('/installation'))return Response.json({id:184709765,app_id:wrongApp?1:5876036,
      account:{login:'GLORIFIER7'},repository_selection:'selected'});
    if(p.endsWith('/access_tokens')){
      assert.deepEqual(JSON.parse(body),{repositories:['GLORIFIER'],permissions:{contents:'read'}});
      return Response.json({token:'test-read-token',expires_at:new Date(now+3500000).toISOString(),
        permissions:{contents:wrongScope?'write':'read',metadata:'read'},repositories:[{full_name:'GLORIFIER7/GLORIFIER'}]});
    }
    if(p.endsWith('/commits/main'))return Response.json({sha:wrongMain?'b'.repeat(40):source,commit:{verification:{verified:true,reason:'valid'}}});
    assert.equal(p,'/installation/token');
    const status=revokeStatuses.shift();
    if(status instanceof Error)throw status;
    return new Response(null,{status});
  }};
  return {calls,options};
}
test('signer verifies the exact App and signed main with a scoped read token and revokes it',async()=>{
  const {calls,options}=fixture();
  assert.equal((await verifyPublishingSigner(env,options)).status,'PUBLISHING_SIGNER_READBACK_VERIFIED');
  assert.deepEqual(calls.map(c=>c[0]),['GET','POST','GET','DELETE']);
});
test('no key use or API reads on unauthorized, scheduled or repeated dispatch',async()=>{
  for(const context of [{GITHUB_REF:'refs/heads/review'},{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_EVENT_NAME:'schedule'},{GITHUB_TRIGGERING_ACTOR:'different'},{DIGITAL_ME_CONFIRM_SIGNER_READBACK:'false'}])
    await assert.rejects(verifyPublishingSigner({...env,...context},{sign:()=>assert.fail(),fetcher:()=>assert.fail()}),{message:'SIGNER_READBACK_CONTEXT_DENIED'});
});
test('wrong App issues no token; unexpected scopes and stale main revoke before denying',async()=>{
  const wrong=fixture({wrongApp:true});await assert.rejects(verifyPublishingSigner(env,wrong.options),/INSTALLATION_DENIED/);
  assert.equal(wrong.calls.length,1);
  for(const v of [{wrongScope:true},{wrongMain:true},{revokeStatuses:[403]}]){
    const {calls,options}=fixture(v);await assert.rejects(verifyPublishingSigner(env,options),/DENIED|UNCONFIRMED/);
    assert.equal(calls.at(-1)[0],'DELETE');
  }
});

test('the process key is removed before signing, and stays removed if signing fails',async()=>{
  const original=process.env.DIGITAL_ME_APP_PRIVATE_KEY;
  try{
    process.env.DIGITAL_ME_APP_PRIVATE_KEY='fixture';
    await assert.rejects(verifyPublishingSigner({...env},{sign:()=>{throw Error('fixture');}}),{message:'fixture'});
    assert.equal(process.env.DIGITAL_ME_APP_PRIVATE_KEY,'fixture','injected context must not mutate real env');
    const saved=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
    try{
      Object.assign(process.env,env);
      await assert.rejects(verifyPublishingSigner(process.env,{sign:(_app,pem)=>{
        assert.equal(pem,'fixture');
        assert.equal(process.env.DIGITAL_ME_APP_PRIVATE_KEY,undefined);
        throw Error('signing failed');
      }}),{message:'signing failed'});
      assert.equal(process.env.DIGITAL_ME_APP_PRIVATE_KEY,undefined);
    }finally{
      for(const [k,v] of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;
    }
  }finally{
    if(original===undefined)delete process.env.DIGITAL_ME_APP_PRIVATE_KEY;
    else process.env.DIGITAL_ME_APP_PRIVATE_KEY=original;
  }
});
test('revocation retries once on transient failure without minting another token',async()=>{
  for(const first of [502,new TypeError('network failure')]){
    const {calls,options}=fixture({revokeStatuses:[first,204]});
    await verifyPublishingSigner(env,options);
    assert.deepEqual(calls.map(([method])=>method),['GET','POST','GET','DELETE','DELETE']);
  }
});
test('unconfirmed revocation is reported as failure, not success or another issuance',async()=>{
  for(const [statuses,count] of [[[502,502],2],[[502,401],2],[[200],1],[[429],1]]){
    const {calls,options}=fixture({revokeStatuses:statuses});
    await assert.rejects(verifyPublishingSigner(env,options),{message:'SIGNER_READBACK_REVOKE_UNCONFIRMED'});
    assert.equal(calls.filter(([method])=>method==='POST').length,1);
    assert.equal(calls.filter(([method])=>method==='DELETE').length,count);
  }
});
