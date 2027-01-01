// Whole-mission acceptance for Digital Me. The real scheduler entry finds, claims, proves,
// publishes and reconciles one owner-granted mission, and is killed at every durable step.
// Local evidence only: PostgreSQL 16 is real and private; GitHub, its signatures, CI, the
// App key and the reviewers are stand-ins. Run from the repository root with Node 24:
//   node --import tsx/esm --test digital-me/acceptance/lifecycle.acceptance.mjs
import test,{before,after,describe} from 'node:test';
import assert from 'node:assert/strict';
import {prepareSuite,createWorld,pgBin} from './harness.mjs';
import {reviewedRepairs} from '../src/dispatcher-recipe-catalog.mjs';

const skip = pgBin ? false : 'PostgreSQL server binaries are not installed';
// The repair is the newest on the reviewed list, on this very source. Once it is merged, its
// diff is taken back out of the test source, so the scheduler still has it to do.
const repair = reviewedRepairs.at(-1);
let suite;
before(async()=>{if(!skip)suite = await prepareSuite({repair});});
after(()=>suite?.close());

const kinds = world => world.github.effects.map(effect=>effect.kind);
const ONCE = ['branch','commit','pull'];
const phase = async (world,id) => {const row = await world.mission(id);return [row.status,row.payload.dispatcher?.phase ?? null];};
async function scenario(t,body) {
  const world = await createWorld(suite);
  try {
    const {missionId} = await world.admit();
    await body(world,missionId);
    assert.equal(world.github.state.failure,undefined,'the GitHub stand-in failed');
  } finally {await world.close();}
}
const granted = body => t => scenario(t,async(world,id)=>{assert.equal((await world.grant()).length,1,'the owner grant was not issued');await body(world,id);});
/** Later scheduler runs, each after enough time for a dead worker's lease to end. */
async function laterRuns(world,id,count = 4) {
  for (let run = 0;run < count;run++) {
    if ((await phase(world,id)).join() === 'blocked,awaiting-review') return;
    await world.age(id);await world.tick();
  }
}
/** The human part, then the run that records the merge. */
async function reviewAndReconcile(world,id) {
  const {payload:{dispatcher:{pr}}} = await world.mission(id);
  const merge = world.github.reviewAndMerge(pr);
  const {routine} = await world.tick();
  assert.equal(routine.code,0,routine.log);assert.equal(routine.report.reconciliation.reconciled,1,routine.log);
  const row = await world.mission(id);
  assert.equal(row.status,'completed');assert.equal(row.payload.dispatcher.mergeSha,merge);
}

