import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewPreflight } from '../src/review-preflight.mjs';
// Include the JavaScript fixtures in the existing Digital Me *.test.mjs suite.
import './deepsource-finding-sync.test.js';
const env={GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER',GITHUB_REF:'refs/heads/main',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_ACTOR:'GLORIFIER7',GITHUB_TRIGGERING_ACTOR:'GLORIFIER7',DIGITAL_ME_REVIEW_PR:'42',GITHUB_TOKEN:'fixture-read-token'};
const noNetwork=async()=>assert.fail('unexpected credential mint or network call');
const denyEvidence=async ({token,number})=>{assert.equal(token,'fixture-read-token');assert.equal(number,42);return {complete:false};};
test('workflow read token returns advisory evidence without touching the App signer',async()=>{const r=await runReviewPreflight(env,{fetcher:noNetwork,collect:denyEvidence});assert.equal(r.eligible,false);assert.equal(r.approvalSubmitted,false);assert.equal(r.prNumber,42);assert.equal(r.credentialSource,'workflow-read-token');assert.equal(Object.hasOwn(r,'appId'),false);});
test('rejects execution on an untrusted branch before authentication',async()=>assert.rejects(runReviewPreflight({...env,GITHUB_REF:'refs/heads/other'},{fetcher:noNetwork}),/Trusted main/));
test('cannot fall back from the missing workflow token to App credentials',async()=>assert.rejects(runReviewPreflight({...env,GITHUB_TOKEN:'',DIGITAL_ME_APP_PRIVATE_KEY:'unused'},{fetcher:noNetwork}),/Missing read-only workflow token/));
test('rejects invalid input before authentication',async()=>assert.rejects(runReviewPreflight({...env,DIGITAL_ME_REVIEW_PR:'4.2'},{fetcher:noNetwork}),/PR number/));

test('returns current-head security finding evidence to Digital Me without approval or execution authority', async () => {
  const head = 'a'.repeat(40);
  const collect = async () => ({ complete: true, pr: { head: { sha: head } } });
  const collectFindings = async ({ repository, pulls, get }) => {
    assert.equal(repository, 'GLORIFIER7/GLORIFIER');
    assert.deepEqual(pulls, [{ number: 42, headRefOid: head }]);
    assert.equal(typeof get, 'function');
    return { complete: true, executionAuthorized: false, approvalAuthorized: false, pulls: [{ number: 42, headSha: head }] };
  };
  const result = await runReviewPreflight(env, { fetcher: noNetwork, collect, collectFindings });
  assert.equal(result.securityFindingIndex.complete, true);
  assert.equal(result.approvalSubmitted, false);
  assert.equal(result.securityFindingIndex.executionAuthorized, false);
});
