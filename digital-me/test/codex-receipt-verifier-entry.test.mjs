import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runCodexReceiptVerifier,verifierConnectionOptions,verifierFailureReason,verifierHost,verifierRole} from '../src/codex-receipt-verifier-entry.mjs';

const base='c'.repeat(40);
const missionId='mission-coding-'+'d'.repeat(64);
const url=`postgresql://${verifierRole}:p%40ss@${verifierHost}/glorifier?sslmode=verify-full`;
const attestation=Buffer.from(JSON.stringify({kind:'test'})).toString('base64');
const env=(extra={})=>({GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER',GITHUB_REF:'refs/heads/main',GITHUB_RUN_ATTEMPT:'1',
  GITHUB_SHA:base,GITHUB_RUN_ID:'42',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_ACTOR_ID:'32674233',GITHUB_TRIGGERING_ACTOR:'GLORIFIER7',
  DIGITAL_ME_RECEIPT_MISSION_ID:missionId,DIGITAL_ME_RECEIPT_VERIFIER_DATABASE_URL:url,GITHUB_TOKEN:'read-token',
  DIGITAL_ME_RULESET_ATTESTATION:attestation,...extra});

function deps(overrides={}){
  const calls={connect:0,ended:0,finalize:[],runtime:[],readMain:0};
  const client={query:async()=>assert.fail('verifier SQL is reached only through the receipt module'),end:async()=>{calls.ended++;}};
  const evidence={readMain:async()=>{calls.readMain++;return {sha:base,verified:true,reason:'valid'};},
    readMergedReceipt:async()=>({status:'MERGED'})};
  return {calls,deps:{
    connect:async options=>{calls.connect++;calls.options=options;return client;},
    githubReadApi:token=>{calls.token=token;return async()=>null;},
    createAttestedReadApi:({attestation:a,sourceSha,runId})=>{calls.attestation={a,sourceSha,runId};return async()=>null;},
    createGithubEvidence:({resolveManifest})=>{calls.resolveManifest=resolveManifest;return evidence;},
    checkoutRuntime:sourceSha=>async request=>{calls.runtime.push({sourceSha,...request});return true;},
    verifyAndFinalizeCodexReceipt:async args=>{calls.finalize.push(args);
      assert.equal(await args.verifyRuntime({sourceSha:base,recipeId:'scheduler-evidence-exact-name'}),true);
      return {status:'recorded',missionId,version:7,pr:9,head:'e'.repeat(40),mergeSha:'f'.repeat(40),candidateDigest:'a'.repeat(64)};},
    now:()=>1_800_000_000_000,
    ...overrides,
  }};
}

test('owner dispatch on signed main records one receipt through the independent login only',async()=>{
  const {calls,deps:d}=deps();
  const e=env();
  const out=await runCodexReceiptVerifier(e,d);
  assert.equal(out.status,'recorded');
  assert.equal(out.recorded,true);
  assert.equal(out.fullyVerified,false);
  assert.equal(out.sourceSha,base);
  assert.equal(calls.connect,1);
  assert.equal(calls.ended,1);
  assert.equal(calls.options.user,verifierRole);
  assert.equal(calls.options.ssl.rejectUnauthorized,true);
  assert.equal(calls.token,'read-token');
  assert.deepEqual(calls.attestation,{a:{kind:'test'},sourceSha:base,runId:'42'});
  assert.equal(calls.finalize.length,1);
  assert.equal(calls.finalize[0].missionId,missionId);
  assert.equal(calls.finalize[0].sourceSha,base);
  assert.deepEqual(calls.runtime,[{sourceSha:base,recipeId:'scheduler-evidence-exact-name'}]);
  // Secrets are removed from the environment before any network call.
  for(const key of ['DIGITAL_ME_RECEIPT_VERIFIER_DATABASE_URL','GITHUB_TOKEN','DIGITAL_ME_RULESET_ATTESTATION'])assert.equal(Object.hasOwn(e,key),false,key);
  await assert.rejects(calls.resolveManifest({}),/CODEX_RECEIPT_VERIFIER_DENIED/);
  assert.doesNotMatch(JSON.stringify(out),/p@ss|p%40ss|read-token/);
});