describe('Digital Me governed mission lifecycle',{concurrency:4,skip,timeout:240_000},()=>{
  test('the scheduler finds, proves, publishes and reconciles one granted mission by itself',granted(async(world,id)=>{
    const {routine,publish} = await world.tick();
    assert.equal(routine.report.eligibleMissions,1);assert.deepEqual(kinds(world),ONCE);
    assert.equal(routine.report.outcome.status,'IDLE');
    assert.deepEqual(routine.report.handoff,{publicationRequired:true,status:'PUBLICATION_APPROVAL_REQUIRED'});
    assert.equal(routine.report.handoff.publicationRequired,routine.publicationRequired);
    assert.equal(publish.report.outcome.status,'PUBLISHED',publish.log);
    // More runs before the merge change nothing outside and nothing in the ledger.
    const {version} = await world.mission(id);
    for (let run = 0;run < 2;run++) assert.equal((await world.tick()).routine.report.outcome.status,'IDLE');
    assert.equal((await world.mission(id)).version,version);
    await reviewAndReconcile(world,id);
    const {report} = (await world.tick()).routine;assert.deepEqual(kinds(world),ONCE);
    assert.equal(report.recipeInventory.find(row=>row.recipeId===repair.recipeId).state,'already-applied');
  }));

  test('with interruption recovery switched off, as production runs today, a whole mission still finishes',granted(async(world,id)=>{
    const off = {recoveryApproved:false}, routine = await world.work('routine',off);
    assert.equal(routine.publicationRequired,true,routine.log);
    assert.equal((await world.work('publish',off)).report.outcome.status,'PUBLISHED');
    assert.equal((await world.work('routine',off)).report.outcome.status,'IDLE');
    world.github.reviewAndMerge((await world.mission(id)).payload.dispatcher.pr);
    const last = await world.work('routine',off);
    assert.equal(last.report.reconciliation.reconciled,1,last.log);
    assert.equal((await world.mission(id)).status,'completed');assert.deepEqual(kinds(world),ONCE);
  }));

  test('with interruption recovery switched off, a run cut off after publishing waits for a person and repeats nothing',granted(async(world,id)=>{
    const off = {recoveryApproved:false};
    assert.equal((await world.work('routine',off)).publicationRequired,true);
    assert.equal((await world.work('publish',{...off,killAt:'awaiting-review:before'})).signal,'SIGKILL');
    assert.deepEqual(kinds(world),ONCE);
    for (let run = 0;run < 3;run++) {
      await world.age(id);
      const {code,publicationRequired,log} = await world.work('routine',off);
      assert.equal(code,0,log);assert.equal(publicationRequired,false,log);
    }
    assert.equal((await world.mission(id)).status,'reconciliation-required');assert.deepEqual(kinds(world),ONCE);
  }));

  // GitHub delivers the hourly schedule only every 3 to 11 hours.
  for (const [hours,outcome] of [[11,'PUBLISHED'],[25,null]])
    test('a scheduler run '+hours+' hours after the grant '+(outcome?'still publishes':'finds it expired and does nothing'),granted(async(world,id)=>{
      await world.admin.query(`UPDATE public.digital_me_dispatcher_grants SET expires_at=expires_at-$2::interval,
        envelope=jsonb_set(envelope,'{expiresAt}',to_jsonb(to_char((expires_at-$2::interval) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) WHERE mission_id=$1`,[id,hours+' hours']);
      const {publish} = await world.tick();
      assert.equal(publish?.report.outcome.status??null,outcome);
      assert.deepEqual(kinds(world),outcome?ONCE:[]);
    }));

  test('a mission without a grant is reported and never claimed',t=>scenario(t,async(world,id)=>{
    const {routine,publish} = await world.tick();
    assert.equal(routine.report.eligibleMissions,0);assert.equal(publish,null);
    assert.deepEqual(routine.report.handoff,{publicationRequired:false,status:'NO_ELIGIBLE_MISSION'});
    const {status,missionId,recipeId} = routine.report.grantPlan;
    assert.deepEqual({status,missionId,recipeId},{status:'OWNER_GRANT_REQUIRED',missionId:id,recipeId:repair.recipeId});
    assert.equal((await world.mission(id)).version,1);assert.deepEqual(kinds(world),[]);
  }));

  test('historical interruption recovery cannot settle a quarantined mission without the exact-source opt-in',granted(async(world,id)=>{
    const {publish} = await world.tick({killAt:'preparing:after'});
    assert.equal(publish.signal,'SIGKILL',publish.log);
    await world.age(id);
    // The existing generic lease quarantine is still authorized to mark an expired row.
    const quarantine = await world.work('routine',{recoveryApproved:false});
    assert.equal(quarantine.code,0,quarantine.log);
    assert.equal(quarantine.report.interrupted.status,'INTERRUPTION_RECOVERY_NOT_AUTHORIZED');
    const quarantined = await world.mission(id);
    assert.equal(quarantined.status,'reconciliation-required');
    assert.deepEqual(kinds(world),[]);

    // Now the stored mission is already quarantined: the new recovery path must do nothing.
    const denied = await world.work('routine',{recoveryApproved:false});
    assert.equal(denied.code,0,denied.log);
    assert.equal(denied.report.interrupted.status,'INTERRUPTION_RECOVERY_NOT_AUTHORIZED');
    assert.deepEqual(await world.mission(id),quarantined);
    assert.deepEqual(kinds(world),[]);

    const permitted = await world.work('routine',{recoveryApproved:true});
    assert.equal(permitted.code,0,permitted.log);
    assert.equal(permitted.report.interrupted.retryable,1);
    assert.deepEqual(await phase(world,id),['blocked','retryable']);
    assert.deepEqual(kinds(world),[],'routine recovery cannot publish');
  }));

  // Killed around each ledger write that records progress.
  for (const point of ['preparing:before','preparing:after','publishing:before','publishing:after','awaiting-review:before','awaiting-review:after'])
    test('a worker killed at '+point+' loses nothing and repeats nothing outside',granted(async(world,id)=>{
      const {publish} = await world.tick({killAt:point});
      assert.equal(publish.signal,'SIGKILL',publish.log);
      await laterRuns(world,id);
      assert.deepEqual(await phase(world,id),['blocked','awaiting-review'],JSON.stringify((await world.mission(id)).payload.dispatcher));
      assert.deepEqual(kinds(world),ONCE);
      await reviewAndReconcile(world,id);assert.deepEqual(kinds(world),ONCE);
    }));

  // Killed while GitHub is being asked to change something: before GitHub acted, or after it
  // acted but before the worker could learn that it did.
  const root = '/repos/GLORIFIER7/GLORIFIER';
  const requests = {'branch creation':['POST',root+'/git/refs'],'signed commit':['POST','/graphql'],'draft creation':['POST',root+'/pulls'],'publication readback':['GET',root+'/actions/runs']};
  for (const [name,[method,path]] of Object.entries(requests)) for (const when of ['before','after'])
    test('a worker killed '+when+' the '+name+' reached GitHub is recovered without a repeat',granted(async(world,id)=>{
      assert.equal((await world.work('routine')).publicationRequired,true);
      const worker = world.startWorker('publish');
      world.github.state.fault = {match:(m,p)=>m===method&&p===path,when,act:()=>worker.kill9()};
      assert.equal((await worker.done).signal,'SIGKILL');
      await laterRuns(world,id);
      assert.deepEqual(await phase(world,id),['blocked','awaiting-review'],JSON.stringify((await world.mission(id)).payload.dispatcher));
      assert.deepEqual(kinds(world),ONCE);
      await reviewAndReconcile(world,id);assert.deepEqual(kinds(world),ONCE);
    }));

  for (const point of ['merged-reconciled:before','merged-reconciled:after'])
    test('a run killed at '+point+' still ends with one merge receipt',granted(async(world,id)=>{
      await world.tick();
      world.github.reviewAndMerge((await world.mission(id)).payload.dispatcher.pr);
      assert.equal((await world.work('routine',{killAt:point})).signal,'SIGKILL');
      await world.tick();
      const {status,payload} = await world.mission(id);
      assert.equal(status,'completed');
      assert.equal(payload.dispatcher.provenance.filter(event=>event.outcome==='PROTECTED_MERGE_RECONCILED').length,1);
      assert.deepEqual(kinds(world),ONCE);
    }));

  const publicationCutAt = async (world,path,when) => {
    assert.equal((await world.work('routine')).publicationRequired,true);
    const worker = world.startWorker('publish');
    world.github.state.fault = {match:(m,p)=>m==='POST'&&p===path,when,act:()=>worker.kill9()};
    assert.equal((await worker.done).signal,'SIGKILL');
  };

  test('a branch that holds someone else\'s work stays quarantined and is never written to',granted(async(world,id)=>{
    await publicationCutAt(world,root+'/git/refs','after');
    const [{ref}] = world.github.effects, foreign = world.github.foreignCommit(ref);
    await laterRuns(world,id,2);
    assert.deepEqual(await phase(world,id),['reconciliation-required','quarantined']);
    const {version} = await world.mission(id);
    const {routine} = await world.tick();
    assert.equal(routine.report.interrupted.unresolved,1);assert.equal((await world.mission(id)).version,version);
    assert.deepEqual(kinds(world),['branch']);assert.equal(world.github.resolve(ref),foreign);
  }));

  test('an unreachable GitHub leaves a stopped mission quarantined until it can be read again',granted(async(world,id)=>{
    await publicationCutAt(world,'/graphql','after');
    await world.age(id);
    world.github.state.offline = (method,path) => path.includes('/git/matching-refs/');
    await world.tick();
    assert.deepEqual(await phase(world,id),['reconciliation-required','quarantined']);
    world.github.state.offline = null;
    await laterRuns(world,id);
    assert.deepEqual(await phase(world,id),['blocked','awaiting-review']);assert.deepEqual(kinds(world),ONCE);
  }));

  test('a revoked grant stops a half-finished publication for good',granted(async(world,id)=>{
    await publicationCutAt(world,root+'/git/refs','after');
    await world.revoke(id);await laterRuns(world,id,3);
    assert.deepEqual(await phase(world,id),['blocked','retryable']);assert.deepEqual(kinds(world),['branch']);
  }));

  test('a grant revoked while the worker is publishing stops its next outside write',granted(async(world,id)=>{
    assert.equal((await world.work('routine')).publicationRequired,true);
    world.github.state.fault = {match:(m,p)=>m==='POST'&&p==='/graphql',when:'during',act:()=>world.revoke(id)};
    const {report} = await world.work('publish');
    assert.equal(report.outcome.failed,true);assert.deepEqual(kinds(world),['branch','commit']);
    await laterRuns(world,id,3);assert.deepEqual(kinds(world),['branch','commit']);
  }));

  test('a stopped mission is retired, not replayed, once main has moved on',granted(async(world,id)=>{
    await publicationCutAt(world,'/graphql','after');
    world.github.moveMain();await laterRuns(world,id,2);
    const {status,payload} = await world.mission(id);
    assert.equal(status,'failed');assert.equal(payload.lastError,'SOURCE_SUPERSEDED');
    assert.ok(payload.dispatcher.provenance.some(event=>event.outcome==='PUBLICATION_COMMIT_ONLY'),'the leftover branch stays on record');
    assert.deepEqual(kinds(world),['branch','commit']);
  }));

  test('a mission gets two attempts and no third',granted(async(world,id)=>{
    for (let run = 0;run < 2;run++) {assert.equal((await world.tick({killAt:'preparing:after'})).publish.signal,'SIGKILL');await world.age(id);}
    const {routine,publish} = await world.tick();
    assert.equal(routine.report.interrupted.exhausted,1);assert.equal(publish,null);
    const {status,payload} = await world.mission(id);
    assert.equal(status,'failed');assert.equal(payload.lastError,'RETRY_LIMIT_REACHED');assert.equal(payload.dispatcher.attempts,2);
    assert.deepEqual(kinds(world),[]);
  }));

  test('a draft that a reviewer closes ends its mission',granted(async(world,id)=>{
    await world.tick();world.github.closePull((await world.mission(id)).payload.dispatcher.pr);
    const {routine} = await world.tick();
    assert.equal(routine.report.reconciliation.closed,1);
    const {status,payload} = await world.mission(id);
    assert.equal(status,'failed');assert.equal(payload.lastError,'DRAFT_CLOSED_UNMERGED');
    await world.tick();assert.deepEqual(kinds(world),ONCE);
  }));

  test('a draft still gets its receipt when main moved and its branch was updated before the merge',granted(async(world,id)=>{
    await world.tick();
    const {pr,head} = (await world.mission(id)).payload.dispatcher;
    world.github.moveMain();
    assert.equal((await world.tick()).routine.report.reconciliation.pending,1);
    const updated = world.github.updateBranch(pr);
    await reviewAndReconcile(world,id);
    const receipt = (await world.mission(id)).payload.dispatcher.provenance.at(-1);
    assert.equal(receipt.head,head);assert.equal(receipt.mergedHead,updated);assert.deepEqual(kinds(world),ONCE);
  }));

  test('two publication jobs at once produce one draft',granted(async(world,id)=>{
    assert.equal((await world.work('routine')).publicationRequired,true);
    const reports = (await Promise.all([world.work('publish'),world.work('publish')])).map(run=>run.report.outcome.status)
      .sort((left,right)=>left===right?0:left<right?-1:1);
    assert.equal(reports.filter(status=>status==='PUBLISHED').length,1,reports.join());
    assert.deepEqual(kinds(world),ONCE);await reviewAndReconcile(world,id);
  }));

  test('the other autopilot quarantining the lease first changes nothing',granted(async(world,id)=>{
    await publicationCutAt(world,root+'/pulls','after');
    await world.age(id);assert.equal(await world.genericLeaseRecovery(),1);
    assert.deepEqual(await phase(world,id),['reconciliation-required','publishing']);
    await laterRuns(world,id);
    assert.deepEqual(await phase(world,id),['blocked','awaiting-review']);
    await reviewAndReconcile(world,id);assert.deepEqual(kinds(world),ONCE);
  }));

  test('a ledger that goes away under a waiting query gives a classified failure, not a crash',granted(async(world,id)=>{
    const blocker = await world.admin.connect();blocker.on('error',()=>{});
    let ended;
    try {
      await blocker.query('BEGIN');await blocker.query('LOCK TABLE public.glorifier_autopilot_missions IN ACCESS EXCLUSIVE MODE');
      const worker = world.startWorker('routine');
      // Asked on another connection: inside one transaction PostgreSQL keeps showing the first list of sessions.
      const waiting = async () => (await world.admin.query("SELECT 1 FROM pg_stat_activity WHERE usename='digital_me_dispatcher_login' AND wait_event_type='Lock'")).rows.length===1;
      let seen = false;
      for (let wait = 0;wait < 100 && !(seen = await waiting());wait++) await new Promise(done=>setTimeout(done,100));
      assert.equal(seen,true,'the scheduler never waited on the ledger');
      world.crashLedger();ended = await worker.done;
    } finally {blocker.release(true);}
    assert.equal(ended.code,1);assert.match(ended.log,/"status":"DISPATCHER_RUNTIME_DENIED"/);assert.doesNotMatch(ended.log,/Unhandled/);
    world.restartLedger();
    assert.equal((await world.mission(id)).version,1);assert.equal((await world.tick()).publish.report.outcome.status,'PUBLISHED');
  }));

  test('a ledger crash in the middle of a publication loses nothing and repeats nothing',granted(async(world,id)=>{
    assert.equal((await world.work('routine')).publicationRequired,true);
    world.github.state.fault = {match:(m,p)=>m==='POST'&&p==='/graphql',when:'during',act:()=>world.crashLedger()};
    assert.equal((await world.work('publish')).code,1);
    assert.equal((await world.work('routine')).code,1);
    world.restartLedger();
    await laterRuns(world,id);
    assert.deepEqual(await phase(world,id),['blocked','awaiting-review']);
    await reviewAndReconcile(world,id);assert.deepEqual(kinds(world),ONCE);
  }));
});
