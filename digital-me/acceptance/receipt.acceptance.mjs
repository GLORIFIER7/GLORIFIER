// Who may approve a mission's pull request for its final receipt, on the real scheduler entry
// and a real private PostgreSQL 16. GitHub and both people are stand-ins: local evidence only.
//   node --import tsx/esm --test digital-me/acceptance/receipt.acceptance.mjs
import test,{before,after,describe} from 'node:test';
import assert from 'node:assert/strict';
import {prepareSuite,createWorld,pgBin} from './harness.mjs';
import {BOT,OWNER,REVIEWER} from './fake-github.mjs';
import {reviewedRepairs} from '../src/dispatcher-recipe-catalog.mjs';

const skip = pgBin ? false : 'PostgreSQL server binaries are not installed';
let suite = null;
before(async()=>{if(!skip)suite = await prepareSuite({repair:reviewedRepairs.at(-1)});});
after(()=>suite?.close());

/** One granted mission that the scheduler found and published, merged by the given people. */
const merged = (people,body) => async()=>{
  const world = await createWorld(suite);
  try {
    const {missionId} = await world.admit();
    assert.equal((await world.grant()).length,1);
    const {publish} = await world.tick();
    assert.equal(publish.report.outcome.status,'PUBLISHED',publish.log);
    const {pr} = (await world.mission(missionId)).payload.dispatcher;
    const mergeSha = world.github.reviewAndMerge(pr,people);
    await body({world,id:missionId,pr,mergeSha,reconcile:async()=>{
      const {routine} = await world.tick();assert.equal(routine.code,0,routine.log);return routine.report.reconciliation;}});
    // Whatever the receipt says, nothing outside is ever done a second time.
    assert.deepEqual(world.github.effects.map(effect=>effect.kind),['branch','commit','pull']);
    assert.equal(world.github.state.failure,undefined,'the GitHub stand-in failed');
  } finally {await world.close();}
};
const REFUSED = {reconciled:0,pending:0,rejected:1,closed:0,rejections:{MERGE_APPROVAL_NOT_PROVEN:1}};

describe('Digital Me merge receipt',{concurrency:4,skip,timeout:240_000},()=>{
  test('the reviewer approves and the Founder merges: the receipt names both',merged({approver:REVIEWER},async({world,id,mergeSha,reconcile})=>{
    assert.equal((await reconcile()).reconciled,1);
    const {status,payload} = await world.mission(id), receipt = payload.dispatcher.provenance.at(-1);
    assert.equal(status,'completed');assert.equal(payload.dispatcher.mergeSha,mergeSha);
    assert.equal(receipt.outcome,'PROTECTED_MERGE_RECONCILED');
    assert.equal(receipt.reviewerId,REVIEWER.id);assert.equal(receipt.mergedById,OWNER.id);
    assert.deepEqual(await reconcile(),{reconciled:0,pending:0,rejected:0,closed:0});
  }));
  for(const [name,people] of [['the reviewer also merges',{approver:REVIEWER,merger:REVIEWER}],['the App merges',{approver:REVIEWER,merger:BOT}],
    ['a stranger approves',{approver:{login:'stranger',id:7,type:'User'}}]]) {
    test(`${name}: no receipt, and the log says why`,merged(people,async({world,id,reconcile})=>{
      assert.deepEqual(await reconcile(),REFUSED);assert.deepEqual(await reconcile(),REFUSED);
      const {status,payload} = await world.mission(id);
      assert.equal(status,'blocked');assert.equal(payload.dispatcher.phase,'awaiting-review');
    }));
  }
  test('a receipt that was refused is written by a later run once its proof is complete',merged({approver:REVIEWER},async({world,id,pr,reconcile})=>{
    const pull = world.github.state.pulls.get(pr);
    pull.mergedBy = null;assert.deepEqual(await reconcile(),REFUSED);
    pull.mergedBy = OWNER;assert.equal((await reconcile()).reconciled,1);
    assert.equal((await world.mission(id)).status,'completed');
  }));
});
