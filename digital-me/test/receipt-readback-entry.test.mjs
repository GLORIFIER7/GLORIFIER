import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildReceipt,canonical,readbackConnectionOptions,readbackHost,readbackRole,reportReadback,runReceiptReadback} from '../src/receipt-readback-entry.mjs';
import * as codexAdmission from '../src/dispatcher-codex-standing-scope.mjs';
import {recipeId as codexRecipeId,recipePaths as codexRecipePaths} from '../src/dispatcher-scheduler-evidence-recipe.mjs';

const base='c'.repeat(40),head='e'.repeat(40),merge='f'.repeat(40),digest='a'.repeat(64);
const id='mission-coding-'+'d'.repeat(64);
const url=`postgresql://${readbackRole}:p%40ss@${readbackHost}/glorifier?sslmode=verify-full`;
const common={schemaVersion:1,missionId:id,repository:'GLORIFIER7/GLORIFIER',base,recipeId:'scheduler-evidence-exact-name',
  grantId:'digital-me-grant-'+'d'.repeat(64),attempt:1,maximumCostMicrousd:0,candidateDigest:digest};
const row=()=>({id,requester:'github:32674233',title:'GitHub fix #471',objective:'free text that must never be printed',
  status:'completed',version:6,verificationState:'pending-external-evidence',updatedAt:'2026-12-14T09:47:01.123Z',
  lastError:'secret-looking error',leaseOwner:null,
  evidenceRefs:['https://github.com/GLORIFIER7/GLORIFIER/pull/1452','https://github.com/GLORIFIER7/GLORIFIER/commit/'+merge,'https://evil.example/x'],
  dispatcher:{phase:'merged-reconciled',base,head,pr:1452,digest,recipeId:'scheduler-evidence-exact-name',grantId:common.grantId,
    attempts:1,mergeSha:merge,note:'unexpected',provenance:[
      {...common,phase:'publishing',outcome:'CANDIDATE_VERIFIED',at:'2026-12-14T09:20:00.000Z',workerId:'github-run-49253387984',
        candidateVerification:{baselinePassed:true,redReproduced:true,greenPassed:true,independentVerifierPassed:true,log:'x'}},
      {...common,phase:'awaiting-review',outcome:'SIGNED_DRAFT_VERIFIED',at:'2026-12-14T09:22:00.000Z',workerId:'github-run-49253387984',
        head,pr:1452,signatureVerified:true,ciJobsCreated:true},
      {...common,phase:'merged-reconciled',outcome:'PROTECTED_MERGE_RECONCILED',at:'2026-12-14T09:47:01.123Z',workerId:'github-run-49255855183',
        head,pr:1452,mergeSha:merge,mainSha:merge,mergedAt:'2026-12-14T09:35:47Z',reviewerId:32674233,checkIds:[1,2,3,4,5,6],
        protectedSourceVerified:true,repairRuntimeVerified:true,error:'drop me'}]}});
const env=(extra={})=>({GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER',GITHUB_REF:'refs/heads/main',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:base,
  GITHUB_RUN_ID:'77',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_ACTOR_ID:'32674233',GITHUB_TRIGGERING_ACTOR:'GLORIFIER7',
  DIGITAL_ME_RECEIPT_MISSION_ID:id,DIGITAL_ME_DISPATCHER_DATABASE_URL:url,...extra});

