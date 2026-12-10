// Trust neither the workflow event nor a branch name on its own. No write,
// checkout ref selection, merge, model, artifact or credential access here.
const repo='GLORIFIER7/GLORIFIER',root='/repos/'+repo,repoId=1377237797;
const workflowId=364904712,workflowPath='.github/workflows/ci.yml';
const sha=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const sameRepo=value=>value?.id===repoId&&value.full_name===repo;
const runId=value=>Number.isSafeInteger(value)&&value>0;
const valid=(r,sourceSha)=>runId(r?.id)&&r.workflow_id===workflowId&&r.path===workflowPath&&
  sameRepo(r.repository)&&sameRepo(r.head_repository)&&r.event==='push'&&r.head_branch==='main'&&
  r.head_sha===sourceSha&&r.run_attempt===1&&r.status==='completed'&&r.conclusion==='success';
export async function verifySchedulerWake(input){
  const deny=()=>{throw Error('SCHEDULER_WAKE_DENIED');};
  try{
    const {event,sourceSha,api}=input??{};
    if(!sha(sourceSha)||typeof api!=='function'||event?.action!=='completed'||
      !sameRepo(event.repository)||!valid(event.workflow_run,sourceSha))deny();
    const id=event.workflow_run.id;
    const observed=await api(root+'/actions/runs/'+id);
    if(!valid(observed,sourceSha)||observed.id!==id)deny();
    const commit=await api(root+'/commits/main'),signature=commit?.commit?.verification;
    if(commit?.sha!==sourceSha||signature?.verified!==true||signature.reason!=='valid')deny();
    return String(id);
  }catch{deny();}
}
