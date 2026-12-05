import {createHash} from 'node:crypto';
import {verifyAgentGrantCandidate} from './dispatcher-grant-plan.mjs';
import {recipeId,recipePaths} from './dispatcher-scheduler-evidence-recipe.mjs';

const repo='GLORIFIER7/GLORIFIER';
const root='/repos/'+repo;
const code=/^[a-f0-9]{40}$/;
const same=(a,b)=>Array.isArray(a)&&a.length===b.length&&a.every((value,i)=>value===b[i]);
const positive=n=>Number.isSafeInteger(n)&&n>0;

export function codexScopeMatchesCandidate(scope,candidate) {
  if (scope?.submitter!=='github:199175422' || scope.recipeId!==recipeId ||
      scope.maximumCostMicrousd!==0 || !same(scope.paths,recipePaths) ||
      !positive(scope.proposalNumber) || !positive(scope.commentId) ||
      scope.sourceSha===scope.proposalHead || !code.test(scope.sourceSha??'') ||
      !code.test(scope.proposalHead??'') || !/^[a-f0-9]{64}$/.test(scope.candidateDigest??'') ||
      candidate?.recipeId!==recipeId || candidate.base!==scope.sourceSha ||
      candidate.missionId!==scope.missionId || candidate.digest!==scope.candidateDigest ||
      !Array.isArray(candidate.changes) || !same(candidate.changes.map(change=>change?.path),recipePaths)) return false;
  const expectedId='mission-coding-'+createHash('sha256').update(`github:${repo}:comment:${scope.commentId}`).digest('hex');
  return scope.missionId===expectedId && candidate.changes.every(change=>code.test(change.before??'') &&
    code.test(change.after??'') && change.before!==change.after && typeof change.contents==='string') &&
    createHash('sha256').update(JSON.stringify(candidate.changes)).digest('hex')===scope.candidateDigest;
}

// Only reads GitHub; does not sign, write or authorize. Require this at the
// approved candidate boundary and again before any signing mutation. The
// deterministic recipe remains the only source of bytes that can be published.
export async function verifyCodexStandingProposal(scope,candidate,api) {
  if (!codexScopeMatchesCandidate(scope,candidate) || typeof api!=='function') return false;
  try {
    const read=()=>verifyAgentGrantCandidate({proposal:scope.proposalNumber,proposalHead:scope.proposalHead,
      commentId:scope.commentId,submitter:scope.submitter},api);
    if (!await read()) return false;
    const diff=await api(root+'/compare/'+scope.sourceSha+'...'+scope.proposalHead+'?per_page=1');
    return diff?.status==='ahead' && diff.ahead_by===1 && diff.behind_by===0 &&
      diff.base_commit?.sha===scope.sourceSha && diff.merge_base_commit?.sha===scope.sourceSha &&
      Array.isArray(diff.commits) && diff.commits.length===1 && diff.commits[0]?.sha===scope.proposalHead &&
      Array.isArray(diff.files) && diff.files.length===candidate.changes.length &&
      candidate.changes.every(change=>diff.files.filter(file=>file.filename===change.path &&
        file.sha===change.after && file.status==='modified' && !file.previous_filename).length===1) &&
      await read();
  } catch {return false;}
}

export function readCodexMissionBinding(row) {
  if (typeof row?.objective!=='string' || row.objective.length>4096 || row.requester!=='github:32674233') return null;
  let o;
  try{o=JSON.parse(row.objective);}catch{return null;}
  const {headSha,number,kind}=o?.target??{};
  if (o?.schemaVersion!==2 || o.repository!==repo || o.submitter!=='github:199175422' ||
      o.intent!=='fix' || o.executionAuthorized!==false || kind!=='pull_request' ||
      !positive(number) || !positive(o.commentId) || !code.test(headSha??'') ||
      !code.test(o.sourceSnapshotSha??'') || o.sourceSnapshotSha===headSha ||
      row.title!=='GitHub proposal #'+number) return null;
  const key=`github:${repo}:comment:${o.commentId}`;
  const missionId='mission-coding-'+createHash('sha256').update(key).digest('hex');
  if (row.id!==missionId || row.idempotencyKey!==key) return null;
  return {missionId,sourceSha:o.sourceSnapshotSha,proposalNumber:number,proposalHead:headSha,commentId:o.commentId,submitter:o.submitter};
}

export function validCodexGrantBinding(scope,binding) {
  return !!binding && !!scope && scope.recipeId===recipeId && scope.maximumCostMicrousd===0 &&
    /^[a-f0-9]{64}$/.test(scope.candidateDigest??'') && same(scope.paths,recipePaths) &&
    ['missionId','sourceSha','proposalNumber','proposalHead','commentId','submitter'].every(k=>scope[k]===binding[k]);
}

export const sameCodexGrant = (scope,prior) =>
  validCodexGrantBinding(scope,prior) && scope.candidateDigest===prior.candidateDigest;
