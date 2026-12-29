import * as admissionSqlstate from './coding-repair-recipe.mjs';

import * as dispatcherReceipt from './dispatcher-receipt-recipe.mjs';
import * as schedulerEvidence from './dispatcher-scheduler-evidence-recipe.mjs';
import {createPatchRecipe,readReviewedPatch} from './dispatcher-patch-recipe.mjs';

import {reviewedDispatcherRecipeIds,isReviewedDispatcherRecipe,reviewedRepairs} from './dispatcher-recipe-catalog.mjs';

const recipes = new Map([
  [admissionSqlstate.recipeId, Object.freeze({...admissionSqlstate,title:'fix(digital-me): classify admission SQLSTATE failures'})],
  [dispatcherReceipt.recipeId, Object.freeze({...dispatcherReceipt,title:'fix(digital-me): bound dispatcher provenance receipts'})],
  [schedulerEvidence.recipeId, Object.freeze({...schedulerEvidence,title:'fix(ci): report governed scheduler failures by exact workflow title'})],
  ...reviewedRepairs.map(repair=>[repair.recipeId,createPatchRecipe(repair,readReviewedPatch(repair.recipeId))]),
]);
if(recipes.size!==reviewedDispatcherRecipeIds.length||!reviewedDispatcherRecipeIds.every(id=>recipes.has(id)))throw Error('RECIPE_CATALOG_MISMATCH');

export const getDispatcherRepairRecipe=id=>isReviewedDispatcherRecipe(id)?recipes.get(id):null;

// Exact checked-out source, no candidate execution, grant issuance or writes.
// A changed/unrecognized file is not treated as proof of a defect.
export function inspectDispatcherRecipes(checkout,base){
  return reviewedDispatcherRecipeIds.map(recipeId=>{
    const recipe=getDispatcherRepairRecipe(recipeId);
    try{
      const state=recipe.repairStatus(recipe.readRepairFiles(checkout,base));
      if(!['already-applied','repair-required'].includes(state))throw Error('RECIPE_STATE_INVALID');
      return {recipeId,state};
    }catch(error){
      return {recipeId,state:error?.message==='REPAIR_RULE_DENIED'?'unrecognized-source':'unavailable'};
    }
  });
}

export async function prepareDispatcherCandidate(checkout, { missionId, base, recipeId }) {
  const recipe = getDispatcherRepairRecipe(recipeId);
  if (!recipe) throw Error('REPAIR_RECIPE_NOT_REVIEWED');
  if (typeof missionId !== 'string' || !/^mission-coding-[a-f0-9]{64}$/.test(missionId)) {
    throw Error('REPAIR_MISSION_INVALID');
  }

  const files = recipe.readRepairFiles(checkout, base);
  const proof = await recipe.verifyCandidate(checkout, base);
  if (proof.outcome === 'already-applied') return { status: 'already-applied' };

  const manifest = recipe.deriveRepair(files);
  if (proof.outcome !== 'candidate-created' || proof.candidateDigest !== manifest.digest) {
    throw Error('REPAIR_PROOF_MISMATCH');
  }

  return Object.freeze({
    missionId,
    base,
    recipeId,
    status: 'candidate-created',
    digest: manifest.digest,
    changes: Object.freeze(manifest.changes.map(change => Object.freeze(change))),
    baselinePassed: true,
    redReproduced: true,
    greenPassed: true,
  });
}

/** Run in a second isolated checkout of trusted source, with mission inputs from GEAS. */
export async function verifyDispatcherCandidate(checkout, request, candidate) {
  if (!candidate || candidate.status !== 'candidate-created' ||
      candidate.missionId !== request.missionId || candidate.base !== request.base ||
      candidate.recipeId !== request.recipeId || candidate.baselinePassed !== true ||
      candidate.redReproduced !== true || candidate.greenPassed !== true) return false;
  try {
    const expected = await prepareDispatcherCandidate(checkout, request);
    return expected.status === 'candidate-created' && expected.digest === candidate.digest &&
      JSON.stringify(expected.changes) === JSON.stringify(candidate.changes);
  } catch {
    return false;
  }
}

// Only exercise a reviewed repair already present in the exact trusted checkout.
// The recipe's applied branch reruns its focused tests with a scrubbed environment.
export async function verifyReconciledRuntime(checkout,{sourceSha,recipeId}){
  const recipe=getDispatcherRepairRecipe(recipeId);
  if(!recipe)return false;
  try{
    if(recipe.repairStatus(recipe.readRepairFiles(checkout,sourceSha))!=='already-applied')return false;
    return (await recipe.verifyCandidate(checkout,sourceSha)).outcome==='already-applied';
  }catch{
    return false;
  }
}
