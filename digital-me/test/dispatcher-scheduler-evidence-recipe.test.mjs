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
  const manifest=deriveRepair(files);
  assert.deepEqual(manifest.changes.map(change=>change.path),recipePaths);
  assert.deepEqual(await verifyCandidate(cwd,base),{outcome:'candidate-created',candidateDigest:manifest.digest});
  assert.deepEqual(readRepairFiles(cwd,base),files);
  const fixed=manifest.changes.map(change=>Buffer.from(change.contents,'base64'));
  assert.equal(repairStatus(fixed),'already-applied');
  assert.throws(()=>deriveRepair(fixed),/REPAIR_ALREADY_APPLIED/);
});