test('stale signed main stops before any database connection',async()=>{
  const {calls,deps:d}=deps({createGithubEvidence:()=>({readMain:async()=>({sha:'b'.repeat(40),verified:true,reason:'valid'}),readMergedReceipt:async()=>assert.fail()})});
  const out=await runCodexReceiptVerifier(env(),d);
  assert.deepEqual(out,{status:'STALE_SIGNED_MAIN',missionId,recorded:false,fullyVerified:false});
  assert.equal(calls.connect,0);
});

test('pending merge evidence is reported without a receipt and the connection still closes',async()=>{
  const {calls,deps:d}=deps({verifyAndFinalizeCodexReceipt:async()=>({status:'pending'})});
  const out=await runCodexReceiptVerifier(env(),d);
  assert.equal(out.status,'pending');
  assert.equal(out.recorded,false);
  assert.equal(calls.ended,1);
});

test('a finalize failure still closes the connection and surfaces only a fixed stage label',async()=>{
  const {calls,deps:d}=deps({verifyAndFinalizeCodexReceipt:async()=>{throw Error('INDEPENDENT_CODEX_RECEIPT_UNCONFIRMED');}});
  await assert.rejects(runCodexReceiptVerifier(env(),d),error=>{
    assert.deepEqual(verifierFailureReason(error),{reason:'receipt_check',stage:'INDEPENDENT_CODEX_RECEIPT_UNCONFIRMED'});return true;});
  assert.equal(calls.ended,1);
  assert.deepEqual(verifierFailureReason(Error('password=hunter2 leaked')),{reason:'unexpected'});
  assert.deepEqual(verifierFailureReason(Object.assign(Error('x'),{code:'53100'})),{reason:'database',sqlstate:'53100'});
});

test('non-owner, rerun, wrong ref, bad mission or the dispatcher login are denied before any read',async()=>{
  const cases=[
    {GITHUB_ACTOR_ID:'1'},{GITHUB_TRIGGERING_ACTOR:'someone'},{GITHUB_EVENT_NAME:'issue_comment'},
    {GITHUB_RUN_ATTEMPT:'2'},{GITHUB_REF:'refs/heads/feature'},{GITHUB_REPOSITORY:'fork/GLORIFIER'},
    {DIGITAL_ME_RECEIPT_MISSION_ID:'mission-coding-xyz'},{NODE_TLS_REJECT_UNAUTHORIZED:'0'},
    {DIGITAL_ME_RECEIPT_VERIFIER_DATABASE_URL:url.replace(verifierRole,'digital_me_dispatcher_login')},
    {DIGITAL_ME_RECEIPT_VERIFIER_DATABASE_URL:url.replace(verifierHost,'evil.example.com')},
    {GITHUB_TOKEN:''},{DIGITAL_ME_RULESET_ATTESTATION:'not base64!'},
  ];
  for(const extra of cases){
    const {calls,deps:d}=deps();
    await assert.rejects(runCodexReceiptVerifier(env(extra),d),/CODEX_RECEIPT_VERIFIER_DENIED/,JSON.stringify(extra));
    assert.equal(calls.connect,0);assert.equal(calls.readMain,0);
  }
});

test('connection options pin TLS, host, database and the receipt-only role',()=>{
  const o=verifierConnectionOptions(url);
  assert.equal(o.password,'p@ss');assert.equal(o.host,verifierHost);assert.equal(o.database,'glorifier');
  for(const bad of [url.replace('/glorifier?','/other?'),url+'#x',url.replace('sslmode=verify-full','sslmode=disable'),
    url.replace(':p%40ss',''),url+'&options=x',`mysql://${verifierRole}:p@${verifierHost}/glorifier`,'not a url'])
    assert.throws(()=>verifierConnectionOptions(bad),/CODEX_RECEIPT_VERIFIER_DENIED/,bad);
});

test('the entry never imports a publisher, App key or write path',()=>{
  const source=readFileSync(new URL('../src/codex-receipt-verifier-entry.mjs',import.meta.url),'utf8');
  for(const forbidden of ['DIGITAL_ME_APP_PRIVATE_KEY','dispatcher-app-transport','dispatcher-receipt-publisher','withDispatcherApp','method:\'POST\'','DIGITAL_ME_DISPATCHER_DATABASE_URL'])
    assert.equal(source.includes(forbidden),false,forbidden);
});
