import { createHash } from 'node:crypto';
import { reviewedDispatcherRecipeIds } from './dispatcher-recipe-catalog.mjs';

const repo = 'GLORIFIER7/GLORIFIER', owner = 'github:32674233';
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const id = value => typeof value === 'string' && /^mission-coding-[a-f0-9]{64}$/.test(value);
const report = (status, details = {}) => ({status, ...details, executionAuthorized:false, publicationAuthorized:false});
const states = new Set(['already-applied','repair-required']);

// Advisory only. The dispatcher may not issue, renew, revoke or persist grants.
// Restrict requests to fresh, unclaimed missions bound to the current signed source.
const eligibleForReview = (row, base) => {
  if (!row || !id(row.id) || row.requester !== owner || row.title !== 'GitHub fix #471' ||
      row.status !== 'blocked' || row.version !== 1 || row.leaseOwner || row.leaseExpiresAt || row.dispatcher ||
      !Array.isArray(row.steps) || row.steps.length !== 0 || typeof row.objective !== 'string' || row.objective.length > 4096) return false;
  let objective;
  try { objective = JSON.parse(row.objective); } catch { return false; }
  if (objective?.schemaVersion !== 1 || objective.repository !== repo || objective.intent !== 'fix' ||
      objective.executionAuthorized !== false || objective.sourceSnapshotSha !== base ||
      objective.target?.kind !== 'issue' || objective.target.number !== 471 || objective.target.headSha !== null ||
      !Number.isSafeInteger(objective.commentId) || objective.commentId < 1) return false;
  const key = `github:${repo}:comment:${objective.commentId}`;
  return row.idempotencyKey === key && row.id === 'mission-coding-' + createHash('sha256').update(key).digest('hex');
};

export async function planDispatcherGrant({base, recipeInventory, eligibleMissions, readBlocked} = {}) {
  if (!sha(base) || !Number.isSafeInteger(eligibleMissions) || eligibleMissions < 0 || eligibleMissions > 100 || typeof readBlocked !== 'function') return report('INPUT_DENIED');
  if (eligibleMissions > 0) return report('AUTHORIZED_WORK_PRESENT');
  if (!Array.isArray(recipeInventory) || recipeInventory.length !== reviewedDispatcherRecipeIds.length ||
      !reviewedDispatcherRecipeIds.every(recipeId => recipeInventory.filter(row => row?.recipeId === recipeId && states.has(row.state)).length === 1)) return report('RECIPE_INVENTORY_UNCERTAIN');
  const needed = recipeInventory.filter(row => row.state === 'repair-required');
  if (!needed.length) return report('NO_REPAIR_REQUIRED');
  if (needed.length !== 1) return report('RECIPE_SELECTION_REQUIRED');
  // The owner issuance template (ISSUE-471-dispatcher-grant-owner.sql) grants only this recipe.
  if (needed[0].recipeId !== issuableRecipeId) return report('OWNER_GRANT_UNAVAILABLE');
  let rows;
  try { rows = await readBlocked(); } catch { return report('MISSION_INVENTORY_UNCERTAIN'); }
  if (!Array.isArray(rows) || rows.length > 100 || rows.some(row => !id(row?.id)) || new Set(rows.map(row => row.id)).size !== rows.length) return report('MISSION_INVENTORY_UNCERTAIN');
  // The trusted database adapter orders by creation time and excludes existing grants.
  const mission = rows.find(row => eligibleForReview(row, base));
  if (!mission) return report('NO_CURRENT_MISSION');
  return report('OWNER_GRANT_REQUIRED',{missionId:mission.id,base,recipeId:needed[0].recipeId,maximumCostMicrousd:0});
}
