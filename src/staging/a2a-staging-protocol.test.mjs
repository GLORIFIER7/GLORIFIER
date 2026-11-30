import {test} from 'node:test';
import assert from 'node:assert/strict';
import {makeIngress,makeObjectHandler,STAGING_ORIGIN} from './a2a-staging-core.mjs';
const token='a'.repeat(64), env={STAGING_ORIGIN,STAGING_BEARER_TOKEN:token};
const version=v=>v==='1.0';
const card=()=>({name:'Isolated test card',version:'1'});
const cardURL=STAGING_ORIGIN+'/.well-known/agent-card.json';
const rpc=(method,params={},override={})=>new Request(STAGING_ORIGIN+'/api/a2a/v1',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','A2A-Version':'1.0',...override},body:JSON.stringify({jsonrpc:'2.0',id:'request-1',method,params})});
const storage={sql:{exec:()=>({toArray:()=>[]})}};
const fallback=()=>async payload=>({jsonrpc:'2.0',id:payload.id,error:{code:-32601,message:'Method not found'}});
function endpoints(){const object=makeObjectHandler(storage,env,version,fallback);return {object,ingress:req=>makeIngress(card,version)(req,{...env,A2A_STAGING_TASKS:{idFromName:x=>x,get:()=>({fetch:object})}})};}
test('discovery supports private revalidation and a stable content ETag',async()=>{const f=makeIngress(card,version);const first=await f(new Request(cardURL),env);assert.equal(first.status,200);assert.match(first.headers.get('cache-control'),/private.*max-age=0/);const tag=first.headers.get('etag');assert.match(tag,/^"[a-f0-9]{64}"$/);const head=await f(new Request(cardURL,{method:'HEAD'}),env);assert.equal(head.headers.get('etag'),tag);assert.equal(await head.text(),'');const cached=await f(new Request(cardURL,{headers:{'If-None-Match':'W/'+tag}}),env);assert.equal(cached.status,304);assert.equal(await cached.text(),'');const changed=await makeIngress(()=>({...card(),version:'2'}),version)(new Request(cardURL,{headers:{'If-None-Match':tag}}),env);assert.equal(changed.status,200);assert.notEqual(changed.headers.get('etag'),tag);});
for(const [method,code] of [['CreateTaskPushNotificationConfig',-32003],['GetTaskPushNotificationConfig',-32003],['ListTaskPushNotificationConfigs',-32003],['DeleteTaskPushNotificationConfig',-32003],['SendStreamingMessage',-32004],['SubscribeToTask',-32004],['GetExtendedAgentCard',-32004]])test(`${method} returns its declared unsupported capability error`,async()=>{for(const f of Object.values(endpoints())){const res=await f(rpc(method));assert.equal(res.status,200);const body=await res.json();assert.equal(body.id,'request-1');assert.equal(body.error.code,code);}});
test('unsupported version returns the protocol error and request ID',async()=>{for(const f of Object.values(endpoints())){const res=await f(rpc('ListTasks',{}, {'A2A-Version':'99.0'}));assert.equal(res.status,400);const body=await res.json();assert.equal(body.id,'request-1');assert.equal(body.error.code,-32009);}});
test('unsupported message media returns ContentTypeNotSupportedError',async()=>{for(const f of Object.values(endpoints())){for(const part of [{raw:'dGNr',mediaType:'application/x-unsupported'},{url:'https://invalid.example/file',mediaType:'image/png'},{text:'hello',mediaType:'image/png'}]){const res=await f(rpc('SendMessage',{message:{role:'ROLE_USER',messageId:'m',parts:[part]}}));assert.equal(res.status,200);const body=await res.json();assert.equal(body.id,'request-1');assert.equal(body.error.code,-32005);}}});
test('authentication still precedes all protocol errors and RPC responses cannot be cached',async()=>{for(const f of Object.values(endpoints())){const res=await f(rpc('GetExtendedAgentCard',{}, {Authorization:'Bearer invalid','A2A-Version':'99.0'}));assert.equal(res.status,401);assert.equal(res.headers.get('cache-control'),'no-store');}});
test('unknown operations and malformed message parts still delegate to normal validation',async()=>{const {ingress}=endpoints();for(const [method,params] of [['Unrecognized',{}],['SendMessage',{message:{role:'ROLE_USER',messageId:'m',parts:[{text:'x',raw:'dGNr'}]}}]]){const r=await ingress(rpc(method,params));assert.equal((await r.json()).error.code,-32601);}});

test('wrong HTTP Content-Type returns A2A -32005 with correlated ID without accessing storage',async()=>{
  for(const f of Object.values(endpoints())){
    const r=await f(rpc('SendMessage',{message:{role:'ROLE_USER',messageId:'media-1',parts:[{text:'test'}]}},{'Content-Type':'text/plain'}));
    assert.equal(r.status,415);assert.equal(r.headers.get('cache-control'),'no-store');
    const body=await r.json();assert.equal(body.id,'request-1');assert.equal(body.error.code,-32005);
  }
});
test('wrong HTTP Content-Type with malformed or oversized body remains bounded',async()=>{
  for(const f of Object.values(endpoints())){
    for(const [body,status,code] of [['not json',415,-32005],['x'.repeat(65537),413,-32600]]){
      const r=await f(new Request(STAGING_ORIGIN+'/api/a2a/v1',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'text/plain','A2A-Version':'1.0'},body}));
      assert.equal(r.status,status);const result=await r.json();assert.equal(result.id,null);assert.equal(result.error.code,code);
    }
  }
});
test('wrong HTTP Content-Type never bypasses bearer authorization',async()=>{
  for(const f of Object.values(endpoints())){
    const r=await f(rpc('SendMessage',{}, {'Content-Type':'text/plain',Authorization:'Bearer invalid'}));
    assert.equal(r.status,401);assert.equal((await r.json()).error.code,-32600);
  }
});
