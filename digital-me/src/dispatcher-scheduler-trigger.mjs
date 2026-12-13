// Which GitHub events may start a governed dispatcher tick.
// GitHub delivers only a fraction of this repository's cron events, so a
// successful CI run for a push to main also starts a tick. A tick is bounded
// and idempotent, and authority still comes only from the GEAS grant it reads.
const REPO='GLORIFIER7/GLORIFIER';
export const SCHEDULER_UPSTREAM_WORKFLOW='GLORIFIER CI';
export function schedulerTriggerAllowed(env,readEvent){
  const name=env?.GITHUB_EVENT_NAME;
  if(name==='schedule')return true;
  if(name==='workflow_dispatch')return env.GITHUB_ACTOR_ID==='32674233'&&env.GITHUB_TRIGGERING_ACTOR==='GLORIFIER7';
  if(name!=='workflow_run')return false;
  let run;
  try{run=readEvent()?.workflow_run;}catch{return false;}
  return !!run&&typeof run==='object'&&run.name===SCHEDULER_UPSTREAM_WORKFLOW&&run.event==='push'&&
    run.head_branch==='main'&&run.conclusion==='success'&&
    run.head_repository?.full_name===REPO&&run.repository?.full_name===REPO;
}
