// Which GitHub events may start a governed dispatcher tick.
// GitHub delivers only a fraction of this repository's cron events, so a push to
// main also starts a tick. Only writers can push to main, and the entry already
// requires GITHUB_REF to be main. A tick is bounded and idempotent, and authority
// still comes only from the GEAS grant it reads.
export function schedulerTriggerAllowed(env){
  const name=env?.GITHUB_EVENT_NAME;
  if(name==='schedule')return true;
  if(name==='push')return env.GITHUB_REF==='refs/heads/main';
  if(name==='workflow_dispatch')return env.GITHUB_ACTOR_ID==='32674233'&&env.GITHUB_TRIGGERING_ACTOR==='GLORIFIER7';
  return false;
}
