import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { planDispatcherGrant, verifyAgentGrantCandidate } from '../src/dispatcher-grant-plan.mjs';
import { reviewedDispatcherRecipeIds } from '../src/dispatcher-recipe-catalog.mjs';
const base = 'a'.repeat(40), repo = 'GLORIFIER7/GLORIFIER', owner = 'github:32674233';
const recipeId = 'dispatcher-receipt-limit';
const agentRecipe = 'scheduler-evidence-exact-name';
const inventory = reviewedDispatcherRecipeIds.map(id=>({recipeId:id,state:id===recipeId||id===agentRecipe?'repair-required':'already-applied'}));
const row = (commentId=123, sourceSnapshotSha=base) => {
  const key = `github:${repo}:comment:${commentId}`;
  return {id:'mission-coding-'+createHash('sha256').update(key).digest('hex'), requester:owner, title:'GitHub fix #471', status:'blocked',version:1,steps:[],idempotencyKey:key,objective:JSON.stringify({schemaVersion:1,repository:repo,intent:'fix',executionAuthorized:false,target:{kind:'issue',number:471,headSha:null},commentId,sourceSnapshotSha})};
};
const fixture = (overrides={}) => ({base,recipeInventory:inventory,eligibleMissions:0,readBlocked:async()=>[row()],...overrides});
test('no additional ledger reads when an authorized mission is already available or all recipes are applied',async()=>{
  const readBlocked=async()=>{throw Error('unexpected extra compute');};
  assert.equal((await planDispatcherGrant(fixture({eligibleMissions:1,readBlocked}))).status,'AUTHORIZED_WORK_PRESENT');
  assert.equal((await planDispatcherGrant(fixture({recipeInventory:inventory.map(r=>({...r,state:'already-applied'})),readBlocked}))).status,'NO_REPAIR_REQUIRED');
});
test('unknown source, unreviewed recipes, incomplete inventory and ambiguous repair selection cannot produce requests',async()=>{
  const readBlocked=async()=>{throw Error('unexpected ledger read');};
  for(const recipeInventory of [[...inventory,{recipeId:'unreviewed',state:'repair-required'}],inventory.slice(0,1),inventory.map(r=>({...r,state:'unavailable'})),[inventory[0],inventory[0]]]){
    assert.equal((await planDispatcherGrant(fixture({recipeInventory,readBlocked}))).status,'RECIPE_INVENTORY_UNCERTAIN');
  }
  assert.equal((await planDispatcherGrant(fixture({recipeInventory:inventory.map(r=>({...r,state:'repair-required'})),readBlocked}))).status,'RECIPE_SELECTION_REQUIRED');
});
test('a retired recipe does not hide a repair that is ready, and alone it proves nothing',async()=>{
  const retired=inventory.map(r=>r.recipeId==='admission-sqlstate-classification'?{...r,state:'unrecognized-source'}:r);
  assert.equal((await planDispatcherGrant(fixture({recipeInventory:retired}))).recipeId,recipeId);
  const readBlocked=async()=>{throw Error('unexpected ledger read');};
  for(const state of ['unavailable','unrecognized-source']){
    const recipeInventory=inventory.map(r=>({...r,state:r.recipeId==='admission-sqlstate-classification'?state:'already-applied'}));
    assert.equal((await planDispatcherGrant(fixture({recipeInventory,readBlocked}))).status,'RECIPE_INVENTORY_UNCERTAIN');
  }
  assert.equal((await planDispatcherGrant(fixture({recipeInventory:retired.map(r=>r.state==='unrecognized-source'?{...r,state:'unavailable'}:r),readBlocked}))).status,'RECIPE_INVENTORY_UNCERTAIN');
});
test('request is tied to one current source mission and one reviewed recipe, not execution or publication authority',async()=>{
  const valid=row(125);const r=await planDispatcherGrant(fixture({readBlocked:async()=>[row(124,'b'.repeat(40)),valid,row(126)]}));
  assert.deepEqual(r,{status:'OWNER_GRANT_REQUIRED',missionId:valid.id,base,recipeId,maximumCostMicrousd:0,executionAuthorized:false,publicationAuthorized:false});
});
test('malformed, stale, wrong-owner, already authorized and leased rows are never recommended',async()=>{
  const invalid=[row(123,'b'.repeat(40)),{...row(124),requester:'other'},{...row(125),objective:'invalid'},{...row(126),objective:JSON.stringify({...JSON.parse(row(126).objective),executionAuthorized:true})},{...row(127),leaseOwner:'worker'},{...row(128),version:2},{...row(129),idempotencyKey:'wrong'},{...row(130),title:'other'},{...row(131),dispatcher:{phase:'awaiting-review',attempts:1}}];
  assert.deepEqual(await planDispatcherGrant(fixture({readBlocked:async()=>invalid})),{status:'NO_CURRENT_MISSION',executionAuthorized:false,publicationAuthorized:false});
});
test('overflow, duplicate candidate IDs, malformed inputs and ledger errors fail closed without authorizing work',async()=>{
  for(const readBlocked of [async()=>Array.from({length:101},(_,i)=>row(i+1)),async()=>[row(),row()],async()=>null,async()=>{throw Error('database unavailable');}]){
    assert.equal((await planDispatcherGrant(fixture({readBlocked}))).status,'MISSION_INVENTORY_UNCERTAIN');
  }
  assert.equal((await planDispatcherGrant(fixture({base:'invalid'}))).status,'INPUT_DENIED');
});

