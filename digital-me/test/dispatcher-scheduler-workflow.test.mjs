import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const workflow=readFileSync(new URL('../../.github/workflows/digital-me-dispatcher-scheduler.yml',import.meta.url),'utf8');
const entry=readFileSync(new URL('../src/dispatcher-scheduler-entry.mjs',import.meta.url),'utf8');
const grant=readFileSync(new URL('../../docs/operations/ISSUE-471-dispatcher-grant-owner.sql',import.meta.url),'utf8');
const count=(text,needle)=>text.split(needle).length-1;
function block(text,header,next){
  const lines=text.split('\n');const indices=lines.map((line,i)=>line===header?i:-1).filter(i=>i>=0);
  assert.equal(indices.length,1,header);const start=indices[0];const end=lines.findIndex((line,i)=>i>start&&next.test(line));
  return lines.slice(start,end<0?undefined:end).join('\n');
}
function contract(text){
  const schedule=block(text,'  schedule:',/^ {0,2}\S/);
  assert.deepEqual(text.match(/^\s*-\s*cron\s*:[^\n]*$/gm)?.map(x=>x.trim()),["- cron: '22 * * * *'"]);
  assert.equal(schedule.trim(),"schedule:\n    - cron: '22 * * * *'");
  const job=block(text,'  dispatcher:',/^ {0,2}\S/);
  const publish=block(text,'  publish:',/^ {0,2}\S/);
  for(const anchor of ["github.ref == 'refs/heads/main'","github.run_attempt == 1","vars.DIGITAL_ME_DISPATCHER_ENABLED == 'true'","vars.DIGITAL_ME_DISPATCHER_FREE_TIER_CONFIRMED == 'true'",'timeout-minutes: 15','persist-credentials: false','needs: ruleset-attestation','DIGITAL_ME_DISPATCHER_MODE: routine','id: tick',
    'publication_required: ${{ steps.tick.outputs.publication_required }}'])assert.equal(count(job,anchor),1,anchor);
  // The routine tick never runs in the signing environment and never receives the App key.
  assert.doesNotMatch(job,/environment:|DIGITAL_ME_APP_PRIVATE_KEY|DIGITAL_ME_DISPATCHER_MODE: publish/);
  for(const anchor of ["github.ref == 'refs/heads/main'","github.run_attempt == 1",'environment: digital-me-publish','timeout-minutes: 15','persist-credentials: false',
    'needs: [dispatcher, publication-attestation]',"needs.dispatcher.outputs.publication_required == 'true'",'DIGITAL_ME_DISPATCHER_MODE: publish','secrets.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY'])assert.equal(count(publish,anchor),1,anchor);
  assert.doesNotMatch(publish,/DIGITAL_ME_DISPATCHER_MODE: routine/);
  for(const anchor of ['cancel-in-progress: false','permissions: {}'])assert.ok(text.includes(anchor),anchor);
  assert.doesNotMatch(text,/pull_request_target|contents: write|pull-requests: write|administration: write/);
  const verify=block(job,'      - name: Verify existing and new dispatcher contracts without secrets',/^ {6}- /);
  const tick=block(job,'      - name: Run bounded governed mission tick',/^ {6}- /);
  assert.ok(job.indexOf(verify)<job.indexOf(tick));
  assert.equal(count(verify,'node --test digital-me/test/*.test.mjs'),1);
  for(const anchor of ['secrets.DIGITAL_ME_DISPATCHER_DATABASE_URL','node --import tsx/esm digital-me/src/dispatcher-scheduler-entry.mjs']){
    assert.equal(count(tick,anchor),1,anchor);assert.equal(count(text,anchor),2,anchor);
  }
  assert.equal(count(tick,'needs.ruleset-attestation.outputs.attestation'),1);assert.equal(count(text,'needs.ruleset-attestation.outputs.attestation'),1);
  const publishVerify=block(publish,'      - name: Verify existing and new dispatcher contracts without secrets',/^ {6}- /);
  const publishTick=block(publish,'      - name: Run bounded governed publication tick',/^ {6}- /);
  assert.ok(publish.indexOf(publishVerify)<publish.indexOf(publishTick));
  assert.doesNotMatch(text,/secrets[.]DIGITAL_ME_APP_PRIVATE_KEY\b/);
  assert.equal(count(publishTick,'secrets.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY'),1);assert.equal(count(text,'secrets.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY'),1);
  const attestation=block(text,'  ruleset-attestation:',/^ {0,2}\S/);
  assert.equal(count(attestation,'secrets.DIGITAL_ME_RULESET_ATTEST_TOKEN'),1);assert.equal(count(text,'secrets.DIGITAL_ME_RULESET_ATTEST_TOKEN'),2);
  assert.doesNotMatch(job+publish,/DIGITAL_ME_RULESET_ATTEST_TOKEN/);
  assert.doesNotMatch(attestation,/DIGITAL_ME_APP_PRIVATE_KEY|DIGITAL_ME_DISPATCHER_DATABASE_URL/);
}
test('native workflow is opt-in, bounded, main-only and separates credentials',()=>contract(workflow));
test('missing or duplicate schedule is denied',()=>{
  assert.throws(()=>contract(workflow.replace("    - cron: '22 * * * *'\n",'')));
  assert.throws(()=>contract(workflow.replace("    - cron: '22 * * * *'","    - cron: '22 * * * *'\n    - cron: '0 * * * *'")));
});
test('duplicate or misplaced runtime secrets are denied',()=>{
  const line=workflow.split('\n').find(l=>l.includes('secrets.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY'));assert.ok(line);
  assert.throws(()=>contract(workflow.replace(line,line+'\n'+line)));
  assert.throws(()=>contract(workflow.replace('secrets.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY','secrets.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY || secrets.DIGITAL_ME_APP_PRIVATE_KEY')));
  assert.throws(()=>contract(workflow.replace(line,'').replace('      - name: Verify existing and new dispatcher contracts without secrets','      - name: Verify existing and new dispatcher contracts without secrets\n        env:\n'+line)));
});
test('entry uses scoped store and grant reader, never self-issues grants',()=>{for(const anchor of ['WorkerAutopilotMissionStore','initializeDispatcher()','createDispatcherAuthorization','allowAll:false','public.read_digital_me_dispatcher_grant','verifyDispatcherCandidate','createGithubEvidence','quarantineExpired','withDispatcherApp','rejectUnauthorized:true','createAttestedReadApi'])assert.ok(entry.includes(anchor),anchor);assert.doesNotMatch(entry,/INSERT\s+INTO|UPDATE\s+public\.digital_me_dispatcher_grants|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]0/);});
test('inventory does not cast malformed stored objectives',()=>assert.doesNotMatch(entry,/\(payload->>'objective'\)::jsonb/));
test('owner grant safely decodes the string objective, including explicit JSON null head',()=>{
  assert.match(grant,/CASE\s+WHEN\s+pg_input_is_valid\(payload->>'objective',\s*'jsonb'\)/);
  assert.match(grant,/objective->'target'->'headSha' = 'null'::jsonb/);
  assert.doesNotMatch(grant,/payload->'objective'->/);
});
function assertCodexExpiryRecovery(source) {
  const tick = source.indexOf('const result=await runSchedulerTick({');
  assert.ok(tick >= 0, 'missing scheduler tick');
  const start = source.indexOf('\n    recoverExpired:async()=>{', tick);
  assert.ok(start >= 0, 'missing expiry recovery callback');
  const end = source.indexOf('\n    withCheckout,prepare:prepareDispatcherCandidate,', start);
  assert.ok(end > start, 'missing expiry recovery boundary');
  const recovery = source.slice(start, end);
  assert.ok(recovery.includes("payload->'dispatcher' ? 'codexScope'") && recovery.includes("status='executing'"));
}
test('expiry recovery ignores an earlier unrelated checkout anchor', () => {
  assertCodexExpiryRecovery('// withCheckout,prepare\n' + entry);
  assert.throws(() => assertCodexExpiryRecovery(entry.replace('\n    recoverExpired:async()=>{', '\n    omitted:async()=>{')));
  assert.throws(() => assertCodexExpiryRecovery(entry.replace('\n    withCheckout,prepare:prepareDispatcherCandidate,', '\n    omittedCheckout,')));
  const missingScope = entry.replace(/(recoverExpired:async[^\n]+)payload->'dispatcher' \? 'codexScope'/, '$1FALSE');
  assert.notEqual(missingScope, entry);
  assert.throws(() => assertCodexExpiryRecovery(missingScope));
});
test('historic merge inventory is scoped and runs without a current grant before normal dispatch',()=>{
  const selection=entry.slice(entry.indexOf('const {rows:awaiting}='),entry.indexOf('const reconciliation='));
  assert.ok(selection.includes("status='blocked'")&&selection.includes("payload->'dispatcher'->>'phase'='awaiting-review'")&&selection.includes('requester=$1')&&selection.includes('lease_owner IS NULL')&&selection.includes('lease_expires_at IS NULL')&&selection.includes('LIMIT 101'));
  assert.doesNotMatch(selection,/read_digital_me_dispatcher_grant|base_sha/);
  const legacyFence = selection.indexOf("AND NOT (payload->'dispatcher' ? 'codexScope')");
  assert.ok(legacyFence >= 0 && legacyFence < selection.indexOf('LIMIT 101'));
  assert.ok(selection.includes("AND payload->>'title'='GitHub fix #471'"));
  assert.doesNotMatch(selection,/OR payload->'dispatcher' \? 'codexScope'/);
  assertCodexExpiryRecovery(entry);
  assert.ok(entry.indexOf('const reconciliation=await reconcileMergedMissions')<entry.indexOf('const result=await runSchedulerTick'));
  assert.ok(entry.includes('readMerge:evidence.readMergedReceipt')&&entry.includes('eligibleMissions:eligible.length,reconciliation,...result'));
});
test('execution and historical reconciliation select only the source-reviewed recipe catalog',()=>{
  const selection=entry.slice(entry.indexOf('const {rows:awaiting}='),entry.indexOf('const reconciliation='));
  assert.ok(selection.includes("(payload->'dispatcher'->>'recipeId') = ANY($2::text[])"));
  assert.ok(selection.includes('[owner,reviewedDispatcherRecipeIds]'));
  const admission=entry.slice(entry.indexOf('const {rows:eligible}='),entry.indexOf('const store='));
  assert.ok(admission.includes("(public.read_digital_me_dispatcher_grant(id,$2)->>'recipeId') = ANY($3::text[])"));
  assert.ok(admission.includes('[owner,base,reviewedDispatcherRecipeIds]'));
  assert.ok(entry.includes('inspectDispatcherRecipes(root,base)'));
});
test('advisory grant inventory supplies PostgreSQL with a complete mission-ID pattern', () => {
  const start = entry.indexOf('const blockedForReview=async(agentOnly)');
  const end = entry.indexOf('return rows.map(row=>row.payload)', start);
  assert.ok(start >= 0 && end > start);
  const query = entry.slice(start, end);
  assert.match(query, /id ~ '\^mission-coding-\[a-f0-9\]\{64\}\$'\s+AND status='blocked'/);
  assert.doesNotMatch(query, /process\.exitCode|await main\(/);
});

test('agent claims require explicit Codex scope; the advisory inventory never issues a grant', () => {
  const start = entry.indexOf('const blockedForReview=async(agentOnly)');
  const preflight = entry.slice(0, start);
  const advisory = entry.slice(start);
  assert.ok(start > 0);
  assert.ok(preflight.includes("public.read_digital_me_dispatcher_grant(id,$2) ? 'codexScope'"));
  assert.ok(preflight.includes("verifyCodexPublication:scope=>verifyCodexStandingProposal(scope,manifest,api)"));
  assert.ok(advisory.includes("CASE WHEN $3::boolean THEN payload->>'title' ~ '^GitHub proposal #[1-9][0-9]{0,15}$'\n          ELSE payload->>'title'='GitHub fix #471' END"));
  assert.ok(advisory.includes('AND public.read_digital_me_dispatcher_grant(id,$2) IS NULL'));
  assert.ok(advisory.includes('readAgentBlocked:()=>blockedForReview(true)'));
  assert.ok(advisory.includes('verifyAgent:candidate=>verifyAgentGrantCandidate(candidate,api)'));
  assert.doesNotMatch(advisory, /(?:INSERT INTO|UPDATE public\.|withDispatcherApp\()/);
});

test('a stale signed checkout is reported before opening the scheduler ledger or changing state',()=>{
 const startup=entry.indexOf('if(!await checkSchedulerStartup({sourceSha:base,readMain:evidence.readMain}))');
 const ledger=entry.indexOf('const options=config(db)');
 assert.ok(startup>=0&&startup<ledger&&ledger<entry.indexOf('await ledger.initializeDispatcher()'));
 const gate=entry.slice(startup,ledger);
 assert.match(gate,/status:'STALE_SIGNED_MAIN',executionStarted:false,fullyVerified:false/);
 assert.match(gate,/process\.exitCode=1;return/);
 assert.ok(entry.includes('store,readMain:evidence.readMain,getAuthorization'));
});

test('stale owner missions are invalidated through the scoped ledger, never by rebinding a grant',()=>{
  const start=entry.indexOf('const staleMissions=await read('),end=entry.indexOf('const {rows:eligible}');
  assert.ok(start>0&&end>start,'stale invalidation runs before the eligible inventory');
  const block=entry.slice(start,end);
  for(const anchor of ["status='blocked'","payload->>'title'='GitHub fix #471'",'lease_owner IS NULL','LIMIT 100','store:ledger','createAncestry(api)','sourceSha:base'])
    assert.ok(block.includes(anchor),anchor);
  assert.doesNotMatch(block,/digital_me_dispatcher_grants|read_digital_me_dispatcher_grant|UPDATE|INSERT|DELETE/);
  // A full page or a failed read is reported, never fatal to the tick.
  assert.doesNotMatch(block,/requireThat|LIMIT 101/);
  const statement=block.slice(0,block.indexOf(';\n')+1);
  assert.match(statement,/\.catch\(\(\)=>\(\{status:'STALE_INVALIDATION_INCOMPLETE'\}\)\);$/);
  assert.ok(entry.includes('reviewRemediation,staleMissions,interrupted}'));
});

test('a push to main also starts a tick, because GitHub drops most cron events here',()=>{
  const trigger=block(workflow,'  push:',/^ {0,2}\S/);
  assert.equal(trigger.trim(),'push:\n    branches: [main]');
  assert.doesNotMatch(workflow,/workflow_run|pull_request/);
  for(const job of ['  ruleset-attestation:','  dispatcher:','  publish:'])assert.equal(count(block(workflow,job,/^ {0,2}\S/),"github.event_name == 'push')"),1,job);
  assert.match(entry,/import \{schedulerTriggerAllowed\} from '\.\/dispatcher-scheduler-trigger\.mjs';/);
  assert.match(entry,/requireThat\(schedulerTriggerAllowed\(env\)\);/);
  assert.doesNotMatch(entry,/env\.GITHUB_EVENT_NAME==='schedule'\|\|/);
});

test('the routine tick runs without the App key and asks for the signing job only when a granted mission waits',()=>{
  assert.match(entry,/import \{resolveSchedulerMode,publicationHandoff,publicationOutput\} from '\.\/dispatcher-scheduler-mode\.mjs';/);
  assert.match(entry,/const mode=resolveSchedulerMode\(env,pem\);/);
  assert.match(entry,/if\(mode==='routine'\)return \[\];/);
  assert.match(entry,/publish:async\(candidate,fence\)=>\{requireThat\(mode==='publish'\);/);
  assert.match(entry,/const handoffInput=\{mode,eligibleMissions:eligible\.length,failed:result\.outcome\?\.failed!==false\};/);
  assert.match(entry,/const handoff=publicationHandoff\(handoffInput\);/);
  assert.match(entry,/appendFileSync\(env\.GITHUB_OUTPUT,publicationOutput\(handoffInput\)\)/);
  assert.ok(entry.includes('grantPlan,handoff,eligibleMissions:eligible.length'));
  assert.ok(entry.indexOf('const mode=resolveSchedulerMode(env,pem)')<entry.indexOf('const options=config(db)'));
});

test('a publication approval wait never blocks routine ticks, and publication gets a fresh ruleset attestation after approval',()=>{
  // No workflow-level group: a run waiting for approval must not hold routine ticks.
  assert.doesNotMatch(workflow.slice(0,workflow.indexOf('\njobs:')),/concurrency:/);
  const routine=block(workflow,'  dispatcher:',/^ {0,2}\S/);
  const approval=block(workflow,'  publication-approval:',/^ {0,2}\S/);
  const fresh=block(workflow,'  publication-attestation:',/^ {0,2}\S/);
  const publish=block(workflow,'  publish:',/^ {0,2}\S/);
  assert.equal(count(routine,'group: glorifier-digital-me-dispatcher-scheduler'),1);
  assert.equal(count(publish,'group: glorifier-digital-me-dispatcher-publication'),1);
  for(const job of [routine,publish])assert.equal(count(job,'cancel-in-progress: false'),1);
  // The approval gate holds no secret, no checkout and no concurrency slot.
  assert.equal(count(approval,'environment: digital-me-publication-approval'),1);
  assert.equal(count(approval,'needs: dispatcher'),1);
  assert.equal(count(approval,"needs.dispatcher.outputs.publication_required == 'true'"),1);
  assert.doesNotMatch(approval,/secrets\.|concurrency:|actions\/checkout|permissions:\s*\n\s+\w/);
  assert.match(approval,/permissions: \{\}/);
  // The fresh attestation runs after approval with the isolated attestation credential only.
  assert.equal(count(fresh,'needs: [dispatcher, publication-gate]'),1);
  assert.equal(count(fresh,'environment: digital-me-ruleset-attest'),1);
  assert.equal(count(fresh,'secrets.DIGITAL_ME_RULESET_ATTEST_TOKEN'),1);
  assert.doesNotMatch(fresh,/DIGITAL_ME_APP_PRIVATE_KEY|DIGITAL_ME_DISPATCHER_DATABASE_URL/);
  assert.equal(count(workflow,'secrets.DIGITAL_ME_RULESET_ATTEST_TOKEN'),2);
  // Publication uses only the post-approval attestation.
  assert.equal(count(publish,'needs: [dispatcher, publication-attestation]'),1);
  assert.equal(count(publish,'needs.publication-attestation.outputs.attestation'),1);
  assert.doesNotMatch(publish,/needs\.ruleset-attestation/);
  assert.doesNotMatch(publish,/DIGITAL_ME_RULESET_ATTEST_TOKEN/);
});

test('publication waits on a fail-closed check of the approval gate, run without any secret',()=>{
  const approval=block(workflow,'  publication-approval:',/^ {0,2}\S/);
  const gate=block(workflow,'  publication-gate:',/^ {0,2}\S/);
  const fresh=block(workflow,'  publication-attestation:',/^ {0,2}\S/);
  assert.equal(count(gate,'needs: [dispatcher, publication-approval]'),1);
  assert.equal(count(gate,"needs.dispatcher.outputs.publication_required == 'true'"),1);
  assert.equal(count(gate,'node digital-me/src/publication-gate-entry.mjs'),1);
  assert.equal(count(gate,"needs.publication-approval.result == 'success'"),1);
  assert.equal(count(gate,'GITHUB_TOKEN: ${{ github.token }}'),1);
  assert.match(gate,/permissions:\n      actions: read\n      contents: read\n/);
  assert.doesNotMatch(gate,/secrets\.|environment:|concurrency:|write/);
  assert.equal(count(fresh,'needs: [dispatcher, publication-gate]'),1);
  assert.ok(workflow.indexOf(approval)<workflow.indexOf(gate)&&workflow.indexOf(gate)<workflow.indexOf(fresh));
  // Nothing but the gate check feeds the fresh attestation, so the key job is transitively gated.
  assert.doesNotMatch(fresh,/needs: \[dispatcher, publication-approval\]/);
  assert.equal(count(workflow,'needs: [dispatcher, publication-approval]'),1);
});

test('new interruption recovery is not activated by the existing production workflow',()=>{
  assert.doesNotMatch(workflow,/DIGITAL_ME_INTERRUPTION_RECOVERY_APPROVED_SOURCE_SHA/);
  assert.match(entry,/const interrupted=await runApprovedInterruptionRecovery\(\{sourceSha:base,approvedSourceSha:env\.DIGITAL_ME_INTERRUPTION_RECOVERY_APPROVED_SOURCE_SHA\},async\(\)=>\{[\s\S]*return read\(/);
});