test('receipt keeps only allow-listed, format-checked fields and lists what was withheld',()=>{
  const {receipt,receiptCanonical,receiptSha256}=buildReceipt(row());
  const text=JSON.stringify(receipt);
  for(const hidden of ['free text','secret-looking','evil.example','unexpected','drop me','"log"'])assert.ok(!text.includes(hidden),hidden);
  assert.equal(receipt.status,'completed');assert.equal(receipt.version,6);
  assert.equal(receipt.dispatcher.phase,'merged-reconciled');assert.equal(receipt.dispatcher.mergeSha,merge);
  assert.equal(receipt.dispatcher.digest,digest);assert.equal(receipt.dispatcher.pr,1452);
  assert.deepEqual(receipt.dispatcher.provenance.map(e=>e.outcome),['CANDIDATE_VERIFIED','SIGNED_DRAFT_VERIFIED','PROTECTED_MERGE_RECONCILED']);
  assert.deepEqual(receipt.dispatcher.provenance[2].checkIds,[1,2,3,4,5,6]);
  assert.equal(receipt.dispatcher.provenance[0].candidateVerification.independentVerifierPassed,true);
  assert.deepEqual(receipt.evidenceRefs,['https://github.com/GLORIFIER7/GLORIFIER/pull/1452','https://github.com/GLORIFIER7/GLORIFIER/commit/'+merge]);
  assert.deepEqual(receipt.omitted,['dispatcher.note','dispatcher.provenance[0].candidateVerification.log','dispatcher.provenance[2].error','evidenceRefs[2]']);
  assert.equal(receiptCanonical,canonical(receipt));
  assert.equal(receiptSha256,createHash('sha256').update(receiptCanonical).digest('hex'));
  assert.equal(buildReceipt(row()).receiptSha256,receiptSha256,'stable hash');
});

test('a recovered mission shows how it was recovered and which updated head was merged',()=>{
  const r=row(),[candidate,draft,merged]=r.dispatcher.provenance;
  const settled={...common,phase:'retryable',outcome:'PUBLICATION_COMMIT_ONLY',publication:'PUBLICATION_COMMIT_ONLY',recovered:true,at:'2026-12-14T09:21:00.000Z',workerId:'github-run-1'};
  delete candidate.candidateVerification.log;delete merged.error;delete r.dispatcher.note;
  r.dispatcher.provenance=[candidate,settled,{...draft,recovered:true},{...merged,mergedHead:base}];
  const {provenance}=buildReceipt(r).receipt.dispatcher;
  assert.deepEqual([provenance[1].publication,provenance[1].recovered,provenance[2].recovered,provenance[3].mergedHead],['PUBLICATION_COMMIT_ONLY',true,true,base]);
  assert.deepEqual(buildReceipt(r).receipt.omitted,['evidenceRefs[2]']);
});

test('unrecognized field names are counted without copying confidential names or values into the receipt',()=>{
  const r=row();
  const hiddenValues=['fixture-dispatcher-value-one','fixture-dispatcher-value-two','fixture-event-value','fixture-check-value'];
  r.dispatcher['synthetic-private-dispatcher-marker']=hiddenValues[0];
  r.dispatcher['synthetic-private-second-marker']=hiddenValues[1];
  r.dispatcher.provenance[0]['synthetic-private-event-marker']=hiddenValues[2];
  r.dispatcher.provenance[0].candidateVerification['synthetic-private-check-marker']=hiddenValues[3];
  const {receipt,receiptCanonical}=buildReceipt(r);
  assert.ok(!receiptCanonical.includes('synthetic-private-'));
  for(const value of hiddenValues)assert.ok(!receiptCanonical.includes(value),value);
  assert.deepEqual(receipt.omitted,[
    'dispatcher.note','dispatcher.provenance[0].candidateVerification.log',
    'dispatcher.provenance[0].candidateVerification.unknownFields:1',
    'dispatcher.provenance[0].unknownFields:1','dispatcher.provenance[2].error',
    'dispatcher.unknownFields:2','evidenceRefs[2]',
  ]);
});

test('a malformed value is withheld, never printed',()=>{
  const r=row();r.dispatcher.mergeSha='not a sha; DROP TABLE';r.dispatcher.provenance[1].head='<script>';
  const {receipt}=buildReceipt(r);
  assert.ok(!JSON.stringify(receipt).includes('DROP')&&!JSON.stringify(receipt).includes('<script>'));
  assert.ok(receipt.omitted.includes('dispatcher.mergeSha')&&receipt.omitted.includes('dispatcher.provenance[1].head'));
});

test('another requester or a malformed id is refused',()=>{
  assert.throws(()=>buildReceipt({...row(),requester:'github:1'}),/RECEIPT_READBACK_DENIED/);
  assert.throws(()=>buildReceipt({...row(),id:'mission-coding-x'}),/RECEIPT_READBACK_DENIED/);
});

