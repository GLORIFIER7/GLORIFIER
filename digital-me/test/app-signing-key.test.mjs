import test from 'node:test';
import assert from 'node:assert/strict';
import {createPublicKey,generateKeyPairSync,verify} from 'node:crypto';
import {appJwt,APP_ID} from '../src/operator.mjs';
import {makeJwt} from '../src/publish-reviewer-v3.mjs';
import {withDispatcherApp} from '../src/dispatcher-app-transport.mjs';
import {verifyPublishingSigner} from '../src/signer-readback.mjs';

const REFUSED=/^App signing key must be RSA of at least 2048 bits$/;
const readback={GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER',GITHUB_REF:'refs/heads/main',
  GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_ACTOR_ID:'32674233',GITHUB_TRIGGERING_ACTOR:'GLORIFIER7',
  GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:'a'.repeat(40),DIGITAL_ME_CONFIRM_SIGNER_READBACK:'true'};
const signedBy=(jwt,pem)=>{const cut=jwt.lastIndexOf('.');
  return verify('RSA-SHA256',Buffer.from(jwt.slice(0,cut)),createPublicKey(pem),Buffer.from(jwt.slice(cut+1),'base64url'));};
// GitHub answers 401 to every request, so nothing is ever published here.
async function bearersSent(run){
  const sent=[];
  await assert.rejects(()=>run(async(_url,{headers})=>{sent.push(headers.Authorization.slice('Bearer '.length));return new Response('',{status:401});}));
  return sent;
}
async function assertEverySigner(pem,accepted){
  for(const sign of [()=>appJwt(APP_ID,pem),()=>makeJwt(pem)]){
    if(accepted)assert.ok(signedBy(sign(),pem));
    else assert.throws(sign,e=>REFUSED.test(e.message));
  }
  for(const run of [fetcher=>withDispatcherApp(pem,()=>assert.fail('must not publish'),fetcher),
    fetcher=>verifyPublishingSigner({...readback,DIGITAL_ME_APP_PRIVATE_KEY:pem},{fetcher})]){
    const sent=await bearersSent(run);
    assert.equal(sent.length,accepted?1:0,'a refused key never reaches GitHub');
    if(accepted)assert.ok(signedBy(sent[0],pem));
  }
}

// Undersized keys are disposable fixtures: they exist only to prove that they are refused.
for(const [modulusLength,accepted] of [[1024,false],[2047,false],[2048,true],[3072,true]]){
  test(`every App signer applies the 2048-bit minimum: RSA ${modulusLength} accepted=${accepted}`,async()=>{
    const {privateKey}=generateKeyPairSync('rsa',{modulusLength});
    // GitHub issues PKCS#1; a converted PKCS#8 copy of the same key must behave the same.
    for(const type of ['pkcs1','pkcs8'])await assertEverySigner(privateKey.export({type,format:'pem'}),accepted);
  });
}
test('keys that are not plain RSA are refused by every App signer',async()=>{
  for(const {privateKey} of [generateKeyPairSync('ec',{namedCurve:'prime256v1'}),generateKeyPairSync('rsa-pss',{modulusLength:2048})])
    await assertEverySigner(privateKey.export({type:'pkcs8',format:'pem'}),false);
});
