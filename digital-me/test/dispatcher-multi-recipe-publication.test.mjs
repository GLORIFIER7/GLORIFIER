import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {getDispatcherRepairRecipe} from '../src/dispatcher-repair-recipes.mjs';
import {createReceiptPublisher} from '../src/dispatcher-receipt-publisher.mjs';
import {createGithubEvidence} from '../src/dispatcher-github-evidence.mjs';

// Exact historical pre-repair fixture, not a live execution or a seeded defect.
const sourceBytes=Object.freeze(["import { readFileSync, statSync, appendFileSync } from 'node:fs';\nimport { pathToFileURL } from 'node:url';\nimport { admitCodingMission } from './coding-mission-admission.mjs';\n\nconst REQUESTER = 'github:32674233';\nconst COMMANDS = new Set(['/glorifier plan', '/glorifier explain', '/glorifier fix', '/glorifier review']);\n// Emit only fixed diagnostic categories; never print driver messages, DSNs, or event data.\nclass AdmissionFailure extends Error {}\nfunction ledgerFailure(error) {\n  const code = error?.code;\n  if (['28P01','28000'].includes(code)) return 'ADMISSION_DB_AUTH_FAILED';\n  if (code === '42501') return 'ADMISSION_DB_PERMISSION_DENIED';\n  if (['23502','23503','23505','23514','22P02'].includes(code)) return 'ADMISSION_DB_CONSTRAINT_FAILED';\n  if (['CERT_HAS_EXPIRED','DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE','UNABLE_TO_GET_ISSUER_CERT_LOCALLY','ERR_TLS_CERT_ALTNAME_INVALID','ERR_SSL_WRONG_VERSION_NUMBER'].includes(code)) return 'ADMISSION_DB_TLS_FAILED';\n  if (['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','08000','08001','08003','08004','08006','08007','08P01','57P01','57P02','57P03','57P04','57P05'].includes(code)) return 'ADMISSION_DB_NETWORK_FAILED';\n  return 'ADMISSION_DB_WRITE_FAILED';\n}\nasync function stage(code, operation, classify = () => code) {\n  try { return await operation(); }\n  catch (error) { throw new AdmissionFailure(classify(error)); }\n}\nfunction connection(value) {\n  let url;\n  try { url = new URL(value); } catch { throw new Error('Dedicated admission database URL required'); }\n  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.hash ||\n      url.searchParams.getAll('sslmode').length !== 1 || url.searchParams.get('sslmode') !== 'verify-full' ||\n      [...url.searchParams.keys()].some(key => key !== 'sslmode')) throw new Error('Dedicated admission database must use verified TLS');\n  url.search = '';\n  return url.toString();\n}\nasync function openScopedStore(connectionString) {\n  const { WorkerAutopilotMissionStore } = await import('../../src/lib/autopilot-worker-store.ts');\n  const { Client } = await import('pg');\n  // Reuse the existing transaction-local requester/RLS and atomic INSERT contract.\n  // Do not initialize schema, recover leases, or grant elevated worker access.\n  return new WorkerAutopilotMissionStore({ connectionString }, { requester: REQUESTER, allowAll: false },\n    (dsn, options) => new Client({ connectionString: dsn, ...options, ssl: { rejectUnauthorized: true } }));\n}\nasync function verify(context) {\n  const { verifyCodingTarget } = await import('./coding-target.mjs');\n  return verifyCodingTarget(context);\n}\nexport async function runAdmission({ env, event }, { verifyTarget = verify, openStore = openScopedStore, now } = {}) {\n  if (env?.DIGITAL_ME_ADMISSION_ENABLED !== 'true') return { status: 'DISABLED' };\n  if (!COMMANDS.has(event?.comment?.body)) return { status: 'IGNORED' };\n  const context = { env, event, token: env.GITHUB_TOKEN };\n  // The admission module first authenticates and verifies immutable GitHub context.\n  // No database connection is opened for ignored, forged, or stale commands.\n  try {\n    return await admitCodingMission(context, { verifyTarget: ctx => stage('ADMISSION_TARGET_FAILED', () => verifyTarget(ctx)), now, store: {\n      async create(mission) {\n        const dsn = await stage('ADMISSION_DSN_INVALID', () => connection(env.DIGITAL_ME_ADMISSION_DATABASE_URL));\n        const store = await stage('ADMISSION_STORE_OPEN_FAILED', () => openStore(dsn));\n        return stage('ADMISSION_DB_WRITE_FAILED', () => store.create(mission), ledgerFailure);\n      },\n    } });\n  } catch (error) {\n    if (error instanceof AdmissionFailure) throw error;\n    throw new AdmissionFailure('ADMISSION_CONTEXT_OR_RESULT_INVALID');\n  }\n}\nasync function main(env = process.env) {\n  const path = env.GITHUB_EVENT_PATH;\n  if (!path || statSync(path).size > 1024 * 1024) throw new Error('Missing or oversized event');\n  const result = await runAdmission({ env, event: JSON.parse(readFileSync(path, 'utf8')) });\n  const output = JSON.stringify(result);\n  console.log(output);\n  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, '## Coding mission admission\\n\\n`' + output + '`\\n');\n}\nif (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {\n  try { await main(); } catch (error) {\n    const code = error instanceof AdmissionFailure ? error.message : 'ADMISSION_EVENT_OR_SUMMARY_FAILED';\n    console.error('Coding admission not confirmed: ' + code + '; reconcile the immutable comment ID before retrying.');\n    process.exitCode = 1;\n  }\n}\n","import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nimport { runAdmission } from '../src/coding-admission-actions.mjs';\nconst repo='GLORIFIER7/GLORIFIER', sha='a'.repeat(40), owner=32674233;\nconst env={GITHUB_REPOSITORY:repo,GITHUB_EVENT_NAME:'issue_comment',GITHUB_REF:'refs/heads/main',GITHUB_ACTOR_ID:String(owner),GITHUB_TRIGGERING_ACTOR:'GLORIFIER7',GITHUB_SHA:sha,DIGITAL_ME_ADMISSION_ENABLED:'true',GITHUB_TOKEN:'test-only',DIGITAL_ME_ADMISSION_DATABASE_URL:'postgresql://example.invalid/db?sslmode=verify-full'};\nconst event={action:'created',repository:{full_name:repo},sender:{id:owner,type:'User'},issue:{number:1034,state:'open'},comment:{id:123,user:{id:owner,type:'User'},body:'/glorifier fix'}};\nconst evidence={schemaVersion:1,id:'github-comment-123',status:'TARGET_VERIFIED',repository:repo,intent:'fix',target:{kind:'issue',number:1034,headSha:null},requestedBy:owner,sourceSnapshotSha:sha,targetHeadVerified:false,executionAuthorized:false,paidInferenceAuthorized:false,mergeAuthorized:false,deploymentAuthorized:false,fullyVerified:false};\nfunction setup(){const rows=new Map();let opened=0,verified=0;return {rows,get opened(){return opened},get verified(){return verified},deps:{verifyTarget:async()=>{verified++;return evidence},openStore:async()=>{opened++;return {create:async m=>{if(!rows.has(m.id))rows.set(m.id,m);return rows.get(m.id)}}},now:()=> '2026-11-25T12:00:00.000Z'}}}\ntest('verified command writes one blocked mission through a lazily opened store',async()=>{const f=setup();let r=await runAdmission({env,event},f.deps);assert.equal(r.status,'ADMITTED_BLOCKED');assert.equal(f.opened,1);assert.equal(f.rows.size,1);assert.equal([...f.rows.values()][0].status,'blocked');assert.equal(r.executionAuthorized,false);});\ntest('repeated command preserves one immutable ledger mission',async()=>{const f=setup();await runAdmission({env,event},f.deps);await runAdmission({env,event},f.deps);assert.equal(f.rows.size,1);});\ntest('disabled configuration does not verify or open a database',async()=>{const f=setup();assert.deepEqual(await runAdmission({env:{...env,DIGITAL_ME_ADMISSION_ENABLED:'false'},event},f.deps),{status:'DISABLED'});assert.equal(f.opened,0);assert.equal(f.verified,0);});\ntest('ordinary and multiline comments are ignored before database use',async()=>{const f=setup();for(const body of ['okay','/glorifier fix\\n'])assert.deepEqual(await runAdmission({env,event:{...event,comment:{...event.comment,body}}},f.deps),{status:'IGNORED'});assert.equal(f.opened,0);});\ntest('forged actor and stale verification cannot open database',async()=>{const f=setup();await assert.rejects(runAdmission({env:{...env,GITHUB_ACTOR_ID:'9'},event},f.deps));await assert.rejects(runAdmission({env,event},{...f.deps,verifyTarget:async()=>{throw Error('stale')}}));assert.equal(f.opened,0);});\ntest('rejects missing or insecure dedicated connection before store use',async()=>{const f=setup();for(const url of ['', 'postgresql://example.invalid/db?sslmode=disable','postgresql://example.invalid/db','postgresql://example.invalid/db?sslmode=verify-full&sslmode=disable'])await assert.rejects(runAdmission({env:{...env,DIGITAL_ME_ADMISSION_DATABASE_URL:url},event},f.deps));assert.equal(f.opened,0);});\ntest('ledger failure is not reported as admitted',async()=>{const f=setup();await assert.rejects(runAdmission({env,event},{...f.deps,openStore:async()=>({create:async()=>{throw Error('offline')}})}));});\ntest('workflow executes admission only behind opt-in and dedicated environment',()=>{const y=readFileSync(new URL('../../.github/workflows/digital-me-coding-intake.yml',import.meta.url),'utf8');assert.match(y,/vars\\.DIGITAL_ME_ADMISSION_ENABLED == 'true'/);assert.match(y,/environment: digital-me-admission/);assert.match(y,/secrets\\.DIGITAL_ME_ADMISSION_DATABASE_URL/);assert.match(y,/tsx digital-me\\/src\\/coding-admission-actions\\.mjs/);assert.doesNotMatch(y,/DIGITAL_ME_APP_PRIVATE_KEY|secrets\\.DATABASE_URL/);});\n\ntest('admission failure diagnostics distinguish configuration, target, store and safe ledger error categories',async()=>{\n  const f=setup();\n  const cases=[\n    [{...env,DIGITAL_ME_ADMISSION_DATABASE_URL:'postgresql://hidden:secret@example.invalid/db?sslmode=require'},f.deps,'ADMISSION_DSN_INVALID'],\n    [env,{...f.deps,verifyTarget:async()=>{throw Error('secret target data')}},'ADMISSION_TARGET_FAILED'],\n    [env,{...f.deps,openStore:async()=>{throw Error('secret module data')}},'ADMISSION_STORE_OPEN_FAILED'],\n  ];\n  for(const [code,expected] of [['28P01','ADMISSION_DB_AUTH_FAILED'],['42501','ADMISSION_DB_PERMISSION_DENIED'],['23514','ADMISSION_DB_CONSTRAINT_FAILED'],['CERT_HAS_EXPIRED','ADMISSION_DB_TLS_FAILED'],['ECONNREFUSED','ADMISSION_DB_NETWORK_FAILED'],... ['08000','08001','08003','08004','08006','08007','08P01','57P01','57P02','57P03','57P04','57P05'].map(code=>[code,'ADMISSION_DB_NETWORK_FAILED']),['secret arbitrary code','ADMISSION_DB_WRITE_FAILED']]){\n    cases.push([env,{...f.deps,openStore:async()=>({create:async()=>{throw Object.assign(Error('secret database URL'),{code})}})},expected]);\n  }\n  for(const [e,deps,expected] of cases){\n    await assert.rejects(runAdmission({env:e,event},deps),error=>{\n      assert.equal(error.message,expected);\n      assert.equal(error.cause,undefined);\n      return true;\n    });\n  }\n});\n"].map(s=>Buffer.from(s,'utf8')));

