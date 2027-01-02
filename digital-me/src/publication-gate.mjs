// Fail-closed check of the publication approval gate. GitHub creates a missing
// environment with no protection, so an unconfigured gate would pass silently.
// Publication proceeds only when the environment is configured as an
// independent gate AND this run carries an independent approval for it.
export const PUBLICATION_APPROVAL_ENVIRONMENT='digital-me-publication-approval';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const id=v=>Number.isSafeInteger(v)&&v>0;

export function assertPublicationGateConfigured({environment,branchPolicies}){
  if(!environment||environment.name!==PUBLICATION_APPROVAL_ENVIRONMENT)fail('GATE_ENVIRONMENT_MISSING');
  // Absent is not false: only an explicit false proves admins cannot bypass.
  if(environment.can_admins_bypass!==false)fail('GATE_ADMIN_BYPASS_ALLOWED');
  const rules=Array.isArray(environment.protection_rules)?environment.protection_rules:fail('GATE_RULES_UNREADABLE');
  const reviewers=rules.filter(r=>r?.type==='required_reviewers');
  if(reviewers.length!==1)fail('GATE_REVIEWERS_MISSING');
  const [rule]=reviewers;
  if(!Array.isArray(rule.reviewers)||rule.reviewers.length===0)fail('GATE_REVIEWERS_MISSING');
  if(rule.prevent_self_review!==true)fail('GATE_SELF_REVIEW_ALLOWED');
  const policy=environment.deployment_branch_policy;
  if(!policy||policy.protected_branches!==false||policy.custom_branch_policies!==true)fail('GATE_BRANCH_POLICY_NOT_MAIN_ONLY');
  const list=Array.isArray(branchPolicies?.branch_policies)?branchPolicies.branch_policies:fail('GATE_BRANCH_POLICY_NOT_MAIN_ONLY');
  if(list.length!==1||list[0]?.name!=='main'||(list[0].type!==undefined&&list[0].type!=='branch'))fail('GATE_BRANCH_POLICY_NOT_MAIN_ONLY');
  // Who belongs to a team can't be read with the run's token, so only users count.
  const reviewerIds=rule.reviewers.filter(r=>r?.type==='User').map(r=>r.reviewer?.id);
  return {reviewerCount:rule.reviewers.length,reviewerIds};
}

export function assertIndependentApproval({approvals,triggeringActorId}){
  if(!id(triggeringActorId))fail('GATE_TRIGGERING_ACTOR_UNKNOWN');
  if(!Array.isArray(approvals))fail('GATE_APPROVAL_UNREADABLE');
  const forGate=approvals.filter(a=>Array.isArray(a?.environments)&&a.environments.some(e=>e?.name===PUBLICATION_APPROVAL_ENVIRONMENT));
  if(forGate.some(a=>a.state==='rejected'))fail('GATE_APPROVAL_REJECTED');
  // Any other non-approved state still fails closed, under its own code.
  if(forGate.some(a=>a.state!=='approved'))fail('GATE_APPROVAL_STATE_UNEXPECTED');
  const approved=forGate.filter(a=>a.state==='approved');
  if(approved.length===0)fail('GATE_APPROVAL_MISSING');
  for(const a of approved){
    if(!id(a.user?.id)||typeof a.user.login!=='string'||!a.user.login)fail('GATE_APPROVER_UNKNOWN');
    if(a.user.id===triggeringActorId)fail('GATE_SELF_APPROVED');
  }
  return {approvers:approved.map(a=>a.user.login),approverIds:approved.map(a=>a.user.id)};
}

export function assertPublicationGate({environment,branchPolicies,approvals,triggeringActorId}){
  const {reviewerCount,reviewerIds}=assertPublicationGateConfigured({environment,branchPolicies});
  const {approvers,approverIds}=assertIndependentApproval({approvals,triggeringActorId});
  if(!approverIds.every(a=>reviewerIds.includes(a)))fail('GATE_APPROVER_NOT_A_REVIEWER');
  return {reviewerCount,approvers};
}
