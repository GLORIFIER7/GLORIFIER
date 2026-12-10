// Trust boundary: this module consumes independently authenticated provider
// evidence. It does not authenticate a caller or authorize a GitHub mutation.
import {createHash} from 'node:crypto';
import {evaluateProtectedMerge} from './protected-merge-policy.mjs';

const sha = x => typeof x==='string' && /^[0-9a-f]{40}$/.test(x);
const hash = x => typeof x==='string' && /^[0-9a-f]{64}$/.test(x);
const id = x => Number.isSafeInteger(x) && x>0;
const order = (a,b) => a<b?-1:a>b?1:0;
const fail = reason => Object.freeze({allowed:false,reason});
const repo = 'GLORIFIER7/GLORIFIER';
const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');

function paths(list) {
  if(!Array.isArray(list)||list.length>4000) throw Error('incomplete paths');
  const seen=new Set();
  return list.map(x=>{
    if(typeof x?.path!=='string'||!x.path||x.path.length>1024||
       /[\x00-\x1F]/.test(x.path)||seen.has(x.path)||
       !(x.before===null||sha(x.before))||!(x.after===null||sha(x.after))||
       x.before===x.after) throw Error('invalid path evidence');
    seen.add(x.path);
    return {path:x.path,before:x.before,after:x.after};
  }).sort((a,b)=>order(a.path,b.path));
}

// Bind a review not only to head but to exactly the candidate tree, every
// newly reachable commit, each contributor and each before/after blob.
export function protectedRevisionDigest(e) {
  const {merge,inventory}=e;
  if(merge?.repository!==repo||!id(merge.pr)||!sha(merge.base)||
     !sha(merge.head)||!sha(merge.tree)||!sha(merge.commit)||
     inventory?.complete!==true||inventory.base!==merge.base||
     inventory.head!==merge.head||inventory.candidate!==merge.commit||
     !Array.isArray(inventory.commits)||!inventory.commits.length||
     inventory.commits.length>250) throw Error('incomplete revision evidence');
  let total=0;
  const seen=new Set();
  const commits=inventory.commits.map(c=>{
    if(!sha(c?.sha)||seen.has(c.sha)||c.verified!==true||!Array.isArray(c.contributorIds)||
       !c.contributorIds.length||c.contributorIds.length>250||!c.contributorIds.every(id))
      throw Error('invalid commit evidence');
    seen.add(c.sha);
    const changes=paths(c.changes);
    total+=changes.length;
    if(total>4000) throw Error('unbounded revision');
    return {sha:c.sha,contributorIds:[...new Set(c.contributorIds)].sort((a,b)=>a-b),changes};
  }).sort((a,b)=>order(a.sha,b.sha));
  return digest({domain:'GLORIFIER-GEAS-EXACT-REVISION-v1',repository:repo,pr:merge.pr,
    base:merge.base,head:merge.head,candidate:merge.commit,tree:merge.tree,commits,
    changes:paths(inventory.netChanges)});
}

export function authorizeExactProtectedRevision(e) {
  try {
    const d=protectedRevisionDigest(e);
    if(e.readback?.sourceVerified!==true||e.readback.revisionDigest!==d||
       e.reviews?.sourceVerified!==true||!Array.isArray(e.reviews.latest))
      return fail('REVISION_OR_REVIEW_EVIDENCE_UNVERIFIED');
    const seen=new Set();
    for(const r of e.reviews.latest){
      if(!r||!id(r.reviewId)||seen.has(r.reviewId)||r.providerVerified!==true)
        return fail('REVIEW_EVIDENCE_UNVERIFIED');
      seen.add(r.reviewId);
    }
    if(e.publication && e.publication.revisionDigest!==d)
      return fail('PUBLICATION_REVISION_MISMATCH');
    const {merge}=e;
    const exactReviews=e.reviews.latest.map(r=>r.state==='APPROVED'&&(
      r.head!==merge.head||r.base!==merge.base||r.tree!==merge.tree||r.revisionDigest!==d)
      ? {...r,eligibleAtDecision:false} : r);
    const verdict=evaluateProtectedMerge({...e,reviews:{...e.reviews,latest:exactReviews}});
    if(!verdict.allowed)return verdict;
    return Object.freeze({allowed:true,reason:'EXACT_PROTECTED_REVISION_APPROVED',
      repository:repo,pr:merge.pr,base:merge.base,head:merge.head,tree:merge.tree,revisionDigest:d});
  } catch {return fail('INVALID_EXACT_REVISION_EVIDENCE');}
}

// A successful policy decision alone is not a claim the merge landed.
// For squash, expected parents differ; still require authoritative
// exact-head PR association and exact approved output tree from GitHub.
export function verifyExactProtectedMergeResult(e, actual) {
  const authorization=authorizeExactProtectedRevision(e);
  if(!authorization.allowed)return authorization;
  if(actual?.providerVerified!==true||actual.signed!==true||actual.repository!==repo||
     actual.pr!==authorization.pr||actual.head!==authorization.head||
     actual.tree!==authorization.tree||!sha(actual.sha)||actual.sha!==actual.linkedMergeSha||
     actual.sha===authorization.head||actual.sha===authorization.base||
     !hash(actual.revisionDigest)||actual.revisionDigest!==authorization.revisionDigest||
     !Array.isArray(actual.parents)||actual.parents[0]!==authorization.base||
     !(actual.mode==='merge'&&actual.parents.length===2&&actual.parents[1]===authorization.head||
       actual.mode==='squash'&&actual.parents.length===1))
    return fail('ACTUAL_MERGE_PROVENANCE_OR_CONTENT_MISMATCH');
  return Object.freeze({allowed:true,reason:'SIGNED_MERGE_MATCHES_APPROVED_CONTENT',sha:actual.sha});
}
