import { createHash } from 'node:crypto';
import { reviewedDispatcherRecipeIds } from './dispatcher-recipe-catalog.mjs';

const repo = 'GLORIFIER7/GLORIFIER', owner = 'github:32674233';
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const id = value => typeof value === 'string' && /^mission-coding-[a-f0-9]{64}$/.test(value);
const report = (status, details = {}) => ({status, ...details, executionAuthorized:false, publicationAuthorized:false});
const states = new Set(['already-applied','repair-required']);
const inventoryStates = new Set([...states,'unavailable','unrecognized-source']);
// Recipe registration is separate from granting authority for any mission.
// This one recipe requires a schema-2 Codex scope, never a schema-1 owner grant.
const isCodexOnlyRecipe = id => id === 'scheduler-evidence-exact-name';

// Advisory only. The dispatcher may not issue, renew, revoke or persist grants.
// Restrict requests to fresh, unclaimed missions bound to the current signed source.
const ROOT = '/repos/' + repo;
const codexId = 199175422, codexLogin = 'chatgpt-codex-connector[bot]';
const positive = n => Number.isSafeInteger(n) && n > 0;
const isCodex = user => user?.id === codexId && user.login === codexLogin && user.type === 'Bot';

const reviewCandidate = (row, base) => {
  if (!row || !id(row.id) || row.requester !== owner ||
      row.status !== 'blocked' || row.version !== 1 || row.leaseOwner || row.leaseExpiresAt || row.dispatcher ||
      !Array.isArray(row.steps) || row.steps.length !== 0 || typeof row.objective !== 'string' || row.objective.length > 4096) return null;
  let objective;
  try { objective = JSON.parse(row.objective); } catch { return null; }
  if (objective?.repository !== repo || objective.intent !== 'fix' ||
      objective.executionAuthorized !== false || objective.sourceSnapshotSha !== base ||
      !positive(objective.commentId)) return null;
  const key = `github:${repo}:comment:${objective.commentId}`;
  if (row.idempotencyKey !== key || row.id !== 'mission-coding-' + createHash('sha256').update(key).digest('hex')) return null;
  const {target, schemaVersion, commentId, submitter} = objective;
  if (schemaVersion === 1 && row.title === 'GitHub fix #471' &&
      target?.kind === 'issue' && target.number === 471 && target.headSha === null) return {kind:'owner'};
  if (schemaVersion === 2 && submitter === `github:${codexId}` && target?.kind === 'pull_request' &&
      positive(target.number) && sha(target.headSha) && target.headSha !== base &&
      row.title === `GitHub proposal #${target.number}`) {
    return {kind:'agent',proposal:target.number,proposalHead:target.headSha,commentId,submitter};
  }
  return null;
};

// Admission is evidence of an event, not authority. Re-read the immutable
// command and exact same-repository PR head before recommending scope review.
export async function verifyAgentGrantCandidate(candidate, api) {
  const {proposal,proposalHead,commentId,submitter} = candidate ?? {};
  if (!positive(proposal) || !sha(proposalHead) || !positive(commentId) ||
      submitter !== `github:${codexId}` || typeof api !== 'function') return false;
  const [comment, pr] = await Promise.all([
    api(ROOT+'/issues/comments/'+commentId), api(ROOT+'/pulls/'+proposal),
  ]);
  return comment?.id === commentId && comment.issue_url === 'https://api.github.com'+ROOT+'/issues/'+proposal &&
    isCodex(comment.user) && comment.body === '/glorifier propose '+proposalHead &&
    typeof comment.created_at === 'string' && Number.isFinite(Date.parse(comment.created_at)) &&
    comment.created_at === comment.updated_at && pr?.number === proposal && pr.state === 'open' &&
    isCodex(pr.user) && pr.base?.ref === 'main' && pr.base?.repo?.full_name === repo &&
    pr.head?.repo?.full_name === repo && pr.head?.sha === proposalHead;
}

const inventoryOf = async reader => {
  try {
    const rows = await reader();
    if (Array.isArray(rows) && rows.length <= 100 && rows.every(row => id(row?.id)) &&
        new Set(rows.map(row=>row.id)).size === rows.length) return rows;
  } catch { /* refuse an incomplete inventory */ }
  return null;
};