test('runs only on the owner dispatch of signed main, first attempt, and drops the secret from env',async()=>{
  const seen=[];const read=async(options,missionId)=>{seen.push({options,missionId});return {id:missionId,payload:row()};};
  const e=env();const result=await runReceiptReadback(e,{readMissionRow:read});
  assert.equal(result.status,'RECEIPT_READBACK');assert.equal(result.readOnly,true);assert.equal(result.fullyVerified,false);
  assert.equal(result.sourceSha,base);assert.equal(result.runId,'77');
  assert.equal(seen[0].missionId,id);assert.equal(seen[0].options.user,readbackRole);assert.equal(seen[0].options.ssl.rejectUnauthorized,true);
  assert.equal(e.DIGITAL_ME_DISPATCHER_DATABASE_URL,undefined);
  assert.ok(!JSON.stringify(result).includes('p@ss')&&!JSON.stringify(result).includes('p%40ss'));
  for(const bad of [{GITHUB_EVENT_NAME:'schedule'},{GITHUB_EVENT_NAME:'push'},{GITHUB_ACTOR_ID:'1'},{GITHUB_TRIGGERING_ACTOR:'zernaeus'},
    {GITHUB_REF:'refs/heads/x'},{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_REPOSITORY:'fork/GLORIFIER'},{NODE_TLS_REJECT_UNAUTHORIZED:'0'},
    {DIGITAL_ME_RECEIPT_MISSION_ID:'mission-coding-1'}])
    await assert.rejects(runReceiptReadback(env(bad),{readMissionRow:async()=>assert.fail('must not read')}),/RECEIPT_READBACK_DENIED/);
});

test('a missing row is reported, not invented',async()=>{
  const result=await runReceiptReadback(env(),{readMissionRow:async()=>null});
  assert.equal(result.status,'RECEIPT_NOT_FOUND');assert.equal(result.receipt,undefined);
});

test('the database id decides; a payload naming another or no id is refused',async()=>{
  for(const found of [{id,payload:{...row(),id:'mission-coding-'+'b'.repeat(64)}},{id,payload:Object.fromEntries(Object.entries(row()).filter(([k])=>k!=='id'))},
    {id:'mission-coding-'+'b'.repeat(64),payload:row()}]){
    const result=await runReceiptReadback(env(),{readMissionRow:async()=>found});
    assert.equal(result.status,'RECEIPT_ID_MISMATCH');assert.equal(result.receipt,undefined);
  }
});

test('withheld provenance fields are named by their stored position',()=>{
  const r=row();const extra={...r.dispatcher.provenance[1]};
  r.dispatcher.provenance=[extra,extra,extra,...r.dispatcher.provenance];
  const {receipt}=buildReceipt(r);
  assert.equal(receipt.dispatcher.provenance.length,5);
  assert.deepEqual(receipt.omitted,['dispatcher.note','dispatcher.provenance[0..0]','dispatcher.provenance[3].candidateVerification.log',
    'dispatcher.provenance[5].error','evidenceRefs[2]']);
});

// A mission record with nothing to withhold, so `omitted` starts empty.
const cleanRow=()=>{
  const r=row();
  r.evidenceRefs.pop();delete r.dispatcher.note;
  delete r.dispatcher.provenance[0].candidateVerification.log;delete r.dispatcher.provenance[2].error;
  return r;
};

test('nothing the receipt covers is withheld without being named',()=>{
  assert.deepEqual(buildReceipt(cleanRow()).receipt.omitted,[]);
  for(const [change,named] of [
    [r=>{r.evidenceRefs.splice(1,0,'https://github.com/other/repo/pull/1');},'evidenceRefs[1]'],
    [r=>{r.evidenceRefs='https://evil.example/x';},'evidenceRefs'],
    [r=>{r.status='done; DROP';},'status'],
    [r=>{r.version='6';},'version'],
    [r=>{r.verificationState=['verified'];},'verificationState'],
    [r=>{r.updatedAt='2026-12-14T09:47:01.123+00:00';},'updatedAt'],
    [r=>{r.dispatcher='merged';},'dispatcher'],
    [r=>{r.dispatcher.provenance={0:'CLAIMED'};},'dispatcher.provenance'],
    [r=>{r.dispatcher.provenance.unshift(...Array(5).fill(r.dispatcher.provenance[0]));},'dispatcher.provenance[0..2]'],
    ...['status','version','verificationState','updatedAt','dispatcher','evidenceRefs'].map(field=>[r=>{r[field]=null;},field]),
    [r=>{r.dispatcher.provenance=null;},'dispatcher.provenance'],
    [r=>{r.dispatcher.provenance[1]=null;},'dispatcher.provenance[1]'],
    [r=>{r.dispatcher.provenance[1]='SIGNED';},'dispatcher.provenance[1]'],
    [r=>{r.dispatcher.provenance[0].candidateVerification='failed';},'dispatcher.provenance[0].candidateVerification'],
  ]){
    const r=cleanRow();change(r);
    const {receipt,receiptCanonical}=buildReceipt(r);
    assert.deepEqual(receipt.omitted,[named]);
    for(const hidden of ['other/repo','evil.example','DROP','+00:00'])assert.ok(!receiptCanonical.includes(hidden),hidden);
  }
});

