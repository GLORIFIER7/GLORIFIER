import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {isReviewedDispatcherRecipe} from '../src/dispatcher-recipe-catalog.mjs';
import {inspectDispatcherRecipes} from '../src/dispatcher-repair-recipes.mjs';
import {deriveRepair,pinnedProofAssets,readRepairFiles,repairStatus,recipeId,recipePaths,verifyCandidate} from '../src/dispatcher-scheduler-evidence-recipe.mjs';

const cwd=fileURLToPath(new URL('../..',import.meta.url));
const git=(path,...args)=>execFileSync('/usr/bin/git',args,{cwd:path,encoding:'utf8',env:{
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_AUTHOR_NAME:'Local fixture',GIT_AUTHOR_EMAIL:'local@example.invalid',
  GIT_COMMITTER_NAME:'Local fixture',GIT_COMMITTER_EMAIL:'local@example.invalid',
}}).trim();
const proofAssets=['package.json','.github/workflows/governed-repair-intake.yml','digital-me/src/deepsource-finding-sync.js','digital-me/src/security-finding-sync.mjs'];

test('the reviewed recipe rejects unknown bytes and a non-current source SHA',()=>{
  const base=git(cwd,'rev-parse','HEAD');
  const other=(base[0]==='0'?'1':'0')+base.slice(1);
  assert.equal(isReviewedDispatcherRecipe(recipeId),true);
  assert.throws(()=>readRepairFiles(cwd,other),/SOURCE_CHANGED/);
  assert.throws(()=>deriveRepair([Buffer.from('unknown source'),Buffer.from('unknown test')]),/REPAIR_RULE_DENIED/);
});

test('exact recipe proof follows the checkout state without rerunning an applied repair', async t=>{
  const base=git(cwd,'rev-parse','HEAD');
  const {state}=inspectDispatcherRecipes(cwd,base).find(row=>row.recipeId===recipeId);
  if(state==='unavailable'||state==='unrecognized-source'){
    await assert.rejects(verifyCandidate(cwd,base),state==='unavailable'?/SOURCE_FILE_CHANGED|PACKAGE_SCOPE_CHANGED/:/REPAIR_RULE_DENIED/);
    t.diagnostic('Exact pilot inputs drifted; candidate creation is denied without disabling the scheduler.');
    return;
  }
  const files=readRepairFiles(cwd,base);
  assert.equal(repairStatus(files),state);
  assert.throws(()=>deriveRepair([Buffer.concat([files[0],Buffer.from('changed')]),files[1]]),/REPAIR_RULE_DENIED/);
  if(state==='already-applied'){
    assert.deepEqual(await verifyCandidate(cwd,base),{outcome:'already-applied'});
    assert.throws(()=>deriveRepair(files),/REPAIR_ALREADY_APPLIED/);
    return;
  }
  const manifest=deriveRepair(files);
  assert.deepEqual(manifest.changes.map(change=>change.path),recipePaths);
  assert.deepEqual(await verifyCandidate(cwd,base),{outcome:'candidate-created',candidateDigest:manifest.digest});
  assert.deepEqual(readRepairFiles(cwd,base),files);
  const fixed=manifest.changes.map(change=>Buffer.from(change.contents,'base64'));
  assert.equal(repairStatus(fixed),'already-applied');
  assert.throws(()=>deriveRepair(fixed),/REPAIR_ALREADY_APPLIED/);
  // Verify the post-merge behavior in an isolated test-only repository.
  const fixture=mkdtempSync(join(tmpdir(),'scheduler-evidence-applied-'));
  t.after(()=>rmSync(fixture,{recursive:true,force:true}));
  git(fixture,'init','-q');
  for(const p of proofAssets){
    mkdirSync(dirname(join(fixture,p)),{recursive:true});
    cpSync(join(cwd,p),join(fixture,p));
  }
  for(const [i,p] of recipePaths.entries()){
    mkdirSync(dirname(join(fixture,p)),{recursive:true});
    writeFileSync(join(fixture,p),fixed[i]);
  }
  git(fixture,'add','--',...proofAssets,...recipePaths);
  git(fixture,'-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false','commit','-qm','Test fixture only');
  const applied=git(fixture,'rev-parse','HEAD');
  assert.deepEqual(await verifyCandidate(fixture,applied),{outcome:'already-applied'});
});

