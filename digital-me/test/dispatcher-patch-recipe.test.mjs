import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync,linkSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createPatchRecipe,parseReviewedPatch,readReviewedPatch} from '../src/dispatcher-patch-recipe.mjs';
import {reviewedRepairs} from '../src/dispatcher-recipe-catalog.mjs';

const checkout=fileURLToPath(new URL('../../',import.meta.url));
const source='digital-me/src/example.mjs',proof='digital-me/test/example.test.mjs';
const before=[
  "export const unrelated=1;\nexport function limit(values){\n  return values.slice(-5);\n}\nexport const last=2;\n",
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {limit} from '../src/example.mjs';\ntest('short lists are kept',()=>{\n  assert.deepEqual(limit([1]),[1]);\n});\n"].map(text=>Buffer.from(text));
const patch=`diff --git a/${source} b/${source}
index 1111111..2222222 100644
--- a/${source}
+++ b/${source}
@@ -1,5 +1,5 @@
 export const unrelated=1;
 export function limit(values){
-  return values.slice(-5);
+  return values.slice(-4);
 }
 export const last=2;
diff --git a/${proof} b/${proof}
index 1111111..2222222 100644
--- a/${proof}
+++ b/${proof}
@@ -4,3 +4,6 @@
 test('short lists are kept',()=>{
   assert.deepEqual(limit([1]),[1]);
 });
+test('only the newest four are kept',()=>{
+  assert.deepEqual(limit([1,2,3,4,5]),[2,3,4,5]);
+});
`;
const definition={recipeId:'example-limit',title:'fix(digital-me): keep only the newest four',test:proof,regressions:['only the newest four are kept'],companions:[]};
const git=(cwd,...args)=>execFileSync('git',['-c','user.name=test','-c','user.email=test@localhost','-c','commit.gpgsign=false',...args],{cwd,encoding:'utf8',env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}}).trim();
async function inRepository(fill,body){
  const dir=mkdtempSync(join(tmpdir(),'dm-patch-recipe-'));
  try{
    for(const folder of ['src','test','repairs'])mkdirSync(join(dir,'digital-me',folder),{recursive:true});
    writeFileSync(join(dir,'package.json'),'{"type":"module"}\n');
    fill(dir);
    git(dir,'init','-q');git(dir,'add','-A');git(dir,'commit','-qm','source');
    return await body(dir,git(dir,'rev-parse','HEAD'));
  }finally{rmSync(dir,{recursive:true,force:true});}
}
const example=(edit={})=>dir=>{
  writeFileSync(join(dir,source),edit.source??before[0]);
  writeFileSync(join(dir,proof),edit.proof??before[1]);
  writeFileSync(join(dir,'digital-me/repairs/example-limit.patch'),edit.patch??patch);
};

test('a reviewed diff is applied by its exact lines, wherever unrelated edits moved them',()=>{
  const recipe=createPatchRecipe(definition,patch);
  const moved=[Buffer.from('// a later merge\n// moved everything down\n'+before[0]),before[1]];
  assert.equal(recipe.repairStatus(moved),'repair-required');
  const {changes,digest}=recipe.deriveRepair(moved);
  assert.deepEqual(changes.map(change=>change.path),[source,proof]);
  assert.match(digest,/^[a-f0-9]{64}$/);
  assert.equal(Buffer.from(changes[0].contents,'base64').toString(),moved[0].toString().replace('slice(-5)','slice(-4)'));
  const applied=changes.map(change=>Buffer.from(change.contents,'base64'));
  assert.equal(recipe.repairStatus(applied),'already-applied');
  assert.throws(()=>recipe.deriveRepair(applied),/REPAIR_ALREADY_APPLIED/);
  assert.notEqual(recipe.deriveRepair(before).digest,digest,'the digest binds the exact base bytes');
});

