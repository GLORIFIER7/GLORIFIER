import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { recipeId } from '../src/coding-repair-recipe.mjs';
import { prepareDispatcherCandidate, verifyDispatcherCandidate, verifyReconciledRuntime, getDispatcherRepairRecipe, inspectDispatcherRecipes } from '../src/dispatcher-repair-recipes.mjs';
import {reviewedDispatcherRecipeIds,reviewedRepairs} from '../src/dispatcher-recipe-catalog.mjs';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
const base = '0'.repeat(40);
const request = { missionId: 'mission-coding-' + 'a'.repeat(64), base, recipeId };

test('rejects unreviewed recipe IDs, invalid missions and an invalid source revision', async () => {
  await assert.rejects(() => prepareDispatcherCandidate(checkout, { ...request, recipeId: 'unreviewed' }), /RECIPE_NOT_REVIEWED/);
  await assert.rejects(() => prepareDispatcherCandidate(checkout, { ...request, missionId: 'fixture' }), /MISSION_INVALID/);
  await assert.rejects(() => prepareDispatcherCandidate(checkout, request), /SOURCE_CHANGED/);
});

test('claimed test proof cannot authorize a candidate without an independently checked source', async () => {
  assert.equal(await verifyDispatcherCandidate(checkout, request, {
    ...request, status: 'candidate-created', digest: '0'.repeat(64), changes: [],
    baselinePassed: true, redReproduced: true, greenPassed: true,
  }), false);
});

test('catalog resolves only reviewed recipe implementations and cannot be modified by callers',()=>{
  assert.deepEqual(reviewedDispatcherRecipeIds,['admission-sqlstate-classification','dispatcher-receipt-limit',
    'scheduler-evidence-exact-name',...reviewedRepairs.map(repair=>repair.recipeId)]);
  assert.equal(new Set(reviewedDispatcherRecipeIds).size,reviewedDispatcherRecipeIds.length);
  for(const id of reviewedDispatcherRecipeIds){const recipe=getDispatcherRepairRecipe(id);assert.equal(recipe.recipeId,id);assert.ok(Object.isFrozen(recipe));assert.ok(recipe.recipePaths.length>0);assert.equal(typeof recipe.deriveRepair,'function');}
  assert.equal(getDispatcherRepairRecipe('unreviewed'),null);
  assert.throws(()=>reviewedDispatcherRecipeIds.push('unreviewed'),TypeError);
});
test('inventory does not interpret an invalid source revision as a repair candidate',()=>{
  assert.deepEqual(inspectDispatcherRecipes(checkout,base),reviewedDispatcherRecipeIds.map(recipeId=>({recipeId,state:'unavailable'})));
});

test('reconciliation reruns the reviewed tests on the exact applied recipe only', async () => {
  const sourceSha=execFileSync('git',['rev-parse','HEAD'],{cwd:checkout,encoding:'utf8'}).trim();
  const appliedRecipe='dispatcher-receipt-limit';
  assert.equal(await verifyReconciledRuntime(checkout,{sourceSha,recipeId:appliedRecipe}),true);
  assert.equal(await verifyReconciledRuntime(checkout,{sourceSha:base,recipeId:appliedRecipe}),false);
  assert.equal(await verifyReconciledRuntime(checkout,{sourceSha,recipeId:'unreviewed'}),false);
});
