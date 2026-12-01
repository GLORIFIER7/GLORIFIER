import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { planDispatcherGrant } from '../src/dispatcher-grant-plan.mjs';
const base = 'a'.repeat(40), repo = 'GLORIFIER7/GLORIFIER', owner = 'github:32674233';
const recipeId = 'dispatcher-receipt-limit';
const inventory = [{recipeId:'admission-sqlstate-classification',state:'already-applied'},{recipeId,state:'repair-required'}];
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
test('request is tied to one current source mission and one reviewed recipe, not execution or publication authority',async()=>{
  const valid=row(125);const r=await planDispatcherGrant(fixture({readBlocked:async()=>[row(124,'b'.repeat(40)),valid,row(126)]}));
  assert.deepEqual(r,{status:'OWNER_GRANT_REQUIRED',missionId:valid.id,base,recipeId,maximumCostMicrousd:0,executionAuthorized:false,publicationAuthorized:false});
});
test('admission-only repair is not recommended because the owner template cannot issue that recipe',async()=>{
  const readBlocked=async()=>{throw Error('unexpected ledger read');};
  const admissionOnly=[{recipeId:'admission-sqlstate-classification',state:'repair-required'},{recipeId,state:'already-applied'}];
  assert.equal((await planDispatcherGrant(fixture({recipeInventory:admissionOnly,readBlocked}))).status,'OWNER_GRANT_UNAVAILABLE');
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