const repo='GLORIFIER7/GLORIFIER',root='/repos/'+repo,bot='glorifier-digital-me[bot]';
const recipeId='admission-sqlstate-classification',recipe=getDispatcherRepairRecipe(recipeId);
const base='a'.repeat(40),head='b'.repeat(40),merge='c'.repeat(40),current='d'.repeat(40),tree='e'.repeat(40),missionId='mission-coding-'+'f'.repeat(64);
const sha256=s=>createHash('sha256').update(s).digest('hex');
const {changes,digest}=recipe.deriveRepair(sourceBytes);
const fence={recipeId,base,missionId,digest};
const candidate={...fence,status:'candidate-created',changes,baselinePassed:true,redReproduced:true,greenPassed:true};
const branch='digital-me/repair-'+sha256(base+missionId+digest),ref='refs/heads/'+branch,pr=71;
const file=(path,sha,bytes)=>({type:'file',path,sha,encoding:'base64',content:bytes.toString('base64')});
const source=(path)=>{const i=recipe.recipePaths.indexOf(path);assert.ok(i>=0);return file(path,changes[i].before,sourceBytes[i]);};
const output=(path)=>{const c=changes.find(f=>f.path===path);assert.ok(c);return file(path,c.after,Buffer.from(c.contents,'base64'));};
const files=changes.map(f=>({filename:f.path,sha:f.after,status:'modified'}));
const verification={verified:true,reason:'valid',verified_at:'2026-11-28T16:13:41Z',signature:'-----BEGIN PGP SIGNATURE-----',payload:'author '+bot+' <359913464+'+bot+'@users.noreply.github.com> 123 +0000\ncommitter GitHub <noreply@github.com> 123 +0000\n\nmessage'};
const commit={sha:head,author:{login:bot,id:359913464},committer:{login:'web-flow',id:19864447},parents:[{sha:base}],files,commit:{tree:{sha:tree},committer:{date:'2026-11-28T16:13:40Z'},verification}};
const draft={number:pr,state:'open',draft:true,merged:false,user:{login:bot,id:359913464},base:{ref:'main',sha:base,repo:{full_name:repo,id:1377237797}},head:{ref:branch,sha:head,repo:{full_name:repo,id:1377237797}}};
const contentMatch=(path,revision)=>path.startsWith(root+'/contents/')&&path.endsWith('?ref='+revision);
const contentPath=path=>path.slice((root+'/contents/').length,path.indexOf('?ref='));
function publisherFixture({tamper=false}={}){
 const mutations=[],calls=[];
 const api=async(path,method='GET',body)=>{
  calls.push(path);
  if(method==='GET'){
   if(contentMatch(path,base)){const f=source(contentPath(path));return tamper?{...f,content:Buffer.from('wrong bytes').toString('base64')}:f;}
   if(contentMatch(path,head))return output(contentPath(path));
   if(path.startsWith(root+'/pulls?')||path.startsWith(root+'/git/matching-refs/heads/'))return [];
   if(path===root+'/commits/'+head)return commit;
   if(path===root+'/pulls/'+pr)return draft;
  }
  mutations.push([path,method]);
  if(method==='POST'&&path===root+'/git/refs'){assert.deepEqual(body,{ref,sha:base});return {ref,object:{sha:base}};}
  if(method==='POST'&&path==='/graphql'){const input=body.variables.input;assert.equal(input.expectedHeadOid,base);assert.equal(input.message.headline,recipe.title);assert.deepEqual(input.fileChanges.additions,changes.map(({path,contents})=>({path,contents})));return {data:{createCommitOnBranch:{commit:{oid:head}}}};}
  if(method==='POST'&&path===root+'/pulls'){assert.equal(body.title,recipe.title);assert.equal(body.draft,true);assert.equal(body.head,branch);assert.equal(body.base,'main');return draft;}
  throw Error('unexpected route');
 };
 let fences=0;
 const publish=createReceiptPublisher({api,assertFence:async f=>{assert.deepEqual(f,fence);fences++;return true;}});
 return {publish,mutations,calls,get fences(){return fences;}};
}
test('second reviewed recipe is re-derived from exact historical bytes before simulated App publication',async()=>{
 const f=publisherFixture();
 assert.deepEqual(await f.publish(candidate,fence),{pr,head});
 assert.equal(f.mutations.length,3);assert.equal(f.fences,3);
});
test('unregistered recipe, changed candidate digest and tampered immutable source cannot publish',async()=>{
 for(const [c,scope,tamper] of [[{...candidate,recipeId:'other'},{...fence,recipeId:'other'},false],[{...candidate,digest:'0'.repeat(64)},fence,false],[candidate,fence,true]]){
  const f=publisherFixture({tamper});await assert.rejects(()=>f.publish(c,scope),/SIGNED_RECEIPT_PUBLICATION_DENIED/);assert.equal(f.mutations.length,0);
 }
});
const checks=['Required CI','CodeQL (python, none)','CodeQL (javascript-typescript, none)','npm-security','Dependency Review','validate-and-build'];
const rules={id:28293483,enforcement:'active',bypass_actors:[],target:'branch',conditions:{ref_name:{include:['refs/heads/main'],exclude:[]}},rules:[{type:'required_signatures'},{type:'non_fast_forward'},{type:'deletion'},{type:'pull_request',parameters:{required_approving_review_count:1,dismiss_stale_reviews_on_push:true,require_last_push_approval:true,require_code_owner_review:true,required_review_thread_resolution:true}},{type:'required_status_checks',parameters:{strict_required_status_checks_policy:true,required_status_checks:checks.map(context=>({context,integration_id:15368}))}},{type:'code_scanning',parameters:{code_scanning_tools:[{tool:'CodeQL',security_alerts_threshold:'high_or_higher',alerts_threshold:'errors'}]}},{type:'code_quality',parameters:{severity:'all'}}]};
const mergedAt='2026-11-28T16:14:01Z',reviewAt='2026-11-28T16:13:47Z';
function mergeFixture({tamper=false,wrongReview=false,routes=()=>undefined}={}){
 const pull={...draft,state:'closed',draft:false,merged:true,merge_commit_sha:merge,merged_at:mergedAt};
 const merged={sha:merge,parents:[{sha:base}],files,commit:{tree:{sha:tree},verification:{verified:true,reason:'valid'}}};
 const folders=['1','2','3','4'].map(n=>n.repeat(40));
 const dir=(path,sha)=>({path,sha,mode:'040000',type:'tree'});
 const blob=f=>({path:f.path.split('/').at(-1),sha:f.after,mode:'100644',type:'blob'});
 const trees=[
  [dir('digital-me',folders[1])],
  [dir('src',folders[2]),dir('test',folders[3])],
  changes.filter(f=>f.path.startsWith('digital-me/src/')).map(blob),
  changes.filter(f=>f.path.startsWith('digital-me/test/')).map(blob),
 ];
 const api=async p=>{
  const special=routes(p);if(special)return special;
  if(contentMatch(p,base)){const f=source(contentPath(p));return tamper?{...f,content:Buffer.from('wrong bytes').toString('base64')}:f;}
  if(p===root+'/rulesets/28293483')return rules;
  if(p===root+'/commits/main')return {sha:current,commit:{verification:{verified:true,reason:'valid'}}};
  if(p===root+'/commits/'+current)return {sha:current,commit:{tree:{sha:folders[0]},verification:{verified:true,reason:'valid'}}};
  if(p.startsWith(root+'/git/trees/')){
   const sha=p.split('/').at(-1),index=folders.indexOf(sha);
   assert.ok(index>=0);
   return {sha,tree:trees[index],truncated:false};
  }
  if(p===root+'/pulls/'+pr)return pull;
  if(p===root+'/commits/'+head)return commit;
  if(p===root+'/commits/'+merge)return merged;
  if(p===root+'/compare/'+merge+'...'+current+'?per_page=1')return {status:'ahead',behind_by:0,base_commit:{sha:merge},merge_base_commit:{sha:merge}};
  if(p===root+'/pulls/'+pr+'/reviews?per_page=100')return [{id:1,state:'APPROVED',user:{id:32674233,login:'GLORIFIER7'},commit_id:wrongReview?base:head,submitted_at:reviewAt}];
  if(p===root+'/commits/'+head+'/check-runs?per_page=100')return {total_count:6,check_runs:checks.map((name,i)=>({name,id:i+1,app:{id:15368},head_sha:head,status:'completed',conclusion:'success',completed_at:reviewAt}))};
  throw Error('unexpected route');
 };
 const evidence=createGithubEvidence({api,resolveManifest:async()=>assert.fail('historical proof must not trust candidate manifest')});
 return request=>evidence.readMergedReceipt({...fence,head,pr,sourceSha:current,...request});
}
test('second reviewed recipe can reconcile only the protected exact historical merge',async()=>{
 const result=await mergeFixture()();
 assert.equal(result.status,'MERGED');assert.equal(result.recipeId,recipeId);assert.equal(result.digest,digest);assert.equal(result.mergeSha,merge);
});
test('generic merge proof denies wrong recipe, wrong digest, changed source and wrong review',async()=>{
 await assert.rejects(()=>mergeFixture()({recipeId:'unknown'}),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 await assert.rejects(()=>mergeFixture()({digest:'0'.repeat(64)}),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 await assert.rejects(()=>mergeFixture({tamper:true})(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 await assert.rejects(()=>mergeFixture({wrongReview:true})(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
});

// Main moved while the draft waited, so its branch was updated and that head was merged.
function updatedMergeFixture(change={}){
 const moved='9'.repeat(40),mergedHead='8'.repeat(40),mergedTree='7'.repeat(40),foreignParent='6'.repeat(40),priorMain='5'.repeat(40),priorUpdate='4'.repeat(40),ok={verified:true,reason:'valid',verified_at:'2026-11-28T16:13:44Z'};
 const state={update:{sha:mergedHead,parents:[{sha:head},{sha:moved}],commit:{tree:{sha:mergedTree},committer:{date:'2026-11-28T16:13:43Z'},verification:ok}},
  merged:{sha:merge,parents:[{sha:moved}],files,commit:{tree:{sha:mergedTree},verification:ok}},mainParent:{sha:moved,commit:{verification:ok}},foreignParent:{sha:foreignParent,commit:{verification:ok}},
  earlier:{sha:priorUpdate,parents:[{sha:head},{sha:priorMain}],commit:{verification:ok}},earlierMain:{sha:priorMain,commit:{verification:ok}},reviewed:mergedHead,checked:mergedHead,reviewAt,checkAt:reviewAt,moved:{status:'ahead',behind_by:0,base_commit:{sha:base},merge_base_commit:{sha:base}},...change};
 const pull={...draft,state:'closed',draft:false,merged:true,merge_commit_sha:merge,merged_at:mergedAt,base:{...draft.base,sha:moved},head:{...draft.head,sha:mergedHead}};
 const read=mergeFixture({routes:p=>{
  if(p===root+'/pulls/'+pr)return pull;
  if(p===root+'/commits/'+mergedHead)return state.update;
  if(p===root+'/commits/'+moved)return state.mainParent;
  if(p===root+'/commits/'+foreignParent)return state.foreignParent;
  if(p===root+'/commits/'+priorUpdate)return state.earlier;
  if(p===root+'/commits/'+priorMain)return state.earlierMain;
  if(p===root+'/compare/'+priorMain+'...'+moved+'?per_page=1')return {status:'ahead',behind_by:0,base_commit:{sha:priorMain},merge_base_commit:{sha:priorMain}};
  if(p===root+'/compare/'+base+'...'+priorMain+'?per_page=1')return {status:'ahead',behind_by:0,base_commit:{sha:base},merge_base_commit:{sha:base}};
  if(p===root+'/compare/'+foreignParent+'...'+priorMain+'?per_page=1')return {status:'diverged',behind_by:1,base_commit:{sha:foreignParent},merge_base_commit:{sha:base}};
  if(p===root+'/compare/'+moved+'...'+priorMain+'?per_page=1')return {status:'behind',behind_by:1,base_commit:{sha:moved},merge_base_commit:{sha:priorMain}};
  if(p===root+'/compare/'+foreignParent+'...'+moved+'?per_page=1')return {status:'diverged',behind_by:1,base_commit:{sha:foreignParent},merge_base_commit:{sha:base}};
  if(p===root+'/commits/'+merge)return state.merged;
  if(p===root+'/compare/'+base+'...'+moved+'?per_page=1')return state.moved;
  if(p===root+'/pulls/'+pr+'/reviews?per_page=100')return [{id:1,state:'APPROVED',user:{id:32674233,login:'GLORIFIER7'},commit_id:state.reviewed,submitted_at:state.reviewAt}];
  if(p===root+'/commits/'+mergedHead+'/check-runs?per_page=100')return {total_count:6,check_runs:checks.map((name,i)=>({name,id:i+1,app:{id:15368},head_sha:state.checked,status:'completed',conclusion:'success',completed_at:state.checkAt}))};
 }});
 return {read,mergedHead,state,foreignParent,priorMain,priorUpdate};
}
test('a draft merged after a signed update from main is certified on the head that was merged',async()=>{
 const f=updatedMergeFixture(),result=await f.read();
 assert.equal(result.status,'MERGED');assert.equal(result.head,head);assert.equal(result.mergedHead,f.mergedHead);
 const good=f.state,extra={...good.merged,files:[...files,{filename:'other.mjs',sha:tree,status:'modified'}]};
 for(const change of [{reviewed:head},{checked:head},{reviewAt:'2026-11-28T16:13:43Z'},{checkAt:'2026-11-28T16:13:44Z'},{merged:extra},{merged:{...good.merged,commit:{...good.merged.commit,tree:{sha:tree}}}},
  {update:{...good.update,parents:[{sha:head}]}},{update:{...good.update,commit:{...good.update.commit,verification:{verified:false,reason:'unsigned'}}}},
  {moved:{...good.moved,status:'diverged'}}])
  await assert.rejects(()=>updatedMergeFixture(change).read(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/,JSON.stringify(Object.keys(change)));
});

test('a signed branch merge of unrelated history is not verified as an update from main',async()=>{
 const {state,foreignParent}=updatedMergeFixture();
 state.update.parents[1].sha=foreignParent;
 // Both the update commit and the unrelated second parent have valid signatures;
 // this is nevertheless not a branch update from the protected main history.
 await assert.rejects(()=>updatedMergeFixture({update:state.update}).read(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
});

test('every signed main parent in a chain of branch updates must be proven in order',async()=>{
 const {state,foreignParent,priorUpdate}=updatedMergeFixture();
 state.update.parents[0].sha=priorUpdate;
 assert.equal((await updatedMergeFixture({update:state.update}).read()).status,'MERGED');
 await assert.rejects(()=>updatedMergeFixture({update:state.update,
  earlierMain:{...state.earlierMain,commit:{verification:{verified:false,reason:'unsigned'}}}}).read(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 await assert.rejects(()=>updatedMergeFixture({update:{...state.update,parents:[{sha:priorUpdate},{sha:state.earlierMain.sha}]},
  earlier:{...state.earlier,parents:[{sha:head},{sha:state.mainParent.sha}]}}).read(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 await assert.rejects(()=>updatedMergeFixture({update:state.update,
  earlier:{...state.earlier,parents:[{sha:head},{sha:foreignParent}]}}).read(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
});

// One GitHub that remembers. `lose` drops the answer after the effect, as a killed runner does.
function rememberingGithub({tip=null,pull=null,commits={[head]:commit},lose=null}={}){
 const state={tip,pull,commits,effects:[]};
 const effect=(kind,change)=>{state.effects.push(kind);const value=change();if(lose===kind){lose=null;throw Error('answer lost');}return value;};
 const association=()=>({number:pr,base:state.pull?.base??draft.base,head:state.pull?.head??draft.head});
 const run={id:12,check_suite_id:14,run_attempt:1,head_branch:branch,head_sha:association().head.sha,event:'pull_request',
  path:'.github/workflows/ci.yml',conclusion:null,pull_requests:[association()]};
 const suite={id:14,app:{id:15368},head_sha:run.head_sha,head_branch:branch,pull_requests:[association()]};
 const jobs={total_count:1,jobs:[{id:13,name:'build',run_id:12,run_attempt:1,head_sha:run.head_sha,status:'in_progress',conclusion:null}]};
 const api=async(path,method='GET',body)=>{
  if(method==='POST'&&path===root+'/git/refs')return effect('branch',()=>{assert.equal(state.tip,null);state.tip=body.sha;return {ref,object:{sha:body.sha}};});
  if(method==='POST'&&path==='/graphql')return effect('commit',()=>{assert.equal(state.tip,base);state.tip=head;return {data:{createCommitOnBranch:{commit:{oid:head}}}};});
  if(method==='POST'&&path===root+'/pulls')return effect('pull',()=>{assert.equal(state.pull,null);state.pull=draft;return draft;});
  assert.equal(method,'GET');
  if(contentMatch(path,base))return source(contentPath(path));
  if(path.startsWith(root+'/contents/'))return output(contentPath(path));
  if(path.startsWith(root+'/pulls?'))return state.pull?[state.pull]:[];
  if(path===root+'/git/matching-refs/heads/'+branch)return state.tip?[{ref,object:{type:'commit',sha:state.tip}},{ref:ref+'-other',object:{type:'commit',sha:merge}}]:[];
  if(path===root+'/pulls/'+pr)return state.pull;
  if(path===root+'/pulls/'+pr+'/commits?per_page=100')return Object.values(state.commits);
  if(path.startsWith(root+'/commits/'))return state.commits[path.split('/').at(-1)];
  if(path===root+'/compare/'+base+'...'+current+'?per_page=1')return {status:'ahead',behind_by:0,base_commit:{sha:base},merge_base_commit:{sha:base}};
  if(path===root+'/compare/'+tree+'...'+current+'?per_page=1')return {status:'diverged',behind_by:1,base_commit:{sha:tree},merge_base_commit:{sha:base}};
  if(path.startsWith(root+'/actions/runs?'))return {total_count:1,workflow_runs:[run]};
  if(path===root+'/check-suites/14')return suite;
  if(path===root+'/actions/runs/12/attempts/1/jobs?per_page=100'){
   if(state.afterBuild)state.pull={...state.pull,...state.afterBuild};
   return jobs;
  }
  throw Error('unexpected route '+path);
 };
 const evidence=createGithubEvidence({api,resolveManifest:async()=>assert.fail('recovery must not trust a candidate')});
 return {state,run,suite,jobs,publish:createReceiptPublisher({api,assertFence:async()=>true}),look:()=>evidence.readInterruptedPublication({missionId,base,digest,recipeId})};
}
test('a publication cut off after any of its writes is continued, and no write is sent twice',async()=>{
 for(const [kind,left] of [['branch','BRANCH_ONLY'],['commit','COMMIT_ONLY'],['pull','DRAFT']]){
  const github=rememberingGithub({lose:kind});
  assert.equal((await github.look()).status,'ABSENT');
  await assert.rejects(()=>github.publish(candidate,fence),/SIGNED_RECEIPT_PUBLICATION_DENIED/);
  assert.equal((await github.look()).status,left);
  assert.deepEqual(await github.publish(candidate,fence),{pr,head});
  assert.deepEqual(await github.publish(candidate,fence),{pr,head});
  assert.deepEqual(github.state.effects,['branch','commit','pull']);
 }
});
test('a branch or draft that is not exactly this mission\'s own work is never written to or adopted',async()=>{
 const foreign={...commit,sha:merge,author:{login:'someone',id:7}},extra={...commit,files:[...files,{filename:'other.mjs',sha:tree,status:'modified'}]};
 const unsigned={...commit,commit:{...commit.commit,verification:{...verification,verified:false}}};
 for(const [state,named] of [
  [{tip:merge,commits:{[merge]:foreign}},'foreign commit'],[{tip:head,commits:{[head]:extra}},'extra file'],[{tip:head,commits:{[head]:unsigned}},'unsigned'],
  [{tip:head,pull:{...draft,user:{login:'someone',id:7}}},'foreign draft'],
 ]){
  const github=rememberingGithub(state);
  await assert.rejects(()=>github.publish(candidate,fence),/SIGNED_RECEIPT_PUBLICATION_DENIED/,named);
  await assert.rejects(()=>github.look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/,named);
  assert.deepEqual(github.state.effects,[],named);
 }
 // A closed draft is a reviewer's decision: it is reported, never published again.
 const closed=rememberingGithub({tip:head,pull:{...draft,state:'closed',draft:false}});
 await assert.rejects(()=>closed.publish(candidate,fence),/SIGNED_RECEIPT_PUBLICATION_DENIED/);
 assert.deepEqual(closed.state.effects,[]);assert.equal((await closed.look()).status,'CLOSED_UNMERGED');
});
test('a draft counts as published only once its CI started, and may carry signed updates from main',async()=>{
 const idle=rememberingGithub({tip:head,pull:draft});idle.suite.app.id=1;
 await assert.rejects(()=>idle.look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 const update=(over={})=>({sha:merge,parents:[{sha:head},{sha:current}],author:{login:'GLORIFIER7',id:32674233},commit:{verification:{verified:true,reason:'valid'}},...over});
 const updated=over=>rememberingGithub({tip:merge,pull:{...draft,base:{...draft.base,sha:current},head:{...draft.head,sha:merge}},commits:{[head]:commit,[merge]:update(over),[current]:{sha:current,commit:{verification:{verified:true,reason:'valid'}}},[tree]:{sha:tree,commit:{verification:{verified:true,reason:'valid'}}}}});
 assert.deepEqual(await updated().look(),{status:'DRAFT',pr,head,signatureVerified:true,ciJobsCreated:true});
 for(const over of [{parents:[{sha:head}]},{commit:{verification:{verified:false,reason:'unsigned'}}},{parents:[{sha:current},{sha:head}]}])
  await assert.rejects(()=>updated(over).look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 await assert.rejects(()=>updated({parents:[{sha:head},{sha:tree}]}).look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
});

test('interrupted publication requires the build for the actual pull and its current head',async()=>{
 for(const change of [
  f=>{f.run.pull_requests[0].number=pr+1;},
  f=>{f.suite.pull_requests[0].head={...draft.head,sha:current};},
  f=>{f.run.pull_requests=[];f.suite.pull_requests=[];},
  f=>{f.run.head_sha=current;f.suite.head_sha=current;f.jobs.jobs[0].head_sha=current;},
  f=>{f.jobs.jobs[0].status='queued';},
  f=>{f.jobs.jobs[0].run_attempt=2;},
  f=>{f.jobs.jobs=[];f.jobs.total_count=0;},
 ]){
  const f=rememberingGithub({tip:head,pull:draft});
  change(f);
  await assert.rejects(()=>f.look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
  assert.deepEqual(f.state.effects,[]);
 }
 const linked=rememberingGithub({tip:head,pull:draft});
 linked.run.pull_requests=[];
 assert.equal((await linked.look()).status,'DRAFT');
});

test('a recovered build on a synthetic merge needs both exact parents',async()=>{
 const fixture=parents=>{
  const f=rememberingGithub({tip:head,pull:{...draft,merge_commit_sha:merge},commits:{[head]:commit,[merge]:{sha:merge,parents}}});
  f.run.head_sha=merge;
  f.suite.head_sha=merge;
  f.jobs.jobs[0].head_sha=merge;
  return f;
 };
 assert.equal((await fixture([{sha:base},{sha:head}]).look()).status,'DRAFT');
 await assert.rejects(()=>fixture([{sha:base},{sha:current}]).look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
});

test('a synthetic build is refused if its test merge changes while CI is read',async()=>{
 for(const afterBuild of [{merge_commit_sha:current},{state:'closed'}]){
  const f=rememberingGithub({tip:head,pull:{...draft,merge_commit_sha:merge},
    commits:{[head]:commit,[merge]:{sha:merge,parents:[{sha:base},{sha:head}]}}});
  f.run.head_sha=merge;
  f.suite.head_sha=merge;
  f.jobs.jobs[0].head_sha=merge;
  f.state.afterBuild=afterBuild;
  await assert.rejects(()=>f.look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
  assert.deepEqual(f.state.effects,[]);
 }
});

test('only a live draft is called a draft, including at the final read',async()=>{
 const look=over=>rememberingGithub({tip:head,pull:{...draft,...over}});
 const merged={state:'closed',draft:false,merged:true,merged_at:mergedAt,merge_commit_sha:merge};
 assert.equal((await look({draft:false}).look()).status,'REVIEW_READY');
 assert.deepEqual(await look(merged).look(),{status:'MERGE_OBSERVED',head,pr,signatureVerified:true,ciJobsCreated:true,mergeSha:merge,mergedAt});
 const closed=look({state:'closed'});closed.jobs.jobs=[];
 assert.equal((await closed.look()).status,'CLOSED_UNMERGED');
 for(const invalid of [{draft:undefined},{merged:undefined},{merged:true},{...merged,draft:true},{...merged,merged_at:null}]){
  await assert.rejects(()=>look(invalid).look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 }
 for(const after of [{draft:false},{state:'closed'},merged,{user:{id:3,login:'unrelated'}}]){
  const f=look({});f.state.afterBuild=after;
  await assert.rejects(()=>f.look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 }
});

test('the same synthetic build remains evidence after a squash merge only for the exact PR and parents',async()=>{
 const synthetic='2'.repeat(40);
 const fixture=()=>{
  const f=rememberingGithub({tip:head,pull:{...draft,merge_commit_sha:synthetic},
   commits:{[head]:commit,[synthetic]:{sha:synthetic,parents:[{sha:base},{sha:head}]}}});
  f.run.head_sha=synthetic;
  f.suite.head_sha=synthetic;
  f.jobs.jobs[0].head_sha=synthetic;
  return f;
 };
 const finish=f=>{f.state.pull={...draft,state:'closed',draft:false,merged:true,merge_commit_sha:merge,merged_at:mergedAt};};
 const valid=fixture();
 assert.equal((await valid.look()).status,'DRAFT');
 finish(valid);
 assert.deepEqual(await valid.look(),{status:'MERGE_OBSERVED',pr,head,signatureVerified:true,ciJobsCreated:true,mergeSha:merge,mergedAt});
 for(const change of [
  f=>{f.state.commits[synthetic].parents.reverse();},
  f=>{f.state.commits[synthetic].parents[0].sha=current;},
  f=>{f.state.commits[synthetic].parents[1].sha=current;},
  f=>{f.state.commits[synthetic].parents.push({sha:current});},
  f=>{f.state.commits[synthetic].sha=current;},
  f=>{f.run.pull_requests[0].number=pr+1;},
  f=>{f.suite.pull_requests[0].base={...draft.base,sha:current};},
  f=>{f.jobs.jobs[0].head_sha=head;},
  f=>{f.state.afterBuild={merge_commit_sha:current};},
 ]){
  const f=fixture();finish(f);change(f);
  await assert.rejects(()=>f.look(),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 }
});

test('closing an unchanged draft after main moves needs no merge ancestry',async()=>{
 const closed={...draft,state:'closed',merged:false,merged_at:null,base:{...draft.base,sha:current}};
 const read=(first,second=first)=>{
  let reads=0;
  return mergeFixture({routes:path=>path===root+'/pulls/'+pr?(reads++===0?first:second):undefined})();
 };
 assert.deepEqual(await read(closed),{status:'CLOSED_UNMERGED'});
 for(const change of [{merged:undefined},{merged_at:mergedAt},{user:{login:'other',id:7}},{head:{...draft.head,ref:'foreign'}}])
  await assert.rejects(()=>read({...closed,...change}),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 await assert.rejects(()=>read(closed,{...closed,state:'open'}),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
 await assert.rejects(()=>read({...closed,merged:true,draft:false,merged_at:mergedAt,merge_commit_sha:merge}),/DISPATCHER_GITHUB_EVIDENCE_DENIED/);
});
