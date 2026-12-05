import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {isReviewedDispatcherRecipe} from '../src/dispatcher-recipe-catalog.mjs';
import {deriveRepair,readRepairFiles,repairStatus,recipeId,recipePaths,verifyCandidate} from '../src/dispatcher-scheduler-evidence-recipe.mjs';

test('the exact-name recipe proves baseline, red and green without changing either source file', async ()=>{
  const cwd=fileURLToPath(new URL('../..',import.meta.url));
  const base=execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();
  const files=readRepairFiles(cwd,base);
  assert.equal(isReviewedDispatcherRecipe(recipeId),true);
  assert.equal(repairStatus(files),'repair-required');
  assert.throws(()=>deriveRepair([Buffer.concat([files[0],Buffer.from('\n')]),files[1]]),/REPAIR_RULE_DENIED/);
import {cpSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {isReviewedDispatcherRecipe} from '../src/dispatcher-recipe-catalog.mjs';
import {inspectDispatcherRecipes} from '../src/dispatcher-repair-recipes.mjs';
import {deriveRepair,readRepairFiles,repairStatus,recipeId,recipePaths,verifyCandidate} from '../src/dispatcher-scheduler-evidence-recipe.mjs';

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
    await assert.rejects(verifyCandidate(cwd,base),state==='unavailable'?/SOURCE_FILE_CHANGED/:/REPAIR_RULE_DENIED/);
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