// package.json changes with every dependency bump; only its module scope may reach the proof.
function scopeFixture(t,{manifest,extra={}}={}){
  const fixture=mkdtempSync(join(tmpdir(),'scheduler-evidence-scope-'));
  t.after(()=>rmSync(fixture,{recursive:true,force:true}));
  const put=(p,bytes)=>{mkdirSync(dirname(join(fixture,p)),{recursive:true});writeFileSync(join(fixture,p),bytes);};
  git(fixture,'init','-q');
  for(const p of [...Object.keys(pinnedProofAssets),...recipePaths])put(p,readFileSync(join(cwd,p)));
  put('package.json',manifest??readFileSync(join(cwd,'package.json')));
  for(const [p,bytes] of Object.entries(extra))put(p,bytes);
  git(fixture,'add','-A');
  git(fixture,'-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false','commit','-qm','Test fixture only');
  return {fixture,head:git(fixture,'rev-parse','HEAD')};
}
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const moduleManifest=extra=>JSON.stringify({name:'fixture',type:'module',...extra},null,2)+'\n';

// Cases that need the reviewed bytes skip, rather than pass, when the checkout has drifted.
function reviewedState(t){
  const drifted=Object.entries(pinnedProofAssets).filter(([p,hash])=>sha256(readFileSync(join(cwd,p)))!==hash);
  let state;
  try{state=repairStatus(recipePaths.map(p=>readFileSync(join(cwd,p))));}catch{state='unrecognized-source';}
  if(!drifted.length&&state!=='unrecognized-source')return state;
  t.skip('Exact pinned proof inputs drifted; this check needs the reviewed bytes.');
  return null;
}

test('a dependency-only package.json change does not disable the recipe', async t=>{
  const state=reviewedState(t);
  if(!state)return;
  const {fixture,head}=scopeFixture(t,{manifest:moduleManifest({dependencies:{'left-pad':'9.9.9'},scripts:{test:'unrelated'}})});
  const files=readRepairFiles(fixture,head);
  assert.equal(repairStatus(files),state);
  assert.deepEqual(await verifyCandidate(fixture,head),state==='already-applied'?{outcome:'already-applied'}
    :{outcome:'candidate-created',candidateDigest:deriveRepair(files).digest});
});

// The scope check runs before the asset pins, so these cases do not depend on pinned bytes.
test('a changed module scope fails closed', t=>{
  const cases=[
    {manifest:moduleManifest({type:'commonjs'})},
    {manifest:JSON.stringify({name:'fixture'})},
    {manifest:'{"type":"module",'},
    {manifest:'["module"]'},
    {extra:{'scripts/package.json':'{"type":"commonjs"}'}},
    {extra:{'digital-me/package.json':'{"type":"commonjs"}'}},
    {extra:{'digital-me/src/package.json':'{}'}},
  ];
  for(const options of cases){
    const {fixture,head}=scopeFixture(t,options);
    assert.throws(()=>readRepairFiles(fixture,head),/PACKAGE_SCOPE_CHANGED/,JSON.stringify(options).slice(0,80));
  }
  const {fixture,head}=scopeFixture(t);
  writeFileSync(join(fixture,'package.json'),moduleManifest({type:'commonjs'}));
  assert.throws(()=>readRepairFiles(fixture,head),/SOURCE_FILE_CHANGED/,'uncommitted manifest edits are not trusted');
});

test('each pinned proof input is rejected on its own when changed', t=>{
  if(!reviewedState(t))return;
  const baseline=scopeFixture(t);
  assert.doesNotThrow(()=>readRepairFiles(baseline.fixture,baseline.head));
  for(const path of Object.keys(pinnedProofAssets)){
    const {fixture,head}=scopeFixture(t,{extra:{[path]:Buffer.concat([readFileSync(join(cwd,path)),Buffer.from('\n')])}});
    assert.throws(()=>readRepairFiles(fixture,head),/SOURCE_FILE_CHANGED/,path);
  }
});

test('a committed manifest that Node rejects cannot produce a passing proof', async t=>{
  if(!reviewedState(t))return;
  // Parses with type "module", but Node refuses a non-string name as an invalid package config.
  const {fixture,head}=scopeFixture(t,{manifest:'{"type":"module","name":5}\n'});
  assert.doesNotThrow(()=>readRepairFiles(fixture,head));
  await assert.rejects(verifyCandidate(fixture,head),/BASELINE_TESTS_FAILED/);
});

test('requires both scheduler evidence files to be present as Buffers', () => {
  const missing = [undefined, undefined];
  delete missing[0];
  delete missing[1];
  assert.throws(() => repairStatus(missing), /REPAIR_FILES_INVALID/);
  missing[0] = Buffer.from('source only');
  assert.throws(() => repairStatus(missing), /REPAIR_FILES_INVALID/);
});