test('a changed, repeated or half-applied place is refused, never guessed at',()=>{
  const recipe=createPatchRecipe(definition,patch),done=recipe.deriveRepair(before).changes.map(change=>Buffer.from(change.contents,'base64'));
  for(const files of [
    [Buffer.from(before[0].toString().replace('slice(-5)','slice(-6)')),before[1]],
    [Buffer.concat([before[0],before[0]]),before[1]],
    [done[0],before[1]],[before[0],done[1]],
    [Buffer.concat([done[0],before[0]]),done[1]],
    [done[0],Buffer.concat([done[1],before[1]])],
    [Buffer.from([0xff,0xfe]),before[1]],
  ])assert.throws(()=>recipe.repairStatus(files),/REPAIR_RULE_DENIED/);
  assert.throws(()=>recipe.repairStatus([before[0]]),/REPAIR_FILES_INVALID/);
});

test('only plain edits to Digital Me modules and tests can be registered',()=>{
  for(const bad of [
    patch.replaceAll(source,'.github/workflows/ci.yml'),patch.replaceAll(source,'package.json'),
    patch.replaceAll(source,'digital-me/src/../../secrets.mjs'),patch.replace('--- a/'+source,'--- /dev/null'),
    patch.replace(' 100644',' 100755'),patch.replace('-  return values.slice(-5);\n',''),
    patch.replaceAll('\n','\r\n'),patch.slice(0,-1),patch+'trailing text\n','',null,
  ])assert.throws(()=>parseReviewedPatch(bad),/REVIEWED_PATCH_INVALID/);
  for(const change of [{model:'any'},{command:'npm test'},{recipeId:'Bad Id'},{title:'no type'},{regressions:[]},{test:source},{companions:['package.json']},{companions:[proof]}])
    assert.throws(()=>createPatchRecipe({...definition,...change},patch),/REVIEWED_PATCH_INVALID/,JSON.stringify(change));
});

test('a repair is proven red then green, and the checkout is put back',()=>inRepository(example(),async(dir,sha)=>{
  const recipe=createPatchRecipe(definition,patch);
  const result=await recipe.verifyCandidate(dir,sha);
  assert.deepEqual(result,{outcome:'candidate-created',candidateDigest:recipe.deriveRepair(before).digest});
  assert.equal(git(dir,'status','--porcelain'),'');
  await assert.rejects(()=>recipe.verifyCandidate(dir,'0'.repeat(40)),/SOURCE_CHANGED/);
}));

test('recipe proofs load local packages without inheriting scheduler credentials',async()=>{
  const fixture=before[1].toString()+`
import local from 'fixture-package';
test('isolated local imports',()=>{
  assert.equal(local,42);
  assert.equal(process.env.CI,'true');
  assert.equal(process.env.DM_TEST_PARENT_ONLY,undefined);
});
`;
  const prior=process.env.DM_TEST_PARENT_ONLY;
  process.env.DM_TEST_PARENT_ONLY='parent';
  try{
    await inRepository(dir=>{
      example({proof:fixture})(dir);
      const pkg=join(dir,'node_modules','fixture-package');
      mkdirSync(pkg,{recursive:true});
      writeFileSync(join(pkg,'package.json'),'{"type":"module","exports":"./index.mjs"}');
      writeFileSync(join(pkg,'index.mjs'),'export default 42;');
    },async(dir,sha)=>{
      const result=await createPatchRecipe(definition,patch).verifyCandidate(dir,sha);
      assert.equal(result.outcome,'candidate-created');
    });
  }finally{
    if(prior===undefined)delete process.env.DM_TEST_PARENT_ONLY;
    else process.env.DM_TEST_PARENT_ONLY=prior;
  }
});

test('a test that does not fail without the repair, or a repair that does not pass it, is refused',async()=>{
  const useless=patch.replace('[2,3,4,5]);','[1,2,3,4,5]);');
  await inRepository(example({patch:useless}),async(dir,sha)=>assert.rejects(()=>createPatchRecipe(definition,useless).verifyCandidate(dir,sha),/EXPECTED_REGRESSION_NOT_REPRODUCED/));
  const wrong=patch.replace('+  return values.slice(-4);','+  return values.slice(-3);');
  await inRepository(example({patch:wrong}),async(dir,sha)=>{
    await assert.rejects(()=>createPatchRecipe(definition,wrong).verifyCandidate(dir,sha),/REPAIRED_TESTS_FAILED/);
    assert.equal(git(dir,'status','--porcelain'),'');
  });
  // The committed diff must be the one the recipe was built from.
  await inRepository(example({patch:wrong}),async(dir,sha)=>assert.rejects(()=>createPatchRecipe(definition,patch).verifyCandidate(dir,sha),/SOURCE_FILE_CHANGED/));
});

