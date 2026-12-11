import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateProtectedMerge as check} from '../src/protected-merge-policy.mjs';
const h=n=>n.toString(16).padStart(40,'0');
const fixture=()=>{
  const head=h(1),base=h(2),commit=h(3),tree=h(4),revision=h(5),rp=h(6);
  return {complete:true, reviewRevision:rp,
    pr:{repository:'GLORIFIER7/GLORIFIER',baseRef:'main',number:91,state:'open',draft:false,
      authorId:1,lastPusherId:2,lastPushHead:head,head:{sha:head,verified:true},base:{sha:base,verified:true}},
    merge:{repository:'GLORIFIER7/GLORIFIER',pr:91,head,base,commit,tree},
    readback:{head,base,candidate:commit,tree,reviewRevision:rp,policyRevision:revision},
    inventory:{complete:true,base,head,candidate:commit,netChanges:[],commits:[{sha:head,verified:true,contributorIds:[2,3],changes:[]}]},
    sourcePolicy:{complete:true,signatureVerified:true,revision,quarantined:[{number:1386,commits:[h(11)],contributorIds:[7],blobs:[{path:'code.ts',after:h(12)}]}]},
    reviews:{complete:true,threadsResolved:true,revision:rp,latest:[{reviewerId:4,type:'User',state:'APPROVED',head,afterLastPush:true,eligibleAtDecision:true}]}};
};
const expect=(mutate,reason)=>{const f=fixture();mutate(f);assert.deepEqual(check(f),{allowed:false,reason});};
test('only a fresh, eligible, non-contributing user can approve this exact scope',()=>assert.equal(check(fixture()).allowed,true));
test('direct update without a bound PR cannot pass',()=>expect(e=>delete e.pr,'INCOMPLETE_OR_STALE_SCOPE'));
test('approval is not transferable among author, last pusher, or contributing co-author',()=>{
  for (const a of [1,2,3]) expect(e=>e.reviews.latest[0].reviewerId=a,'INDEPENDENT_APPROVAL_REQUIRED');
});
test('bots, ineligible humans, stale, dismissed and pre-push approvals fail',()=>{
  for (const [k,v] of [['type','Bot'],['eligibleAtDecision',false],['state','DISMISSED'],['head',h(10)],['afterLastPush',false]])
    expect(e=>e.reviews.latest[0][k]=v,'INDEPENDENT_APPROVAL_REQUIRED');
});
test('stale approvals, merge candidates, policy, or bases cannot reuse a decision',()=>{
  for (const k of ['head','base','candidate','tree','reviewRevision','policyRevision'])
    assert.equal(check({...fixture(),readback:{...fixture().readback,[k]:h(30)}}).allowed,false);
});
test('more than one review decision per actor is rejected',()=>expect(e=>e.reviews.latest.push({...e.reviews.latest[0]}),'REVIEW_EVIDENCE_UNVERIFIED'));
test('unknown contributors, unverified signatures and truncated inventory fail',()=>{
  expect(e=>e.inventory.commits[0].contributorIds=[],'UNKNOWN_COMMIT_PROVENANCE');
  expect(e=>e.inventory.commits[0].verified=false,'UNKNOWN_COMMIT_PROVENANCE');
  expect(e=>e.inventory.complete=false,'UNVERIFIED_CANDIDATE_INVENTORY');
});
test('source-only commit included through another PR fails even after unrelated approval',()=>expect(e=>{
  e.inventory.commits.unshift({sha:h(11),verified:true,contributorIds:[7],changes:[]});
},'SOURCE_ONLY_ANCESTRY'));
test('recreated commits carrying protected blobs require exact signed publication',()=>expect(e=>{
  e.inventory.commits[0].changes.push({path:'code.ts',after:h(12)});
  e.publication={verifiedByGEAS:true,digitalMeSignerVerified:true,pr:e.pr.number,head:e.merge.head,base:h(40),tree:e.merge.tree,policyRevision:e.sourcePolicy.revision,sources:[1386]};
},'SOURCE_ONLY_CONTENT'));
test('exact App publication of protected bytes still requires independent review',()=>{
  const e=fixture();e.inventory.commits[0].changes.push({path:'code.ts',after:h(12)});
  e.publication={verifiedByGEAS:true,digitalMeSignerVerified:true,pr:e.pr.number,head:e.merge.head,base:e.merge.base,tree:e.merge.tree,policyRevision:e.sourcePolicy.revision,sources:[1386]};
  assert.equal(check(e).allowed,true);
  e.reviews.latest[0].reviewerId=3;assert.equal(check(e).allowed,false);
});
test('unknown quarantine registry cannot fail open',()=>expect(e=>e.sourcePolicy.signatureVerified=false,'SOURCE_POLICY_UNVERIFIED'));
test('case replay: #1383-shaped merge carrying #1386 and self-approved at head fails',()=>expect(e=>{
  e.inventory.commits.unshift({sha:h(11),verified:true,contributorIds:[7],changes:[]});
  e.reviews.latest[0].reviewerId=2;
},'SOURCE_ONLY_ANCESTRY'));
test('the reserved source PR cannot become an ordinary merge by changing its head',()=>{
  const e=fixture();e.pr.number=e.merge.pr=1386;
  assert.equal(check(e).reason,'SOURCE_ONLY_ANCESTRY');
});
test('merge result blobs also cover protected content not attributed to a head diff',()=>expect(e=>{
  e.inventory.netChanges.push({path:'code.ts',after:h(12)});
},'SOURCE_ONLY_CONTENT'));
test('unresolved or unavailable review threads fail closed',()=>expect(e=>e.reviews.threadsResolved=false,'REVIEW_EVIDENCE_UNVERIFIED'));
test('republication cannot make an original source contributor independent',()=>{
  const e=fixture();e.inventory.netChanges.push({path:'code.ts',after:h(12)});
  e.publication={verifiedByGEAS:true,digitalMeSignerVerified:true,pr:e.pr.number,head:e.merge.head,base:e.merge.base,tree:e.merge.tree,policyRevision:e.sourcePolicy.revision,sources:[1386]};
  e.reviews.latest[0].reviewerId=7;
  assert.equal(check(e).reason,'INDEPENDENT_APPROVAL_REQUIRED');
});
