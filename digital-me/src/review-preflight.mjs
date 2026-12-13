import { pathToFileURL } from 'node:url';
import { collectReviewEvidence } from './review-collector.mjs';
import { evaluateReviewEligibility } from './review-eligibility.mjs';
import { collectSecurityFindings, createFindingReadApi } from './security-finding-sync.mjs';
export async function runReviewPreflight(env=process.env,{fetcher=fetch,collect=collectReviewEvidence,collectFindings=collectSecurityFindings}={}) {
  if(env.GITHUB_REPOSITORY!=='GLORIFIER7/GLORIFIER'||env.GITHUB_REF!=='refs/heads/main'||env.GITHUB_EVENT_NAME!=='workflow_dispatch'||env.GITHUB_ACTOR!=='GLORIFIER7'||env.GITHUB_TRIGGERING_ACTOR!=='GLORIFIER7') throw Error('Trusted main and owner dispatch required');
  const n=env.DIGITAL_ME_REVIEW_PR;
  if(typeof n!=='string'||! /^[1-9][0-9]{0,9}$/.test(n)) throw Error('Invalid PR number');
  const number=Number(n);
  const token=env.GITHUB_TOKEN;
  if(typeof token!=='string'||!token.trim()) throw Error('Missing read-only workflow token');
  const e=await collect({token,number,actor:env.GITHUB_ACTOR,triggeringActor:env.GITHUB_TRIGGERING_ACTOR},fetcher);
  const eligibility=evaluateReviewEligibility(e);
  // Findings never contribute approval, change authority or merge eligibility.
  let securityFindingIndex={complete:false,executionAuthorized:false,approvalAuthorized:false};
  if(e.complete===true && /^[a-f0-9]{40}$/.test(e.pr?.head?.sha??'')) {
    try {
      securityFindingIndex=await collectFindings({repository:'GLORIFIER7/GLORIFIER',pulls:[{number,headRefOid:e.pr.head.sha}],get:createFindingReadApi(token,fetcher)});
    } catch { /* unavailable is not equivalent to clean */ }
  }
  return {...eligibility,prNumber:number,headSha:e.pr?.head?.sha??null,baseSha:e.currentBase??null,credentialSource:'workflow-read-token',securityFindingIndex};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url) runReviewPreflight().then(r=>console.log(JSON.stringify(r,null,2))).catch(()=>{console.error('Digital Me review preflight failed closed; no approval submitted.');process.exitCode=1;});