export async function planDispatcherGrant({base, recipeInventory, eligibleMissions, readBlocked, readAgentBlocked, verifyAgent} = {}) {
  if (!sha(base) || !Number.isSafeInteger(eligibleMissions) || eligibleMissions < 0 || eligibleMissions > 100 || typeof readBlocked !== 'function') return report('INPUT_DENIED');
  if (eligibleMissions > 0) return report('AUTHORIZED_WORK_PRESENT');
  if (!Array.isArray(recipeInventory) || recipeInventory.length !== reviewedDispatcherRecipeIds.length ||
      !reviewedDispatcherRecipeIds.every(recipeId => recipeInventory.filter(row => row?.recipeId === recipeId && inventoryStates.has(row.state)).length === 1)) return report('RECIPE_INVENTORY_UNCERTAIN');
  const ownersOnly = recipeInventory.filter(row => !isCodexOnlyRecipe(row.recipeId));
  const needed = ownersOnly.filter(row => row.state === 'repair-required');
  // A recipe whose file later moved on is retired, not broken: it can no longer be claimed.
  // It must not hide another repair that is ready, but alone it never proves "nothing to do".
  if (ownersOnly.some(row => !states.has(row.state) && !(needed.length && row.state === 'unrecognized-source'))) return report('RECIPE_INVENTORY_UNCERTAIN');
  if (needed.length > 1) return report('RECIPE_SELECTION_REQUIRED');
  if (!needed.length && typeof readAgentBlocked !== 'function') return report('NO_REPAIR_REQUIRED');
  if (needed.length) {
    const owners = await inventoryOf(readBlocked);
    if (!owners) return report('MISSION_INVENTORY_UNCERTAIN');
    const mission = owners.find(row => reviewCandidate(row,base)?.kind === 'owner');
    if (mission) return report('OWNER_GRANT_REQUIRED',{missionId:mission.id,base,recipeId:needed[0].recipeId,maximumCostMicrousd:0});
  }
  if (typeof readAgentBlocked !== 'function') return report('NO_CURRENT_MISSION');
  const agentOnly = recipeInventory.filter(row => isCodexOnlyRecipe(row.recipeId));
  // Drift on the bound pilot closes this lane but does not invalidate legacy recipes.
  // Before registration, keep existing advisory scope review behavior.
  if (agentOnly.length && !agentOnly.some(row => row.state === 'repair-required')) {
    return report(agentOnly.every(row => row.state === 'already-applied')
      ? (needed.length ? 'NO_CURRENT_MISSION' : 'NO_REPAIR_REQUIRED') : 'AGENT_RECIPE_UNAVAILABLE');
  }
  const rows = await inventoryOf(readAgentBlocked);
  if (!rows) return report('AGENT_EVIDENCE_UNCERTAIN');
  const agents = rows.map(row => ({row, candidate:reviewCandidate(row,base)}))
    .filter(({candidate}) => candidate?.kind === 'agent');
  // A pending reviewed pilot repair is work, not idleness. Name the missing input so
  // the operator can admit a proposal; this remains advisory and grants nothing.
  const pendingPilot = agentOnly.find(row => row.state === 'repair-required');
  if (!agents.length) return needed.length ? report('NO_CURRENT_MISSION')
    : pendingPilot ? report('AGENT_PROPOSAL_REQUIRED',{base,recipeId:pendingPilot.recipeId,maximumCostMicrousd:0})
    : report('NO_REPAIR_REQUIRED');
  if (agents.length !== 1 || typeof verifyAgent !== 'function') return report('AGENT_EVIDENCE_UNCERTAIN');
  const {row,candidate} = agents[0];
  try {
    if (await verifyAgent(candidate) !== true) return report('AGENT_EVIDENCE_UNCERTAIN');
  } catch { return report('AGENT_EVIDENCE_UNCERTAIN'); }
  // An agent's PR is not proof of the files or bytes authorized by the currently
  // reviewed recipe. Do not reuse that recipe's scope or produce a grant.
  const {proposal,proposalHead,commentId,submitter} = candidate;
  return report('AGENT_SCOPE_REVIEW_REQUIRED',{missionId:row.id,base,proposal,proposalHead,commentId,submitter,maximumCostMicrousd:0});
}
