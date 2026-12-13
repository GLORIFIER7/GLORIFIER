// Reads the approval gate and this run's approvals with the run's read-only
// token. Any read failure or policy gap stops publication before the key job.
import {assertPublicationGate,PUBLICATION_APPROVAL_ENVIRONMENT} from './publication-gate.mjs';
const repo='/repos/GLORIFIER7/GLORIFIER';
async function main(env){
  const token=env.GITHUB_TOKEN;
  if(typeof token!=='string'||!token)throw Object.assign(Error('GATE_TOKEN_MISSING'),{code:'GATE_TOKEN_MISSING'});
  if(env.GITHUB_REPOSITORY!=='GLORIFIER7/GLORIFIER'||!/^\d{1,24}$/.test(env.GITHUB_RUN_ID??''))throw Object.assign(Error('GATE_RUN_UNKNOWN'),{code:'GATE_RUN_UNKNOWN'});
  const get=async path=>{
    const r=await fetch('https://api.github.com'+path,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
    if(r.status===404)return null;
    if(!r.ok)throw Object.assign(Error('GATE_READ_FAILED'),{code:'GATE_READ_FAILED'});
    return r.json();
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
try{
  const result=await main(process.env);
  console.log(JSON.stringify({status:'PUBLICATION_GATE_VERIFIED',...result}));
}catch(e){
  console.error(JSON.stringify({status:'PUBLICATION_GATE_DENIED',code:e?.code??'GATE_CHECK_FAILED'}));
  process.exitCode=1;
}