test('red-phase edits outside the repair journal are not overwritten by rollback',()=>inRepository(example({
  proof:before[1].toString()+`import {appendFileSync,readFileSync} from 'node:fs';
test('simulated concurrent edit before source repair',()=>{
  if(readFileSync(import.meta.filename,'utf8').includes('only the '+'newest four are kept'))
    appendFileSync(new URL('../src/example.mjs',import.meta.url),'// external red-phase edit\\n');
});\n`,
}),async(dir,sha)=>{
  await assert.rejects(()=>createPatchRecipe(definition,patch).verifyCandidate(dir,sha),/CANDIDATE_BYTES_CHANGED|REPAIR_RESTORE_CONFLICT/);
  assert.equal(readFileSync(join(dir,source),'utf8'),before[0].toString()+'// external red-phase edit\n');
  assert.equal(git(dir,'diff','--name-only'),source,'only the foreign change remains');
}));

test('green-phase edits to a journaled file are preserved while other owned edits roll back',()=>inRepository(example({
  proof:before[1].toString()+`import {appendFileSync} from 'node:fs';
test('simulated concurrent edit after source repair',()=>{
  if(limit([1,2,3,4,5]).length===4)
    appendFileSync(import.meta.filename,'// external green-phase edit\\n');
});\n`,
}),async(dir,sha)=>{
  await assert.rejects(()=>createPatchRecipe(definition,patch).verifyCandidate(dir,sha),/REPAIR_RESTORE_CONFLICT/);
  assert.equal(readFileSync(join(dir,source),'utf8'),before[0].toString());
  const contents=readFileSync(join(dir,proof),'utf8');
  assert.ok(contents.endsWith('// external green-phase edit\n'));
  assert.ok(contents.includes('only the newest four are kept'),'do not guess at selective restoration within externally modified bytes');
  assert.equal(git(dir,'diff','--name-only'),proof);
}));

test('dirty files, hard links and redirected directories are refused before writing',async()=>{
  const recipe=createPatchRecipe(definition,patch);
  await inRepository(example(),async(dir,sha)=>{
    const dirty=before[0].toString()+'// pre-existing owner work\n';
    writeFileSync(join(dir,source),dirty);
    await assert.rejects(()=>recipe.verifyCandidate(dir,sha),/SOURCE_FILE_CHANGED/);
    assert.equal(readFileSync(join(dir,source),'utf8'),dirty);
  });
  await inRepository(example(),async(dir,sha)=>{
    const outside=join(dir,'owner-file.mjs');
    linkSync(join(dir,source),outside);
    await assert.rejects(()=>recipe.verifyCandidate(dir,sha),/SOURCE_FILE_CHANGED/);
    assert.equal(readFileSync(outside,'utf8'),before[0].toString());
  });
  if(process.platform!=='win32')await inRepository(example(),async(dir,sha)=>{
    const outside=join(dir,'owner-dir');
    renameSync(join(dir,'digital-me','src'),outside);
    symlinkSync(outside,join(dir,'digital-me','src'),'dir');
    await assert.rejects(()=>recipe.verifyCandidate(dir,sha),/SOURCE_FILE_CHANGED/);
    assert.equal(readFileSync(join(outside,'example.mjs'),'utf8'),before[0].toString());
  });
});

for(const repair of reviewedRepairs)test('reviewed repair '+repair.recipeId+' proves itself on this source',async t=>{
  const text=readReviewedPatch(repair.recipeId),recipe=createPatchRecipe(repair,text);
  let state;
  try{state=recipe.repairStatus(recipe.recipePaths.map(path=>readFileSync(join(checkout,path))));}
  catch{t.skip('its lines have changed on this source; refresh or remove the entry');return;}
  await inRepository(dir=>{for(const folder of ['src','test','repairs'])cpSync(join(checkout,'digital-me',folder),join(dir,'digital-me',folder),{recursive:true});},async(dir,sha)=>{
    const {outcome}=await recipe.verifyCandidate(dir,sha);
    assert.equal(outcome,state==='repair-required'?'candidate-created':'already-applied');
  });
});
