import {createHash} from 'node:crypto';
import {recipeId as schedulerEvidenceId,recipePaths as schedulerEvidencePaths} from './dispatcher-scheduler-evidence-recipe.mjs';
import {codexScopeMatchesCandidate} from './dispatcher-codex-standing-scope.mjs';
import {execFileSync} from 'node:child_process';
import {getDispatcherRepairRecipe} from './dispatcher-repair-recipes.mjs';
const REPO='GLORIFIER7/GLORIFIER', ROOT='/repos/'+REPO, BOT='glorifier-digital-me[bot]';
const BOT_ID=359913464, REPOSITORY_ID=1377237797, WEB_FLOW_ID=19864447;
const BOT_EMAIL=BOT_ID+'+'+BOT+'@users.noreply.github.com';
const CHECKS=['Required CI','CodeQL (python, none)','CodeQL (javascript-typescript, none)','npm-security','Dependency Review','validate-and-build'];
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const digest=x=>createHash('sha256').update(x).digest('hex');
const denied=code=>Object.assign(Error('DISPATCHER_GITHUB_EVIDENCE_DENIED'),code?{code}:{});
const requireThat=(x,code)=>{if(!x)throw denied(code);};
// Git blob IDs are repository identifiers; recipe content and manifests retain SHA-256.
// Match Git's object format without storing objects or passing untrusted arguments.
const GIT_EXECUTABLE=process.platform==='win32'?'C:\\Program Files\\Git\\cmd\\git.exe':'/usr/bin/git';
function gitBlobId(bytes){
 try {
  return execFileSync(GIT_EXECUTABLE,['hash-object','--stdin'],{
   input:bytes,env:{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'},timeout:10000,
  }).toString('utf8').trim();
 } catch {throw denied();}
}
function signed(commit, head) {
 const verification=commit?.commit?.verification;
 return Boolean(commit&&verification&&commit.sha===head&&verification.verified===true&&verification.reason==='valid');
}
function appSigned(commit,head){
 const verification=commit?.commit?.verification;
 if(!signed(commit,head)||commit.author?.login!==BOT||commit.author.id!==BOT_ID||
    commit.committer?.login!=='web-flow'||commit.committer.id!==WEB_FLOW_ID||
    typeof verification.signature!=='string'||!verification.signature.startsWith('-----BEGIN PGP SIGNATURE-----')||
    typeof verification.payload!=='string')return false;
 const [headers]=verification.payload.split('\n\n',1);
 const lines=headers.split('\n');
 const authors=lines.filter(line=>line.startsWith('author '));
 const committers=lines.filter(line=>line.startsWith('committer '));
 return authors.length===1&&authors[0].startsWith('author '+BOT+' <'+BOT_EMAIL+'> ')&&
   committers.length===1&&committers[0].startsWith('committer GitHub <noreply@github.com> ');
}
const legacyPathOk=p=>typeof p==='string'&&p.length<=180&&/^(src|tests|digital-me\/(src|test))\//.test(p)&&p.split('/').every(x=>/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(x))&&/\.(mjs|js|ts|tsx|jsx|py)$/.test(p);
const positive=n=>Number.isSafeInteger(n)&&n>0;
// GET only. Use a distinct scoped read credential in a trusted verification job.
export function githubReadApi(token,fetcher=fetch){
 requireThat(typeof token==='string'&&/^[A-Za-z0-9._-]{1,4096}$/.test(token)&&typeof fetcher==='function');
 return async path=>{
  try {
   requireThat(typeof path==='string'&&(path===ROOT||path.startsWith(ROOT+'/'))&&!/[\r\n#\\]/.test(path));
   const url=new URL('https://api.github.com'+path);
   requireThat(url.origin==='https://api.github.com'&&(url.pathname===ROOT||url.pathname.startsWith(ROOT+'/'))&&!/%(?:2f|5c|25)/i.test(url.pathname));
   const response=await fetcher(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
   requireThat(response.ok);
   return await response.json();
  } catch {throw denied();}
 };

}
// The manifest must come from the independently verified immutable candidate,
// never from the publication response, PR body, or arbitrary agent text.
const pathOk=(path,recipeId)=>recipeId===schedulerEvidenceId?schedulerEvidencePaths.includes(path):legacyPathOk(path);

export function createGithubEvidence({api,resolveManifest}={}){
 requireThat(typeof api==='function'&&typeof resolveManifest==='function');
 async function readMain(){
  const r=await api(ROOT+'/rulesets/28293483');
  if (!r || !Array.isArray(r.rules)) throw denied('RULESET_MISSING');
  requireThat(r.id===28293483&&r.enforcement==='active'&&r.target==='branch'&&Array.isArray(r.bypass_actors)&&r.bypass_actors.length===0,'RULESET_IDENTITY_OR_ENFORCEMENT');
  const scope=r.conditions?.ref_name;
  if (!scope || !Array.isArray(scope.include) || !Array.isArray(scope.exclude)) throw denied('RULESET_SCOPE');
  requireThat((scope.include.includes('refs/heads/main')||scope.include.includes('~DEFAULT_BRANCH'))&&scope.exclude.length===0,'RULESET_SCOPE');
  if(!scope.include.includes('refs/heads/main')){const repo=await api(ROOT);requireThat(repo?.full_name===REPO&&repo.default_branch==='main','DEFAULT_BRANCH_MISMATCH');}
  const one=t=>{const a=r.rules.filter(x=>x.type===t);requireThat(a.length===1,'RULE_TYPE_'+t.toUpperCase());return a[0].parameters;};
  for(const type of ['required_signatures','non_fast_forward','deletion'])one(type);
  const p=one('pull_request');
  if (!p) throw denied('REQUIRED_APPROVAL');
  requireThat(p.required_approving_review_count>=1&&Number.isSafeInteger(p.required_approving_review_count),'REQUIRED_APPROVAL');
  requireThat(p.dismiss_stale_reviews_on_push===true,'STALE_APPROVAL_DISMISSAL');
  requireThat(p.require_last_push_approval===true,'REQUIRED_APPROVAL');
  requireThat(p.require_code_owner_review===true,'CODEOWNER_REVIEW');
  requireThat(p.required_review_thread_resolution===true,'REVIEW_THREAD_RESOLUTION');
  const s=one('required_status_checks');
  if (!s) throw denied('STRICT_STATUS_CHECKS');
  requireThat(s.strict_required_status_checks_policy===true,'STRICT_STATUS_CHECKS');
  requireThat(Array.isArray(s.required_status_checks)&&CHECKS.every(context=>s.required_status_checks.some(x=>x.context===context&&x.integration_id===15368)),'REQUIRED_CHECK_BINDING');
  const scanning=one('code_scanning');requireThat(scanning?.code_scanning_tools?.some(x=>x.tool==='CodeQL'&&x.security_alerts_threshold==='high_or_higher'&&x.alerts_threshold==='errors'),'CODE_SCANNING_POLICY');
  requireThat(one('code_quality')?.severity==='all','CODE_QUALITY_POLICY');
  const c=await api(ROOT+'/commits/main');
  if (!c || !sha(c.sha) || !signed(c,c.sha)) throw denied('MAIN_SIGNATURE_INVALID');
  return {sha:c.sha,verified:true,reason:'valid'};
 }
 async function readPublication(fence,written){
  const {base,missionId,digest:hash}=fence??{};const {pr,head}=written??{};
  requireThat(sha(base)&&sha(head)&&base!==head&&positive(pr)&&/^mission-coding-[a-f0-9]{64}$/.test(missionId??'')&&/^[a-f0-9]{64}$/.test(hash??''));
  requireThat((await readMain()).sha===base);
  const changes=(await resolveManifest(fence))?.changes;
  if (!Array.isArray(changes) || changes.length===0 || changes.length>20) throw denied();
  if(fence.recipeId===schedulerEvidenceId){
   // Founder lane: only a mission-specific Founder grant, never a standing one,
   // may publish this recipe without the exact Codex scope, and only its two files.
   const founderGrant=!Object.hasOwn(fence,'codexScope')&&fence.grantId==='digital-me-grant-'+missionId.slice(15);
   requireThat(founderGrant?changes.length===schedulerEvidencePaths.length&&changes.every((file,i)=>file?.path===schedulerEvidencePaths[i])
     :codexScopeMatchesCandidate(fence.codexScope,{missionId,base,recipeId:fence.recipeId,digest:hash,changes}));
  }
  for (const file of changes) {
   if (!file || !pathOk(file.path,fence.recipeId) || !sha(file.before) || !sha(file.after) || file.before===file.after ||
       typeof file.contents!=='string' || file.contents.length>700000) throw denied();
   requireThat(Buffer.from(file.contents,'base64').toString('base64')===file.contents);
  }
  requireThat(new Set(changes.map(file=>file.path)).size===changes.length&&digest(JSON.stringify(changes))===hash);

  const commit=await api(ROOT+'/commits/'+head);
  if (!commit || !Array.isArray(commit.parents) || !Array.isArray(commit.files)) throw denied();
  requireThat(appSigned(commit,head)&&commit.parents.length===1&&commit.parents[0]?.sha===base&&
    commit.files.length===changes.length&&changes.every(file=>commit.files.some(change=>
      change&&change.filename===file.path&&change.sha===file.after&&change.status==='modified')));

  // GitHub supplies Git object IDs. Match the actual bytes to the SHA-256-bound manifest.
  for (const file of changes) {
   const observed=await api(ROOT+'/contents/'+file.path+'?ref='+head);
   if (!observed || observed.type!=='file' || observed.path!==file.path || observed.encoding!=='base64' ||
       observed.sha!==file.after || typeof observed.content!=='string' || observed.content.length>720000) throw denied();
   requireThat(Buffer.from(observed.content,'base64').equals(Buffer.from(file.contents,'base64')));
  }
  const branch='digital-me/repair-'+digest(base+missionId+hash);
  const match=p=>p?.number===pr&&p.state==='open'&&p.draft===true&&p.user?.login===BOT&&p.base?.ref==='main'&&p.base?.sha===base&&p.base?.repo?.full_name===REPO&&p.head?.sha===head&&p.head?.ref===branch&&p.head?.repo?.full_name===REPO;
  const pull=await api(ROOT+'/pulls/'+pr);
  requireThat(match(pull)&&pull.user.id===BOT_ID&&sha(pull.merge_commit_sha));
  const tested=pull.merge_commit_sha;
  const merge=await api(ROOT+'/commits/'+tested);
  requireThat(merge?.sha===tested&&merge.parents?.length===2&&merge.parents[0]?.sha===base&&merge.parents[1]?.sha===head);
  const run=await requireStartedBuild({pr,base,head,branch,tested});
  const finalPull=await api(ROOT+'/pulls/'+pr);
  requireThat(match(finalPull)&&finalPull.user.id===BOT_ID&&finalPull.merge_commit_sha===tested&&(await readMain()).sha===base);
  return {missionId,base,digest:hash,head,pr,author:BOT,verified:true,reason:'valid',draft:true,ciJobsCreated:true,ciRunId:run.id};
 }
 // New publications and recovered ones need the same pull association and job proof.
 async function requireStartedBuild({pr,base,head,branch,tested,merged=false}){
  const association=p=>p?.number===pr&&p.base?.sha===base&&p.base.ref==='main'&&p.base.repo?.id===REPOSITORY_ID&&
    p.head?.sha===head&&p.head.ref===branch&&p.head.repo?.id===REPOSITORY_ID;
  const runs=await api(ROOT+'/actions/runs?event=pull_request&branch='+encodeURIComponent(branch)+'&per_page=100');
  if (!runs || !Array.isArray(runs.workflow_runs)) throw denied();
  requireThat(runs.total_count===runs.workflow_runs.length&&runs.total_count<100);
  const candidates=runs.workflow_runs.filter(r=>positive(r?.id)&&positive(r.check_suite_id)&&positive(r.run_attempt)&&
    r.head_branch===branch&&sha(r.head_sha)&&(r.head_sha===head||r.head_sha===tested||merged)&&r.event==='pull_request'&&
    r.path==='.github/workflows/ci.yml'&&!['startup_failure','cancelled','skipped'].includes(r.conclusion))
    .sort((a,b)=>b.id-a.id);
  let run;
  for(const candidate of candidates){
   const suite=await api(ROOT+'/check-suites/'+candidate.check_suite_id);
   if(suite?.id!==candidate.check_suite_id||suite.app?.id!==15368||suite.head_sha!==candidate.head_sha||
      suite.head_branch!==branch)continue;
   const declared=candidate.pull_requests;
   if(!Array.isArray(declared)||!Array.isArray(suite.pull_requests))continue;
   if((declared.length&&!declared.some(association))||(suite.pull_requests.length&&!suite.pull_requests.some(association)))continue;
   if(!declared.some(association)&&!suite.pull_requests.some(association))continue;
   // After a merge, GitHub replaces the PR's test-merge SHA with its actual merge
   // SHA. Resolve the historical CI revision only after checking its PR association.
   if(merged&&candidate.head_sha!==head){
    const synthetic=await api(ROOT+'/commits/'+candidate.head_sha);
    if(synthetic?.sha!==candidate.head_sha||synthetic.parents?.length!==2||
       synthetic.parents[0]?.sha!==base||synthetic.parents[1]?.sha!==head)continue;
   }
   run=candidate;
   break;
  }
  requireThat(run);
  const jobs=await api(ROOT+'/actions/runs/'+run.id+'/attempts/'+run.run_attempt+'/jobs?per_page=100');
  if (!jobs || !Array.isArray(jobs.jobs)) throw denied();
  requireThat(jobs.total_count===jobs.jobs.length&&jobs.total_count<100);
  requireThat(jobs.jobs.filter(job=>job?.name==='build'&&positive(job.id)&&job.run_id===run.id&&
    job.run_attempt===run.run_attempt&&job.head_sha===run.head_sha&&
    ['in_progress','completed'].includes(job.status)&&!['skipped','cancelled','startup_failure'].includes(job.conclusion)).length===1);
  return run;
 }
 // The files a mission may publish, re-derived from the reviewed recipe and its exact base.
 async function expectedFiles({recipeId,base,hash}){
  const recipe=getDispatcherRepairRecipe(recipeId);
  requireThat(recipe);
  if(recipeId==='dispatcher-receipt-limit'){
   requireThat(hash==='6063d9806958746c1f97a97575f4423a35ad2265dfb6b74e52e3d202bce7e330');
   return [['digital-me/src/mission-dispatcher.mjs','95cc9c89bf26641ac278a64dd53e3717268a0175'],['digital-me/test/dispatcher-provenance.test.mjs','17e8f4fcdcbb6ff70e7e7bb4532853ebc83f6adb']];
  }
  const source=[];
  const beforeBlobs=[];
  for(const path of recipe.recipePaths){
   requireThat(pathOk(path,recipeId));
   const f=await api(ROOT+'/contents/'+path+'?ref='+base);
   if(!f)throw denied();
   requireThat(f.type==='file'&&f.path===path&&f.encoding==='base64'&&sha(f.sha)&&typeof f.content==='string'&&f.content.length<=700000);
   const canonical=f.content.replace(/\n/g,''),bytes=Buffer.from(canonical,'base64');
   requireThat(bytes.length<=500000&&bytes.toString('base64')===canonical&&gitBlobId(bytes)===f.sha);
   source.push(bytes);beforeBlobs.push(f.sha);
  }
  let manifest;
  try{manifest=recipe.deriveRepair(source);}catch{throw denied();}
  if(!manifest)throw denied();
  requireThat(manifest.digest===hash&&Array.isArray(manifest.changes)&&manifest.changes.length===recipe.recipePaths.length&&manifest.changes.every((f,i)=>f.path===recipe.recipePaths[i]&&f.before===beforeBlobs[i]&&sha(f.after)&&f.after!==f.before));
  return manifest.changes.map(f=>[f.path,f.after]);
 }
 const filesMatch=(c,expected)=>Array.isArray(c?.files)&&c.files.length===expected.length&&expected.every(([path,blob])=>c.files.some(f=>f?.filename===path&&f.sha===blob&&f.status==='modified'));
 // The App's one commit on the mission's branch: signed, on the exact base, exact files.
 async function readAppCommit(head,base,expected){
  const commit=await api(ROOT+'/commits/'+head);
  requireThat(appSigned(commit,head)&&commit.parents?.length===1&&commit.parents[0]?.sha===base&&filesMatch(commit,expected));
  return commit;
 }
 // Read GitHub's immutable commit ancestry, not an arbitrary second parent merely
 // labeled as a branch update. Same-revision comparisons need no network request.
 async function requireAncestor(ancestor,descendant){
  requireThat(sha(ancestor)&&sha(descendant));
  if(ancestor===descendant)return;
  const comparison=await api(ROOT+'/compare/'+ancestor+'...'+descendant+'?per_page=1');
  requireThat(comparison?.status==='ahead'&&comparison.behind_by===0&&comparison.base_commit?.sha===ancestor&&comparison.merge_base_commit?.sha===ancestor);
 }
 // Main often moves while a draft waits. "Update branch" then adds signed merges of main on
 // top of the App's commit. Follow first parents back to that commit, and independently
 // prove every second parent is signed and on the advancing protected main ancestry.
 async function followBranchUpdates(from,head,base,protectedBase){
  requireThat(sha(from)&&sha(head)&&sha(base)&&sha(protectedBase));
  let cursor=from,updates=0,latestMain=protectedBase;
  while(cursor!==head){
   requireThat(sha(cursor)&&updates++<20);
   const update=await api(ROOT+'/commits/'+cursor);
   requireThat(signed(update,cursor)&&update.parents?.length===2);
   const [branchParent,mainParent]=update.parents.map(parent=>parent?.sha);
   requireThat(sha(branchParent)&&sha(mainParent)&&branchParent!==mainParent&&mainParent!==base&&mainParent!==head);
   requireThat(signed(await api(ROOT+'/commits/'+mainParent),mainParent));
   await requireAncestor(mainParent,latestMain);
   latestMain=mainParent;
   cursor=branchParent;
  }
  if(updates)await requireAncestor(base,latestMain);
 }
 // Read-only look at what an interrupted publication left behind. The branch name is derived
 // from the mission, its base and its digest, so no other place can hold this mission's work.
 // Returns only states it verified in full; every other observation throws.
 async function readInterruptedPublication({missionId,base,digest:hash,recipeId}={}){
  requireThat(/^mission-coding-[a-f0-9]{64}$/.test(missionId??'')&&sha(base)&&/^[a-f0-9]{64}$/.test(hash??''));
  const expected=await expectedFiles({recipeId,base,hash});
  const branch='digital-me/repair-'+digest(base+missionId+hash),ref='refs/heads/'+branch;
  const pulls=await api(ROOT+'/pulls?state=all&head='+encodeURIComponent('GLORIFIER7:'+branch)+'&per_page=2');
  const refs=await api(ROOT+'/git/matching-refs/heads/'+branch);
  requireThat(Array.isArray(pulls)&&pulls.length<=1&&Array.isArray(refs));
  const found=refs.filter(value=>value?.ref===ref);
  requireThat(found.length<=1);
  if(!pulls.length){
   if(!found.length)return {status:'ABSENT'};
   const tip=found[0].object?.sha;
   requireThat(sha(tip)&&found[0].object.type==='commit');
   if(tip===base)return {status:'BRANCH_ONLY'};
   await readAppCommit(tip,base,expected);
   return {status:'COMMIT_ONLY',head:tip};
  }
  const number=pulls[0]?.number;
  requireThat(positive(number));
  const pull=await api(ROOT+'/pulls/'+number);
  requireThat(pull?.number===number&&['open','closed'].includes(pull.state)&&pull.user?.login===BOT&&pull.user.id===BOT_ID&&
    pull.base?.ref==='main'&&pull.base.repo?.id===REPOSITORY_ID&&pull.head?.ref===branch&&pull.head.repo?.id===REPOSITORY_ID&&sha(pull.head.sha));
  // The App's commit is the first commit of the pull request; anything above it is an update of the branch.
  requireThat(typeof pull.draft==='boolean'&&typeof pull.merged==='boolean');
  if(pull.merged)requireThat(pull.state==='closed'&&!pull.draft&&sha(pull.merge_commit_sha)&&Number.isFinite(Date.parse(pull.merged_at)));
  else requireThat(pull.merged_at==null);
  const commits=await api(ROOT+'/pulls/'+number+'/commits?per_page=100');
  requireThat(Array.isArray(commits)&&commits.length>0&&commits.length<100);
  const own=commits.filter(commit=>commit?.author?.id===BOT_ID);
  requireThat(own.length===1&&sha(own[0].sha));
  const head=own[0].sha;
  await readAppCommit(head,base,expected);
  await followBranchUpdates(pull.head.sha,head,base,pull.base?.sha);
  // A branch name can be reused. The build must belong to this PR's current revision,
  // including after an update from main. The receipt still names the App's own commit.
  requireThat(sha(pull.base.sha));
  let tested;
  if(pull.state==='open'&&sha(pull.merge_commit_sha)){
   const merge=await api(ROOT+'/commits/'+pull.merge_commit_sha);
   if(merge?.sha===pull.merge_commit_sha&&merge.parents?.length===2&&
      merge.parents[0]?.sha===pull.base.sha&&merge.parents[1]?.sha===pull.head.sha)tested=merge.sha;
  }
  // Refusal is terminal even if CI never ran. It grants no publication or merge credit.
  const closed=pull.state==='closed'&&!pull.merged;
  const run=closed?null:await requireStartedBuild({pr:number,base:pull.base.sha,head:pull.head.sha,branch,tested,merged:pull.merged});
  const finalPull=await api(ROOT+'/pulls/'+number);
  requireThat(finalPull?.number===number&&finalPull.head?.sha===pull.head.sha&&finalPull.head.ref===branch&&
    finalPull.head.repo?.id===REPOSITORY_ID&&finalPull.base?.sha===pull.base.sha&&finalPull.base.ref==='main'&&finalPull.base.repo?.id===REPOSITORY_ID&&
    finalPull.user?.login===BOT&&finalPull.user.id===BOT_ID&&finalPull.state===pull.state&&finalPull.draft===pull.draft&&
    finalPull.merged===pull.merged&&finalPull.merged_at===pull.merged_at);
  if(closed)return {status:'CLOSED_UNMERGED',pr:number,head,signatureVerified:true};
  const verified={pr:number,head,signatureVerified:true,ciJobsCreated:true};
  if(pull.merged){
   requireThat(finalPull.merge_commit_sha===pull.merge_commit_sha);
   return {...verified,status:'MERGE_OBSERVED',mergeSha:pull.merge_commit_sha,mergedAt:pull.merged_at};
  }
  requireThat(run.head_sha===pull.head.sha||(finalPull.state==='open'&&finalPull.merge_commit_sha===tested));
  return {...verified,status:pull.draft?'DRAFT':'REVIEW_READY'};
 }
 // A signed descendant proves merge ancestry, but its tree also needs to
 // retain the repair. A later deletion, revert, or mode change is evidence drift.
 async function verifyProtectedSource(sourceSha,expected){
  const source=await api(ROOT+'/commits/'+sourceSha);
  const rootTree=source?.commit?.tree?.sha;
  requireThat(signed(source,sourceSha)&&sha(rootTree));
  const trees=new Map();
  for(const [path,blob] of expected){
   const segments=path.split('/');
   let treeSha=rootTree;
   for(const [index,segment] of segments.entries()){
    if(!trees.has(treeSha)){
     const tree=await api(ROOT+'/git/trees/'+treeSha);
     requireThat(tree?.sha===treeSha&&tree.truncated===false&&Array.isArray(tree.tree));
     trees.set(treeSha,tree.tree);
    }
    const entries=trees.get(treeSha).filter(entry=>entry?.path===segment);
    requireThat(entries.length===1&&sha(entries[0].sha));
    const {mode,type,sha:object}=entries[0];
    if(index===segments.length-1){
     requireThat(mode==='100644'&&type==='blob'&&object===blob);
    }else{
     requireThat(mode==='040000'&&type==='tree');
     treeSha=object;
    }
   }
  }
 }
 // Historic receipt-limit proof is retained exactly. Other reviewed recipes
 // independently re-derive the immutable manifest from the original base.
 async function readMergedReceipt({missionId,base,head,pr,digest:hash,sourceSha,recipeId='dispatcher-receipt-limit'}={}){
  requireThat(/^mission-coding-[a-f0-9]{64}$/.test(missionId??'')&&sha(base)&&sha(head)&&base!==head&&sha(sourceSha)&&positive(pr)&&/^[a-f0-9]{64}$/.test(hash??''));
  const expected=await expectedFiles({recipeId,base,hash});
  requireThat((await readMain()).sha===sourceSha);
  const branch='digital-me/repair-'+digest(base+missionId+hash);
  const match=p=>p?.number===pr&&p.user?.login===BOT&&p.user.id===BOT_ID&&p.base?.ref==='main'&&sha(p.base.sha)&&p.base.repo?.id===REPOSITORY_ID&&sha(p.head?.sha)&&p.head.ref===branch&&p.head.repo?.id===REPOSITORY_ID;
  const pull=await api(ROOT+'/pulls/'+pr);requireThat(match(pull));
  // Refusal is tied to the App's PR, even when main moved after publication.
  // Recheck closure before ending the mission. Only a merge needs ancestry proof.
  if(pull.merged===false&&pull.state==='closed'){
   const closed=await api(ROOT+'/pulls/'+pr);
   requireThat(pull.merged_at==null&&match(closed)&&closed.state==='closed'&&closed.merged===false&&
     closed.merged_at==null&&closed.head.sha===pull.head.sha&&closed.base.sha===pull.base.sha);
   return {status:'CLOSED_UNMERGED'};
  }
  // Reviews, checks and the merged tree belong to the head that was actually merged.
  const mergedHead=pull.head.sha,updated=mergedHead!==head;
  requireThat(updated||pull.base.sha===base);
  if(pull.merged!==true){
   requireThat(pull.merged===false&&pull.state==='open');
   if(updated)await followBranchUpdates(mergedHead,head,base,pull.base.sha);
   return {status:'PENDING'};
  }
  const mergeSha=pull.merge_commit_sha,mergedAt=pull.merged_at,stamp=Date.parse(mergedAt);
  requireThat(pull.state==='closed'&&pull.draft===false&&sha(mergeSha)&&mergeSha!==base&&mergeSha!==head&&mergeSha!==mergedHead&&Number.isFinite(stamp));
  // Exact protected history only; amended changes are not certified. The merge itself must
  // change nothing but the reviewed files, whatever main gained in the meantime.
  await readAppCommit(head,base,expected);
  const final=await api(ROOT+'/commits/'+mergedHead),merged=await api(ROOT+'/commits/'+mergeSha);
  requireThat(signed(final,mergedHead)&&signed(merged,mergeSha)&&filesMatch(merged,expected)&&sha(final.commit?.tree?.sha)&&merged.commit?.tree?.sha===final.commit.tree.sha&&
    [1,2].includes(merged.parents?.length)&&(merged.parents.length===1||merged.parents[1]?.sha===mergedHead));
  // Review metadata sometimes reattributes an older approval to a branch
  // update. The exact final head must exist and be verified before its review
  // and trusted checks; timestamps alone do not prove a review took place.
  const committedAt=final.commit?.committer?.date,verifiedAt=final.commit?.verification?.verified_at;
  requireThat(typeof committedAt==='string'&&typeof verifiedAt==='string');
  const committedStamp=Date.parse(committedAt),verifiedStamp=Date.parse(verifiedAt);
  requireThat(Number.isFinite(committedStamp)&&Number.isFinite(verifiedStamp));
  const finalHeadLowerBound=Math.max(committedStamp,verifiedStamp);
  requireThat(finalHeadLowerBound<stamp);
  const mergedOn=merged.parents[0]?.sha;
  if(updated){
   requireThat(sha(mergedOn)&&mergedOn!==base);
   await followBranchUpdates(mergedHead,head,base,mergedOn);
  }
  else requireThat(mergedOn===base);
  if(mergeSha!==sourceSha){const ancestry=await api(ROOT+'/compare/'+mergeSha+'...'+sourceSha+'?per_page=1');requireThat(ancestry?.status==='ahead'&&ancestry.behind_by===0&&ancestry.base_commit?.sha===mergeSha&&ancestry.merge_base_commit?.sha===mergeSha);}
  const reviews=await api(ROOT+'/pulls/'+pr+'/reviews?per_page=100');
  requireThat(Array.isArray(reviews)&&reviews.length<100);
  const ownerReviews=reviews.filter(r=>r?.user?.id===32674233&&r.user.login==='GLORIFIER7'&&['APPROVED','CHANGES_REQUESTED','DISMISSED'].includes(r.state)).sort((a,b)=>a.id-b.id);
  const review=ownerReviews.at(-1);requireThat(review?.state==='APPROVED'&&positive(review.id)&&review.commit_id===mergedHead&&Number.isFinite(Date.parse(review.submitted_at))&&Date.parse(review.submitted_at)>finalHeadLowerBound&&Date.parse(review.submitted_at)<=stamp);
  const checks=await api(ROOT+'/commits/'+mergedHead+'/check-runs?per_page=100');
  requireThat(Array.isArray(checks?.check_runs)&&checks.total_count===checks.check_runs.length&&checks.total_count<100);
  const checkIds=CHECKS.map(name=>{const matching=checks.check_runs.filter(c=>c?.name===name&&c.app?.id===15368&&c.head_sha===mergedHead);requireThat(matching.length===1);const c=matching[0];requireThat(positive(c.id)&&c.status==='completed'&&c.conclusion==='success'&&Number.isFinite(Date.parse(c.completed_at))&&Date.parse(c.completed_at)>finalHeadLowerBound&&Date.parse(c.completed_at)<=stamp);return c.id;});
  requireThat(new Set(checkIds).size===CHECKS.length);
  await verifyProtectedSource(sourceSha,expected);
  const after=await api(ROOT+'/pulls/'+pr);requireThat(match(after)&&after.head.sha===mergedHead&&after.merged===true&&after.state==='closed'&&after.draft===false&&after.merge_commit_sha===mergeSha&&after.merged_at===mergedAt&&(await readMain()).sha===sourceSha);
  return {status:'MERGED',recipeId,pr,base,head,...(updated?{mergedHead}:{}),mergeSha,mainSha:sourceSha,digest:hash,mergedAt,reviewerId:32674233,checkIds,protectedSourceVerified:true};
 }
 return Object.freeze({readMain,readPublication,readInterruptedPublication,readMergedReceipt});
}
