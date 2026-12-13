// Reads the approval gate and this run's approvals with the run's read-only
// token. Any read failure or policy gap throws, so publication stops before
// the key job. fetchImpl is injectable for tests.
import {assertPublicationGate,PUBLICATION_APPROVAL_ENVIRONMENT} from './publication-gate.mjs';
const repo='/repos/GLORIFIER7/GLORIFIER';
const fail=code=>{throw Object.assign(new Error(code),{code});};

export async function verifyPublicationGateFromGitHub({env,fetchImpl=fetch}){
  const token=env?.GITHUB_TOKEN;
  if(typeof token!=='string'||!token)fail('GATE_TOKEN_MISSING');
  if(env.GITHUB_REPOSITORY!=='GLORIFIER7/GLORIFIER'||!/^\d{1,24}$/.test(env.GITHUB_RUN_ID??''))fail('GATE_RUN_UNKNOWN');
  const get=async path=>{
    let r;
    try{
      r=await fetchImpl('https://api.github.com'+path,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
    }catch{fail('GATE_READ_FAILED');}
    if(r.status===404)return null;
    if(!r.ok)fail('GATE_READ_FAILED');
    try{return await r.json();}catch{fail('GATE_READ_FAILED');}
  };
  const gate=encodeURIComponent(PUBLICATION_APPROVAL_ENVIRONMENT);
  const [environment,branchPolicies,approvals,run]=await Promise.all([
    get(`${repo}/environments/${gate}`),
    get(`${repo}/environments/${gate}/deployment-branch-policies?per_page=100`),
    get(`${repo}/actions/runs/${env.GITHUB_RUN_ID}/approvals`),
    get(`${repo}/actions/runs/${env.GITHUB_RUN_ID}`),
  ]);
  return assertPublicationGate({environment,branchPolicies,approvals,triggeringActorId:run?.triggering_actor?.id});
}
