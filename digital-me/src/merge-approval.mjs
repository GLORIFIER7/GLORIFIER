// Whose approval a merge receipt may rest on. Either the Founder approved the exact
// head, or the independent reviewer did and the Founder's own account merged it. The
// protected branch already needs an approval that the App cannot give itself; this only
// decides which approval the receipt may name. It approves, merges and grants nothing.
export const FOUNDER=Object.freeze({id:32674233,login:'GLORIFIER7'});
export const INDEPENDENT_REVIEWER=Object.freeze({id:362188814,login:'zernaeus'});
const is=(user,person)=>user?.id===person.id&&user.login===person.login;
const DECISIONS=['APPROVED','CHANGES_REQUESTED','DISMISSED'];

/** The approval behind a merge, or null. `after` and `until` are exclusive and inclusive epoch limits. */
export function mergeApproval({reviews,mergedBy,head,after,until}){
  const latest=person=>reviews.filter(r=>is(r?.user,person)&&DECISIONS.includes(r.state)).sort((a,b)=>a.id-b.id).at(-1);
  // A missing or unreadable time is NaN, which is never inside the limits.
  const inTime=stamp=>{const at=Date.parse(stamp);return at>after&&at<=until;};
  const approves=review=>review?.state==='APPROVED'&&Number.isSafeInteger(review.id)&&review.id>0&&
    review.commit_id===head&&inTime(review.submitted_at);
  const founder=latest(FOUNDER);
  if(approves(founder))return {reviewerId:FOUNDER.id};
  // The Founder's objection always stands, whoever else approved.
  if(founder?.state==='CHANGES_REQUESTED'||!is(mergedBy,FOUNDER)||!approves(latest(INDEPENDENT_REVIEWER)))return null;
  return {reviewerId:INDEPENDENT_REVIEWER.id,mergedById:FOUNDER.id};
}

/** Checks the same rule on a finished proof. A Codex receipt needs the Founder's own approval. */
export function acceptedApproval(proof,{founderOnly=false}={}){
  if(proof?.reviewerId===FOUNDER.id)return true;
  return !founderOnly&&proof?.reviewerId===INDEPENDENT_REVIEWER.id&&proof.mergedById===FOUNDER.id;
}
