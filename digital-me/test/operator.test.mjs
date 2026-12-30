import test from 'node:test';import assert from 'node:assert/strict';import {generateKeyPairSync,createVerify} from 'node:crypto';import {appJwt,checkMode,run,APP_ID} from '../src/operator.mjs';
test('exact App identity',()=>assert.equal(APP_ID,'5876036'));
test('no automatic signed mutation',()=>{assert.throws(()=>checkMode({GITHUB_EVENT_NAME:'schedule'},'signed-probe'),/Manual confirmation/);assert.equal(checkMode({},'audit'),true);});
test('RS256 App JWT cryptographic signature',()=>{const k=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});const t=appJwt(APP_ID,k.privateKey,1800000000);const [a,b,c]=t.split('.');assert.equal(JSON.parse(Buffer.from(b,'base64url')).iss,APP_ID);const v=createVerify('RSA-SHA256');v.update(a+'.'+b);v.end();assert.equal(v.verify(k.publicKey,Buffer.from(c,'base64url')),true);});

const auditEnv={GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER',DIGITAL_ME_RUN_MODE:'audit'};
const auditFixture=(pulls,issues)=>async(url,options)=>{
  assert.equal(options.method,'GET');
  if(url.endsWith('/commits/main'))return Response.json({sha:'a'.repeat(40),commit:{tree:{sha:'b'.repeat(40)},verification:{verified:true,reason:'valid'}}});
  if(url.includes('/pulls?'))return Response.json(pulls);
  if(url.includes('/issues?'))return Response.json(issues);
  assert.fail('unexpected audit request');
};
test('read-only operator status labels bounded observations, not a complete inventory or live execution',async()=>{
  const pulls=Array.from({length:100},(_,i)=>({number:i+1}));
  const issues=pulls.map((item,i)=>i===0?{...item,pull_request:{}}:item);
  const status=await run(auditEnv,auditFixture(pulls,issues));
  assert.equal(status.mainTree,'b'.repeat(40));
  assert.equal(status.openPRs,100);
  assert.equal(status.openIssues,99);
  assert.equal(status.openPRsCountScope,'FIRST_PAGE_LOWER_BOUND');
  assert.equal(status.openIssuesCountScope,'FIRST_PAGE_LOWER_BOUND');
  assert.equal(status.fullyVerified,false);
  const small=await run(auditEnv,auditFixture([{number:1}],[{number:2}]));
  assert.equal(small.openPRsCountScope,'OBSERVED_FIRST_PAGE');
  assert.equal(small.openIssuesCountScope,'OBSERVED_FIRST_PAGE');
});
test('operator status refuses malformed duplicate or oversized inventories',async()=>{
  for(const pulls of [[null],[{number:1},{number:1}],Array.from({length:101},(_,i)=>({number:i+1}))]){
    await assert.rejects(run(auditEnv,auditFixture(pulls,[])),/Incomplete evidence/);
  }
});
