import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {verifyAgentCardSignature} from '../lib/a2a-agent-card-signature.ts';
import {makeIngress, STAGING_ORIGIN} from './a2a-staging-core.mjs';

const cardPath='/.well-known/agent-card.json', jwksPath='/.well-known/agent-card-jwks.json';
const card=origin=>({name:'Isolated A2A',supportedInterfaces:[{url:origin+'/api/a2a/v1'}],skills:[]});
const env={STAGING_ORIGIN};
Object.defineProperty(env,'A2A_STAGING_TASKS',{get(){throw Error('Discovery must not touch task storage');}});
const ingress=(build=card)=>makeIngress(build,()=>true,{requireSignedDiscovery:true});
const call=(f,path,config=env,init={})=>f(new Request(STAGING_ORIGIN+path,init),config);
async function fixture(kid) {
  const pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  return Object.create(env,{STAGING_AGENT_CARD_SIGNING_JWK:{value:JSON.stringify({...await crypto.subtle.exportKey('jwk',pair.privateKey),kid})}});
}
const key1=await fixture('fixture-stage-1'), key2=await fixture('fixture-stage-2');

test('actual Worker selects required signed discovery',async()=>{
  const worker=await readFile(new URL('./a2a-staging-worker.mjs',import.meta.url),'utf8');
  assert.match(worker,/makeIngress\(stagingCard,isCompatibleA2AProtocolVersion,\{requireSignedDiscovery:true\}\)/);
});
test('signed card verifies against same-origin public JWKS and rejects tampering',async()=>{
  const f=ingress();
  const r=await call(f,cardPath,key1);
  const k=await call(f,jwksPath,key1);
  assert.equal(r.status,200);
  assert.equal(k.status,200);
  const signed=await r.json(), {keys:[jwk]}=await k.json();
  assert.deepEqual(Object.keys(jwk).sort(),['alg','crv','kid','kty','use','x','y']);
  const header=JSON.parse(Buffer.from(signed.signatures[0].protected,'base64url'));
  assert.equal(header.jku,STAGING_ORIGIN+jwksPath);
  assert.deepEqual(await verifyAgentCardSignature(signed,[{kid:jwk.kid,jwk}]),{valid:true,kid:jwk.kid});
  assert.equal((await verifyAgentCardSignature({...signed,name:'Tampered'},[{kid:jwk.kid,jwk}])).valid,false);
});
test('absent, malformed and production-only bindings fail closed',async()=>{
  const f=ingress(), invalid='not-a-key-and-must-not-appear';
  for(const path of [cardPath,jwksPath]) for(const config of [env,{STAGING_ORIGIN,A2A_AGENT_CARD_SIGNING_JWK:key1.STAGING_AGENT_CARD_SIGNING_JWK},{STAGING_ORIGIN,STAGING_AGENT_CARD_SIGNING_JWK:invalid}]){
    const r=await call(f,path,config);
    assert.equal(r.status,503);
    assert.ok(!(await r.text()).includes(invalid));
    assert.equal(r.headers.get('cache-control'),'no-store');
  }
});
test('one frozen representation per staging key, private ETag, HEAD and rotation',async()=>{
  let builds=0;
  const f=ingress(origin=>{builds++;return card(origin);});
  const responses=await Promise.all(Array.from({length:6},()=>call(f,cardPath,key1)));
  assert.equal(builds,1);
  const tag1=responses[0].headers.get('etag'), body=await responses[0].text();
  for(const r of responses.slice(1)) assert.equal(await r.text(),body);
  const tag2=(await call(f,jwksPath,key1)).headers.get('etag');
  assert.ok(tag1&&tag2&&tag1!==tag2);
  for(const [path,tag] of [[cardPath,tag1],[jwksPath,tag2]]){
    const head=await call(f,path,key1,{method:'HEAD'});
    assert.equal(head.headers.get('etag'),tag);
    assert.equal(await head.text(),'');
    assert.match(head.headers.get('cache-control'),/^private,/);
    assert.equal((await call(f,path,key1,{headers:{'If-None-Match':'W/'+tag}})).status,304);
  }
  for(const [path,tag] of [[cardPath,tag1],[jwksPath,tag2]]){
    const rotated=await call(f,path,key2,{headers:{'If-None-Match':tag}});
    assert.equal(rotated.status,200);
    assert.notEqual(rotated.headers.get('etag'),tag);
  }
  assert.equal(builds,2);
});
test('both discovery paths stay bound to the exact host and read-only methods',async()=>{
  const f=ingress();
  for(const path of [cardPath,jwksPath]){
    assert.equal((await call(f,path,key1,{method:'POST'})).status,405);
    assert.equal((await call(f,path+'?override=1',key1)).status,404);
    assert.equal((await f(new Request('https://glorifier.pages.dev'+path),key1)).status,404);
  }
});
