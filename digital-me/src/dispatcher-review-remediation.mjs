import { isReviewedDispatcherRecipe } from './dispatcher-recipe-catalog.mjs';

const REPO = 'GLORIFIER7/GLORIFIER';
const ROOT = '/repos/' + REPO;
const OWNER_ID = 32674233;
const BOT_ID = 359913464;
const BOT_LOGIN = 'glorifier-digital-me[bot]';
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const id = value => Number.isSafeInteger(value) && value > 0;
const missionId = value => typeof value === 'string' && /^mission-coding-[a-f0-9]{64}$/.test(value);

function verifiedDraft(row) {
  const checkpoint = row?.dispatcher;
  const receipt = Array.isArray(checkpoint?.provenance) ? checkpoint.provenance.at(-1) : null;
  return missionId(row?.id) && row.requester === 'github:' + OWNER_ID &&
    row.title === 'GitHub fix #471' && row.status === 'blocked' && !row.leaseOwner &&
    !row.leaseExpiresAt && checkpoint?.phase === 'awaiting-review' &&
    isReviewedDispatcherRecipe(checkpoint.recipeId) && id(checkpoint.pr) &&
    sha(checkpoint.head) && sha(checkpoint.base) && receipt?.schemaVersion === 1 &&
    receipt.phase === 'awaiting-review' && receipt.outcome === 'SIGNED_DRAFT_VERIFIED' && receipt.missionId === row.id &&
    receipt.repository === REPO && receipt.recipeId === checkpoint.recipeId &&
    receipt.head === checkpoint.head && receipt.pr === checkpoint.pr &&
    receipt.base === checkpoint.base && receipt.signatureVerified === true &&
    receipt.ciJobsCreated === true && Number.isFinite(Date.parse(receipt.at));
}

function matchesDraft(pr, checkpoint, base) {
  return pr?.number === checkpoint.pr && pr.state === 'open' && pr.user?.id === BOT_ID &&
    pr.user.login === BOT_LOGIN && pr.head?.sha === checkpoint.head &&
    pr.head.repo?.full_name === REPO && pr.base?.ref === 'main' &&
    pr.base.sha === base && pr.base.repo?.full_name === REPO;
}

async function readFinding(api, row, base, now) {
  const checkpoint = row.dispatcher;
  const resource = ROOT + '/pulls/' + checkpoint.pr;
  if (!matchesDraft(await api(resource), checkpoint, base)) return null;
  const commit = await api(ROOT + '/commits/' + checkpoint.head);
  if (commit?.sha !== checkpoint.head || commit.author?.id !== BOT_ID || commit.author.login !== BOT_LOGIN ||
      commit.commit?.verification?.verified !== true || commit.commit.verification.reason !== 'valid' ||
      commit.parents?.length !== 1 || commit.parents[0]?.sha !== checkpoint.base) return null;
  const reviews = await api(resource + '/reviews?per_page=100');
  if (!Array.isArray(reviews) || reviews.length >= 100) return null;
  const decisions = reviews.filter(review => review?.user?.id === OWNER_ID &&
    ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state));
  if (!decisions.length || decisions.some(review => !id(review.id) || !Number.isFinite(Date.parse(review.submitted_at)))) return null;
  const review = decisions.sort((a, b) => Date.parse(b.submitted_at) - Date.parse(a.submitted_at) || b.id - a.id)[0];
  const submitted = Date.parse(review.submitted_at);
  if (review.state !== 'CHANGES_REQUESTED' || review.commit_id !== checkpoint.head ||
      submitted < Date.parse(checkpoint.provenance.at(-1).at) || submitted > now) return null;
  const recipeId = typeof review.body === 'string' && review.body.length <= 180
    ? /^\/glorifier remediate ([a-z0-9-]+)$/.exec(review.body)?.[1] : null;
  if (!isReviewedDispatcherRecipe(recipeId) || recipeId === checkpoint.recipeId ||
      !matchesDraft(await api(resource), checkpoint, base)) return null;
  return { recipeId, reviewId: review.id, sourcePR: checkpoint.pr, sourceHead: checkpoint.head };
}

// Only prioritizes a separately authorized mission already in the dispatcher
// queue. A review is neither an execution grant nor approval to modify its PR.
export async function pickReviewRemediation({ awaiting, eligible, base, api, readMain, getAuthorization, now = Date.now }) {
  if (!Array.isArray(awaiting) || !Array.isArray(eligible) || !eligible.length || !sha(base)) return null;
  const pending = awaiting.filter(verifiedDraft).slice(0, 2);
  if (!Array.isArray(awaiting) || !Array.isArray(eligible) || awaiting.length > 100 || eligible.length > 100 || !eligible.length || !sha(base)) return null;
  const pending = awaiting.filter(verifiedDraft);
  if (!pending.length) return null;
  const time = now();
  if (!Number.isSafeInteger(time) || time < 1) return null;
  let main;
  try { main = await readMain(); } catch { return null; }
  if (main?.sha !== base || main.verified !== true || main.reason !== 'valid') return null;
  for (const row of pending) {
    let finding;
    try { finding = await readFinding(api, row, base, time); } catch { continue; }
    if (!finding) continue;
    for (const candidate of eligible.slice(0, 10)) {
      if (!missionId(candidate?.id) || candidate.id === row.id) continue;
      let grant;
      try { grant = await getAuthorization({ repository: REPO, missionId: candidate.id, base }); } catch { continue; }
      if (grant?.repository === REPO && grant.missionId === candidate.id && grant.base === base &&
          grant.recipeId === finding.recipeId && grant.revoked === false &&
          grant.executionAuthorized === true && grant.publicationAuthorized === true &&
          grant.maximumCostMicrousd === 0 && Date.parse(grant.expiresAt) > now()) {
    for (const candidate of eligible) {
      if (!missionId(candidate?.id) || candidate.id === row.id) continue;
      let grant;
      try { grant = await getAuthorization({ repository: REPO, missionId: candidate.id, base }); } catch { continue; }
      const checkedAt = now();
      if (!Number.isSafeInteger(checkedAt) || checkedAt < time) return null;
      if (grant?.repository === REPO && grant.missionId === candidate.id && grant.base === base &&
          grant.recipeId === finding.recipeId && grant.revoked === false &&
          grant.executionAuthorized === true && grant.publicationAuthorized === true &&
          grant.maximumCostMicrousd === 0 && Date.parse(grant.expiresAt) > checkedAt) {
        return { ...finding, missionId: candidate.id };
      }
    }
  }
  return null;
}
