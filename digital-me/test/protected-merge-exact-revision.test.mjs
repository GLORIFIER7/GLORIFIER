import test from 'node:test';
import assert from 'node:assert/strict';
import {authorizeExactProtectedRevision as check,protectedRevisionDigest as d,
  verifyExactProtectedMergeResult as landed} from '../src/protected-merge-exact-revision.mjs';
const h=n=>n.toString(16).padStart(40,'0');
const dep={path:'package.json',before:h(51),after:h(52)};
const misc={path:'server.ts',before:h(55),after:h(56)};
const repo='GLORIFIER7/GLORIFIER';
const fixture=()=>{
 const head=h(1),base=h(2),commit=h(3),tree=h(4),revision=h(5),rp=h(6);
 const e={complete:true,reviewRevision:rp,
  pr:{repository:repo,baseRef:'main',state:'open',draft:false,number:1301,
    authorId:49699333,lastPusherId:2,lastPushHead:head,head:{sha:head,verified:true},base:{sha:base,verified:true}},
  merge:{repository:repo,pr:1301,head,base,commit,tree},
  readback:{sourceVerified:true,head,base,candidate:commit,tree,reviewRevision:rp,policyRevision:revision},
  inventory:{complete:true,base,head,candidate:commit,netChanges:[dep],commits:[
    {sha:head,verified:true,contributorIds:[2,3,49699333],changes:[dep]}]},
  sourcePolicy:{complete:true,signatureVerified:true,revision,quarantined:[]},
  reviews:{complete:true,sourceVerified:true,threadsResolved:true,revision:rp,latest:[{
    reviewId:6273278055,reviewerId:4,type:'User',state:'APPROVED',head,base,tree,
    providerVerified:true,afterLastPush:true,eligibleAtDecision:true}]}};
 e.readback.revisionDigest=e.reviews.latest[0].revisionDigest=d(e);
 return e;
};
const reject = fn => {const e=fixture();fn(e);assert.equal(check(e).allowed,false);};
test('bot-authored dependency updates pass only with exact independent human review',()=>{
 const e=fixture();
 assert.equal(check(e).allowed,true);
 assert.equal(check({...e,reviews:{...e.reviews,latest:[]}}).allowed,false);
});
test('older-head #1301-style event cannot approve the landed candidate',()=>reject(e=>{
 e.reviews.latest[0].head='35efaff3a72bd51a37d7905a273f35bacb7a3a0d';
}));
test('same-head approvals from the PR author, updater and earlier contributors are rejected',()=>{
 for(const reviewerId of [49699333,2,3]) reject(e=>e.reviews.latest[0].reviewerId=reviewerId);
});
test('new ancestry with no protected-source marker still requires fresh review',()=>reject(e=>{
 e.inventory.commits.push({sha:h(40),verified:true,contributorIds:[7],changes:[misc]});
 e.readback.revisionDigest=d(e); // Collector sees change; old review remains bound to previous scope.
}));
test('changing a net merge blob without changing the claimed head invalidates approval',()=>reject(e=>{
 e.inventory.netChanges=[{...dep,after:h(75)}];
 e.readback.revisionDigest=d(e);
}));
test('even a new approval cannot accept source-only ancestry',()=>reject(e=>{
 e.sourcePolicy.quarantined=[{number:1383,commits:[h(27)],contributorIds:[7],blobs:[misc]}];
 e.inventory.commits.push({sha:h(27),verified:true,contributorIds:[7],changes:[misc]});
 e.reviews.latest[0].revisionDigest=e.readback.revisionDigest=d(e);
}));
test('missing, duplicate, or unverifiable evidence is denied',()=>{
 for(const k of ['head','base','tree','revisionDigest','reviewId','providerVerified'])
  reject(e=>delete e.reviews.latest[0][k]);
 reject(e=>e.reviews.sourceVerified=false);
 reject(e=>e.inventory.complete=false);
 reject(e=>e.reviews.latest.push({...e.reviews.latest[0],reviewerId:8}));
});
test('duplicate paths and unknown preimages cannot be normalized away',()=>{
 reject(e=>e.inventory.netChanges.push({...dep}));
 reject(e=>e.inventory.netChanges=[{path:'package.json',after:h(63)}]);
});
test('a host-verified signed normal or squash merge must yield the exact reviewed tree',()=>{
 const e=fixture(), info={providerVerified:true,signed:true,repository:repo,pr:1301,
    head:e.merge.head,tree:e.merge.tree,sha:h(101),linkedMergeSha:h(101),
    parents:[e.merge.base,e.merge.head],mode:'merge',revisionDigest:d(e)};
 assert.equal(landed(e,info).allowed,true);
 assert.equal(landed(e,{...info,mode:'squash',parents:[e.merge.base]}).allowed,true);
 for(const [k,v] of [['tree',h(38)],['parents',[e.merge.base,h(39)]],
   ['providerVerified',false],['signed',false],['linkedMergeSha',h(80)],['pr',1383]])
  assert.equal(landed(e,{...info,[k]:v}).allowed,false);
});
test('an App publication envelope from a different candidate cannot replay',()=>{
 const e=fixture();
 e.sourcePolicy.quarantined=[{number:1383,commits:[h(27)],contributorIds:[7],blobs:[dep]}];
 e.publication={verifiedByGEAS:true,digitalMeSignerVerified:true,pr:1301,head:e.merge.head,
  base:e.merge.base,tree:e.merge.tree,policyRevision:e.sourcePolicy.revision,sources:[1383],revisionDigest:'0'.repeat(64)};
 assert.equal(check(e).reason,'PUBLICATION_REVISION_MISMATCH');
 e.publication.revisionDigest=d(e);
 assert.equal(check(e).allowed,true);
});