const head = 'b'.repeat(40);
const actor = {id:199175422,login:'chatgpt-codex-connector[bot]',type:'Bot'};
const root = '/repos/'+repo;
const submitter = 'github:199175422';
const prNumber = 722;
const agent = (id = 222, overrides = {}) => ({
  ...row(id), title:'GitHub proposal #'+prNumber,
  objective:JSON.stringify({
    schemaVersion:2, repository:repo, intent:'fix', executionAuthorized:false,
    target:{kind:'pull_request',number:prNumber,headSha:head},commentId:id,
    sourceSnapshotSha:base, submitter, ...overrides,
  }),
});
const agentFixture = () => ({
  comment:{id:222,issue_url:'https://api.github.com'+root+'/issues/'+prNumber,user:actor,
    body:'/glorifier propose '+head,created_at:'2026-12-04T00:00:00Z',updated_at:'2026-12-04T00:00:00Z'},
  pr:{number:prNumber,state:'open',user:actor,base:{ref:'main',repo:{full_name:repo}},head:{sha:head,repo:{full_name:repo}}},
});
const mockApi = ({comment,pr}) => async path => {
  if (path===root+'/issues/comments/222') return comment;
  if (path===root+'/pulls/'+prNumber) return pr;
  throw Error('unexpected request');
};

test('live-readback Codex proposal is bound to exact head and reported for scope review without a recipe or authority',async()=>{
  const proposal=agent();
  const out=await planDispatcherGrant(fixture({
    readAgentBlocked:async()=>[proposal],verifyAgent:c=>verifyAgentGrantCandidate(c,mockApi(agentFixture())),
    readBlocked:async()=>[],
  }));
  assert.deepEqual(out,{status:'AGENT_SCOPE_REVIEW_REQUIRED',missionId:proposal.id,base,proposal:prNumber,
    proposalHead:head,commentId:222,submitter,maximumCostMicrousd:0,executionAuthorized:false,publicationAuthorized:false});
});

test('wrong identity, main-equal head, stale base, wrong idempotency or pre-authorized objectives do not call GitHub',async()=>{
  let reads=0;
  const candidates=[agent(222,{submitter:'github:321'}),agent(223,{sourceSnapshotSha:head}),
    agent(224,{target:{kind:'pull_request',number:prNumber,headSha:base}}),
    {...agent(225),idempotencyKey:'wrong'},agent(226,{executionAuthorized:true})];
  const out=await planDispatcherGrant(fixture({readBlocked:async()=>[],readAgentBlocked:async()=>candidates,verifyAgent:async()=>{reads++;return true;}}));
  assert.equal(out.status,'NO_CURRENT_MISSION');
  assert.equal(reads,0);
});

test('changed comment, changed SHA, fork, wrong PR author and closed PR fail closed',async()=>{
  for(const change of [
    f=>{f.comment.updated_at='2026-12-04T00:01:00Z';},
    f=>{f.comment.body='/glorifier propose '+base;},
    f=>{f.comment.issue_url+='1';},
    f=>{f.pr.head.sha=base;},
    f=>{f.pr.head.repo.full_name='other/GLORIFIER';},
    f=>{f.pr.user={...actor,id:123};},
    f=>{f.pr.state='closed';},
  ]){
    const f=agentFixture();change(f);
    const out=await planDispatcherGrant(fixture({readBlocked:async()=>[],readAgentBlocked:async()=>[agent()],verifyAgent:c=>verifyAgentGrantCandidate(c,mockApi(f))}));
    assert.deepEqual(out,{status:'AGENT_EVIDENCE_UNCERTAIN',executionAuthorized:false,publicationAuthorized:false});
  }
});

test('multiple proposals, missing verifier or GitHub errors cannot become authority',async()=>{
  for(const deps of [
    {readAgentBlocked:async()=>[agent(),agent(224)],verifyAgent:async()=>true},
    {readAgentBlocked:async()=>[agent()]},
    {readAgentBlocked:async()=>[agent()],verifyAgent:async()=>{throw Error('unavailable');}},
  ]) assert.equal((await planDispatcherGrant(fixture({readBlocked:async()=>[],...deps}))).status,'AGENT_EVIDENCE_UNCERTAIN');
});