test('absent fields are shown as null or empty, not reported as withheld',()=>{
  const {receipt}=buildReceipt({id,requester:'github:32674233'});
  assert.deepEqual(receipt.omitted,[]);
  assert.deepEqual([receipt.status,receipt.version,receipt.verificationState,receipt.updatedAt],[null,null,null,null]);
  assert.deepEqual([receipt.dispatcher,receipt.evidenceRefs],[{provenance:[]},[]]);
});

// Public receipt from owner-dispatched readback run 49554964220 (issue #1034). Its
// digest is already under review, so a complete record must keep hashing to it.
test('the published first-mission receipt keeps its digest',()=>{
  const suffix='ed532218589acb456cdb35e5ccc65223985a5f658705e2261314d305d1457260';
  const missionId='mission-coding-'+suffix,recipeId='scheduler-evidence-exact-name',grantId='digital-me-grant-'+suffix;
  const source='c4257907866cffa37d206594ba98be2739589b54',signed='fb994285b1ff4e3bca12460d3a753110c0761bf3';
  const merged='12d0903ef807519e294bb4a7afe28270e3618e6d',manifest='d56fa5ae71e7e3f0a75135adc6a3647f01f88d9e3baf724433e40d7697e7dead';
  const event=(phase,outcome,at,run,extra)=>({schemaVersion:1,missionId,repository:'GLORIFIER7/GLORIFIER',base:source,recipeId,grantId,
    workerId:'github-run-'+run,attempt:1,maximumCostMicrousd:0,phase,outcome,at,...extra});
  const {receipt,receiptSha256}=buildReceipt({id:missionId,requester:'github:32674233',status:'completed',version:5,
    verificationState:'pending-external-evidence',updatedAt:'2026-12-14T09:36:25.052Z',
    evidenceRefs:['pull/1452','commit/'+signed,'commit/'+merged].map(ref=>'https://github.com/GLORIFIER7/GLORIFIER/'+ref),
    dispatcher:{phase:'merged-reconciled',attempts:1,recipeId,grantId,base:source,head:signed,pr:1452,digest:manifest,mergeSha:merged,provenance:[
      event('preparing','CLAIMED','2026-12-14T09:26:47.412Z','49253387984'),
      event('publishing','CANDIDATE_VERIFIED','2026-12-14T09:26:51.357Z','49253387984',{candidateDigest:manifest,
        candidateVerification:{baselinePassed:true,redReproduced:true,greenPassed:true,independentVerifierPassed:true}}),
      event('awaiting-review','SIGNED_DRAFT_VERIFIED','2026-12-14T09:27:26.142Z','49253387984',{candidateDigest:manifest,
        pr:1452,head:signed,signatureVerified:true,ciJobsCreated:true}),
      event('merged-reconciled','PROTECTED_MERGE_RECONCILED','2026-12-14T09:36:25.052Z','49255855183',{candidateDigest:manifest,
        pr:1452,head:signed,mergeSha:merged,mainSha:merged,mergedAt:'2026-12-14T09:35:47Z',reviewerId:32674233,
        checkIds:[151532831275,151531947707,151531946959,151531946353,151531946696,151531946066],
        protectedSourceVerified:true,repairRuntimeVerified:true}),
    ]}});
  assert.deepEqual(receipt.omitted,[]);
  assert.equal(receiptSha256,'81d659bf45e0d464a347e06b35e6f34981ab39bf2cc74f7381618b6efe179a79');
});

