import test from 'node:test';
import assert from 'node:assert/strict';
import {assertPublicationGate,assertPublicationGateConfigured,assertIndependentApproval} from '../src/publication-gate.mjs';

const environment=()=>({
  name:'digital-me-publication-approval',can_admins_bypass:false,
  protection_rules:[{type:'required_reviewers',prevent_self_review:true,reviewers:[{type:'User',reviewer:{id:7,login:'zernaeus'}}]},{type:'branch_policy'}],
  deployment_branch_policy:{protected_branches:false,custom_branch_policies:true},
});
const branchPolicies=()=>({total_count:1,branch_policies:[{name:'main',type:'branch'}]});
const approvals=()=>[{state:'approved',user:{id:7,login:'zernaeus'},environments:[{name:'digital-me-publication-approval'}]}];
const ok=over=>({environment:environment(),branchPolicies:branchPolicies(),approvals:approvals(),triggeringActorId:32674233,...over});
const code=(fn,c)=>assert.throws(fn,e=>e.code===c,c);

test('a configured gate with an independent approval passes',()=>{
  assert.deepEqual(assertPublicationGate(ok()),{reviewerCount:1,approvers:['zernaeus']});
});

test('an unconfigured gate is refused, because GitHub auto-creates it with no protection',()=>{
  code(()=>assertPublicationGateConfigured({environment:null,branchPolicies:branchPolicies()}),'GATE_ENVIRONMENT_MISSING');
  const bare={name:'digital-me-publication-approval',can_admins_bypass:true,protection_rules:[],deployment_branch_policy:null};
  code(()=>assertPublicationGateConfigured({environment:bare,branchPolicies:null}),'GATE_ADMIN_BYPASS_ALLOWED');
  code(()=>assertPublicationGateConfigured({environment:{...bare,can_admins_bypass:false},branchPolicies:null}),'GATE_REVIEWERS_MISSING');
});

test('admin bypass must be explicitly off',()=>{
  for(const v of [true,undefined,null,'false']){const e=environment();e.can_admins_bypass=v;code(()=>assertPublicationGateConfigured({environment:e,branchPolicies:branchPolicies()}),'GATE_ADMIN_BYPASS_ALLOWED');}
});

test('reviewers must exist and self-review must be prevented',()=>{
  const none=environment();none.protection_rules[0].reviewers=[];
  code(()=>assertPublicationGateConfigured({environment:none,branchPolicies:branchPolicies()}),'GATE_REVIEWERS_MISSING');
  for(const v of [false,undefined]){const e=environment();e.protection_rules[0].prevent_self_review=v;code(()=>assertPublicationGateConfigured({environment:e,branchPolicies:branchPolicies()}),'GATE_SELF_REVIEW_ALLOWED');}
  const unread=environment();delete unread.protection_rules;
  code(()=>assertPublicationGateConfigured({environment:unread,branchPolicies:branchPolicies()}),'GATE_RULES_UNREADABLE');
});

test('deployments must be limited to main alone',()=>{
  const all=environment();all.deployment_branch_policy=null;
  code(()=>assertPublicationGateConfigured({environment:all,branchPolicies:branchPolicies()}),'GATE_BRANCH_POLICY_NOT_MAIN_ONLY');
  const prot=environment();prot.deployment_branch_policy={protected_branches:true,custom_branch_policies:false};
  code(()=>assertPublicationGateConfigured({environment:prot,branchPolicies:branchPolicies()}),'GATE_BRANCH_POLICY_NOT_MAIN_ONLY');
  for(const list of [[],[{name:'main'},{name:'dev'}],[{name:'*'}],[{name:'main',type:'tag'}]])
    code(()=>assertPublicationGateConfigured({environment:environment(),branchPolicies:{branch_policies:list}}),'GATE_BRANCH_POLICY_NOT_MAIN_ONLY');
  code(()=>assertPublicationGateConfigured({environment:environment(),branchPolicies:null}),'GATE_BRANCH_POLICY_NOT_MAIN_ONLY');
});

test('this run needs an approval for the gate from someone other than its triggering actor',()=>{
  code(()=>assertIndependentApproval({approvals:[],triggeringActorId:1}),'GATE_APPROVAL_MISSING');
  code(()=>assertIndependentApproval({approvals:[{state:'approved',user:{id:7},environments:[{name:'digital-me-publish'}]}],triggeringActorId:1}),'GATE_APPROVAL_MISSING');
  code(()=>assertIndependentApproval({approvals:approvals(),triggeringActorId:7}),'GATE_SELF_APPROVED');
  code(()=>assertIndependentApproval({approvals:[...approvals(),{state:'rejected',user:{id:9},environments:[{name:'digital-me-publication-approval'}]}],triggeringActorId:1}),'GATE_APPROVAL_REJECTED');
  for(const state of ['pending','waiting',undefined])
    code(()=>assertIndependentApproval({approvals:[...approvals(),{state,user:{id:9,login:'x'},environments:[{name:'digital-me-publication-approval'}]}],triggeringActorId:1}),'GATE_APPROVAL_STATE_UNEXPECTED');
  for(const user of [{},{id:7},{id:7,login:''},{id:7,login:5}])
    code(()=>assertIndependentApproval({approvals:[{state:'approved',user,environments:[{name:'digital-me-publication-approval'}]}],triggeringActorId:1}),'GATE_APPROVER_UNKNOWN');
  code(()=>assertIndependentApproval({approvals:null,triggeringActorId:1}),'GATE_APPROVAL_UNREADABLE');
  for(const t of [undefined,0,'32674233'])code(()=>assertIndependentApproval({approvals:approvals(),triggeringActorId:t}),'GATE_TRIGGERING_ACTOR_UNKNOWN');
});

test('only a reviewer that the environment names can approve',()=>{
  const by=user=>[{state:'approved',user,environments:[{name:'digital-me-publication-approval'}]}];
  code(()=>assertPublicationGate(ok({approvals:by({id:8,login:'stranger'})})),'GATE_APPROVER_NOT_A_REVIEWER');
  code(()=>assertPublicationGate(ok({approvals:[...approvals(),...by({id:8,login:'stranger'})]})),'GATE_APPROVER_NOT_A_REVIEWER');
  // Who belongs to a team can't be read with the token of a run, so a team proves nothing here.
  const team=environment();team.protection_rules[0].reviewers=[{type:'Team',reviewer:{id:7,slug:'reviewers'}}];
  code(()=>assertPublicationGate(ok({environment:team})),'GATE_APPROVER_NOT_A_REVIEWER');
});
