// Routine ticks (admission checks, stale invalidation, merge reconciliation,
// lease recovery) never hold the Digital Me App key. Only a separate publication
// job receives it, and only after a routine tick found a mission whose GEAS grant
// is already issued for the current main.
const fail=code=>{throw Object.assign(new Error(code),{code});};
export function resolveSchedulerMode(env,pem){
  const mode=env?.DIGITAL_ME_DISPATCHER_MODE;
  if(mode!=='routine'&&mode!=='publish')fail('DISPATCHER_MODE_INVALID');
  const hasKey=typeof pem==='string'&&pem.length>0;
  if(mode==='routine'&&hasKey)fail('DISPATCHER_ROUTINE_HOLDS_SIGNING_KEY');
  if(mode==='publish'&&!hasKey)fail('DISPATCHER_SIGNING_KEY_MISSING');
  return mode;
}
// IDLE describes only the dispatcher's own (empty for routine mode) queue.
// Report the separate approval handoff, without inferring approval or delivery.
function validEligibleCount(value){
  return Number.isSafeInteger(value)&&value>=0&&value<=100;
}
function requireTick(mode,eligibleMissions){
  if(mode!=='routine'&&mode!=='publish')fail('DISPATCHER_MODE_INVALID');
  if(!validEligibleCount(eligibleMissions))fail('DISPATCHER_ELIGIBLE_COUNT_INVALID');
}
export function publicationHandoff({mode,eligibleMissions,failed}){
  requireTick(mode,eligibleMissions);
  if(failed!==false)return {publicationRequired:false,status:'TICK_FAILED'};
  if(mode==='publish')return {publicationRequired:false,status:'PUBLISH_JOB'};
  return eligibleMissions>0?{publicationRequired:true,status:'PUBLICATION_APPROVAL_REQUIRED'}
    :{publicationRequired:false,status:'NO_ELIGIBLE_MISSION'};
}
export function publicationOutput({mode,eligibleMissions,failed=false}){
  return `publication_required=${publicationHandoff({mode,eligibleMissions,failed}).publicationRequired}\n`;
}