test('connection is pinned to the dispatcher login, host and TLS',()=>{
  assert.equal(readbackConnectionOptions(url).host,readbackHost);
  for(const bad of [url.replace(readbackRole,'other'),url.replace(readbackHost,'evil.example'),url.replace('/glorifier','/other'),
    url+'&sslrootcert=x',url.replace('postgresql:','http:'),url.replace('p%40ss','p%ZZ'),'not a url',''])
    assert.throws(()=>readbackConnectionOptions(bad),/RECEIPT_READBACK_DENIED/);
});

test('a summary that cannot be written leaves the printed receipt standing',()=>{
  const report=(result,path)=>{
    const said=[],warned=[];
    const ok=reportReadback(result,path,{log:v=>said.push(JSON.parse(v)),warn:v=>warned.push(JSON.parse(v))});
    return {ok,said,warned};
  };
  const result={status:'RECEIPT_READBACK',sourceSha:merge,runId:'1',...buildReceipt(row())};
  const dir=mkdtempSync(join(tmpdir(),'receipt-readback-'));
  try{
    const file=join(dir,'summary.md');
    assert.deepEqual(report(result,file),{ok:true,said:[result],warned:[]});
    assert.ok(readFileSync(file,'utf8').includes(result.receiptSha256));
    // A folder can't be appended to. The run must not call the same receipt denied.
    assert.deepEqual(report(result,dir),{ok:true,said:[result],warned:[{status:'RECEIPT_SUMMARY_NOT_WRITTEN',readOnly:true}]});
  }finally{rmSync(dir,{recursive:true});}
  assert.equal(report({status:'RECEIPT_NOT_FOUND'},undefined).ok,false);
});

test('workflow is owner-dispatched, read-only and exposes only the dispatcher login',()=>{
  const y=readFileSync(new URL('../../.github/workflows/digital-me-receipt-readback.yml',import.meta.url),'utf8');
  assert.match(y,/^on:\n  workflow_dispatch:/m);
  assert.ok(!/^\s*(schedule|push|pull_request|pull_request_target|issue_comment|workflow_run):/m.test(y));
  assert.match(y,/^permissions: \{\}$/m);
  assert.ok(!/:\s*write\b/.test(y),'no write permission');
  assert.match(y,/github\.actor_id == '32674233' && github\.triggering_actor == 'GLORIFIER7'/);
  assert.match(y,/github\.ref == 'refs\/heads\/main' && github\.run_attempt == 1/);
  assert.deepEqual([...y.matchAll(/secrets\.([A-Z_]+)/g)].map(m=>m[1]),['DIGITAL_ME_DISPATCHER_DATABASE_URL']);
  assert.match(y,/persist-credentials: false/);
  assert.match(y,/node digital-me\/src\/receipt-readback-entry\.mjs/);
});

// Codex proposal missions that passed the dispatcher's Codex path.
const codexCommentId=987654321,codexHead='1'.repeat(40),codexSource='2'.repeat(40);
const codexKey=`github:GLORIFIER7/GLORIFIER:comment:${codexCommentId}`;
const codexId='mission-coding-'+createHash('sha256').update(codexKey).digest('hex');
const codexScope=(extra={})=>({missionId:codexId,sourceSha:codexSource,proposalNumber:1500,proposalHead:codexHead,
  commentId:codexCommentId,submitter:'github:199175422',recipeId:codexRecipeId,paths:[...codexRecipePaths],
  maximumCostMicrousd:0,candidateDigest:'a'.repeat(64),...extra});
const codexRow=(objective={},scope=codexScope())=>{
  const r={...row(),id:codexId,idempotencyKey:codexKey,title:'GitHub proposal #1500',
    objective:JSON.stringify({schemaVersion:2,repository:'GLORIFIER7/GLORIFIER',submitter:'github:199175422',intent:'fix',
      executionAuthorized:false,target:{kind:'pull_request',number:1500,headSha:codexHead},commentId:codexCommentId,
      sourceSnapshotSha:codexSource,...objective})};
  r.dispatcher={...r.dispatcher,...(scope===null?{}:{codexScope:scope})};
  return r;
};