test('schema-2 review still runs when legacy recipes are already applied, without reading owner missions',async()=>{
  let ownerReads=0, agentReads=0;
  const result=await planDispatcherGrant(fixture({
    recipeInventory:inventory.map(row=>({...row,state:row.recipeId===agentRecipe?'repair-required':'already-applied'})),
    readBlocked:async()=>{ownerReads++;return [row()];},
    readAgentBlocked:async()=>{agentReads++;return [agent()];},
    verifyAgent:c=>verifyAgentGrantCandidate(c,mockApi(agentFixture())),
  }));
  assert.equal(ownerReads,0);
  assert.equal(agentReads,1);
  assert.equal(result.status,'AGENT_SCOPE_REVIEW_REQUIRED');
  assert.equal(result.publicationAuthorized,false);
  assert.equal(result.executionAuthorized,false);
});

test('an overflowing agent inventory cannot starve a current owner repair',async()=>{
  const ownerMission=row(321);let agentReads=0;
  const result=await planDispatcherGrant(fixture({
    readBlocked:async()=>[ownerMission],
    readAgentBlocked:async()=>{agentReads++;return Array.from({length:101},(_,i)=>agent(i+222));},
  }));
  assert.equal(result.status,'OWNER_GRANT_REQUIRED');
  assert.equal(result.missionId,ownerMission.id);
  assert.equal(agentReads,0);
});

test('an owner mission cannot starve the pilot or be recommended its Codex-only recipe',async(t)=>{
  if (!reviewedDispatcherRecipeIds.includes(agentRecipe)) {t.skip('pilot recipe not registered');return;}
  const ownerMission=row(321), proposal=agent();
  const result=await planDispatcherGrant(fixture({
    recipeInventory:inventory.map(row=>({...row,state:row.recipeId===agentRecipe?'repair-required':'already-applied'})),
    readBlocked:async()=>{assert.fail('must not read owner missions for a Codex-only recipe');},
    readAgentBlocked:async()=>[proposal],
    verifyAgent:c=>verifyAgentGrantCandidate(c,mockApi(agentFixture())),
  }));
  assert.equal(result.status,'AGENT_SCOPE_REVIEW_REQUIRED');
  assert.notEqual(result.missionId,ownerMission.id);
  assert.equal(result.missionId,proposal.id);
  assert.equal(result.executionAuthorized,false);
  assert.equal(result.publicationAuthorized,false);
});

test('a drifted pilot is unavailable without blocking an independently eligible owner recipe',async(t)=>{
  if (!reviewedDispatcherRecipeIds.includes(agentRecipe)) {t.skip('pilot recipe not registered');return;}
  for(const state of ['unavailable','unrecognized-source']){
    const readAgentBlocked=async()=>assert.fail('no Codex-only recipe is available');
    const drifted=inventory.map(row=>row.recipeId===agentRecipe?{...row,state}:row);
    const ownerPlan=await planDispatcherGrant(fixture({recipeInventory:drifted,readAgentBlocked}));
    assert.equal(ownerPlan.status,'OWNER_GRANT_REQUIRED');
    assert.equal(ownerPlan.recipeId,recipeId);
    assert.equal((await planDispatcherGrant(fixture({
      recipeInventory:drifted.map(row=>row.recipeId===agentRecipe?row:{...row,state:'already-applied'}),
      readAgentBlocked,
    }))).status,'AGENT_RECIPE_UNAVAILABLE');
  }
});

test('the applied pilot and applied owner recipes leave planning idle without ledger reads',async(t)=>{
  if (!reviewedDispatcherRecipeIds.includes(agentRecipe)) {t.skip('pilot recipe not registered');return;}
  let reads=0;
  const read=async()=>{reads++;return [];};
  const result=await planDispatcherGrant(fixture({
    recipeInventory:inventory.map(row=>({...row,state:'already-applied'})),
    readBlocked:read,readAgentBlocked:read,
  }));
  assert.equal(result.status,'NO_REPAIR_REQUIRED');
  assert.equal(reads,0);
});

test('a pending pilot repair with no admitted proposal is reported as missing input, not idle',async(t)=>{
  if (!reviewedDispatcherRecipeIds.includes(agentRecipe)) {t.skip('pilot recipe not registered');return;}
  let ownerReads=0;
  const result=await planDispatcherGrant(fixture({
    recipeInventory:inventory.map(row=>({...row,state:row.recipeId===agentRecipe?'repair-required':'already-applied'})),
    readBlocked:async()=>{ownerReads++;return [row()];},
    readAgentBlocked:async()=>[],
    verifyAgent:async()=>assert.fail('no proposal to verify'),
  }));
  assert.deepEqual(result,{status:'AGENT_PROPOSAL_REQUIRED',base,recipeId:agentRecipe,maximumCostMicrousd:0,
    executionAuthorized:false,publicationAuthorized:false});
  assert.equal(ownerReads,0);
  // An owner mission is never recommended the Codex-only recipe through this path.
  assert.equal(Object.hasOwn(result,'missionId'),false);
});

test('a pending pilot with an outstanding owner repair still reports the owner lane first',async(t)=>{
  if (!reviewedDispatcherRecipeIds.includes(agentRecipe)) {t.skip('pilot recipe not registered');return;}
  const result=await planDispatcherGrant(fixture({readBlocked:async()=>[],readAgentBlocked:async()=>[]}));
  assert.equal(result.status,'NO_CURRENT_MISSION');
});
