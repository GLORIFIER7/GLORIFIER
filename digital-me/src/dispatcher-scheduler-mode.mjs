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
export function publicationOutput({mode,eligibleMissions}){
  if(mode!=='routine'&&mode!=='publish')fail('DISPATCHER_MODE_INVALID');
  if(!Number.isSafeInteger(eligibleMissions)||eligibleMissions<0)fail('DISPATCHER_ELIGIBLE_COUNT_INVALID');
  return 'publication_required='+(mode==='routine'&&eligibleMissions>0)+'\n';
}