test('a mission that passed the dispatcher Codex path is attributed to codex/fix inside the hashed receipt',()=>{
  const {receipt,receiptCanonical,receiptSha256}=buildReceipt(codexRow(),codexAdmission);
  assert.deepEqual(receipt.attribution,{collaboratorId:'codex',intent:'fix'});
  assert.ok(receiptCanonical.includes('"attribution":{"collaboratorId":"codex","intent":"fix"}'));
  assert.equal(receiptSha256,createHash('sha256').update(receiptCanonical).digest('hex'));
  assert.ok(!receiptCanonical.includes('987654321'),'no objective text is copied');
  assert.ok(receipt.omitted.includes('dispatcher.codexScope'),'the scope itself is not published');
});

test('owner-lane, unclaimed and non-admissible missions get no attribution',()=>{
  assert.equal(Object.hasOwn(buildReceipt(row(),codexAdmission).receipt,'attribution'),false);
  for(const bad of [
    codexRow({},null),                                       // Codex-shaped but never claimed by the dispatcher
    {...codexRow(),dispatcher:undefined},
    codexRow({},codexScope({proposalHead:'3'.repeat(40)})), // scope for another proposal head
    codexRow({},codexScope({recipeId:'another-recipe'})),
    codexRow({},codexScope({maximumCostMicrousd:1})),
    codexRow({submitter:'github:1'}),
    codexRow({intent:'review'}),
    codexRow({executionAuthorized:true}),
    codexRow({sourceSnapshotSha:codexHead}),
    {...codexRow(),title:'GitHub proposal #1501'},
    {...codexRow(),idempotencyKey:'github:GLORIFIER7/GLORIFIER:comment:1'},
    {...codexRow(),objective:'not json'},
  ])assert.equal(Object.hasOwn(buildReceipt(bad,codexAdmission).receipt,'attribution'),false);
  // Without the admission module there is never attribution.
  assert.equal(Object.hasOwn(buildReceipt(codexRow()).receipt,'attribution'),false);
  assert.equal(Object.hasOwn(buildReceipt(codexRow(),{readCodexMissionBinding:()=>({missionId:codexId})}).receipt,'attribution'),false);
});

test('the readback loads the Codex admission module only after removing the database URL',async()=>{
  const payload=codexRow();
  const e={...env(),DIGITAL_ME_RECEIPT_MISSION_ID:codexId};
  const result=await runReceiptReadback(e,{readMissionRow:async(_o,missionId)=>{
    assert.equal(Object.hasOwn(e,'DIGITAL_ME_DISPATCHER_DATABASE_URL'),false);
    return {id:missionId,payload};}});
  assert.equal(result.status,'RECEIPT_READBACK');
  assert.deepEqual(result.receipt.attribution,{collaboratorId:'codex',intent:'fix'});
});

// Checked on source text, because a test process may already have the module loaded.
test('the credentialed readback and receipt binding statically import nothing beyond Node built-ins',()=>{
  const specifiers=file=>[...readFileSync(new URL(file,import.meta.url),'utf8').matchAll(/^import\s(?:[^'";]*?\sfrom\s)?['"]([^'"]+)['"]/gm)].map(m=>m[1]);
  assert.deepEqual(specifiers('../src/receipt-readback-entry.mjs').filter(s=>!s.startsWith('node:')),[]);
  assert.deepEqual(specifiers('../src/receipt-binding.mjs').filter(s=>!s.startsWith('node:')).sort(),
    ['./agent-capabilities.mjs','./receipt-readback-entry.mjs']);
  const source=readFileSync(new URL('../src/receipt-readback-entry.mjs',import.meta.url),'utf8');
  const removed=source.indexOf('delete env.DIGITAL_ME_DISPATCHER_DATABASE_URL');
  const loaded=source.indexOf("await import('./dispatcher-codex-standing-scope.mjs')");
  assert.ok(removed>0&&loaded>removed,'the Codex admission module is loaded only after the database URL is removed');
  assert.equal(source.split('dispatcher-codex-standing-scope.mjs').length-1,2,'one comment mention and one dynamic import only');
});
