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
  for(const anchor of ["github.ref == 'refs/heads/main'","github.run_attempt == 1","vars.DIGITAL_ME_DISPATCHER_ENABLED == 'true'","vars.DIGITAL_ME_DISPATCHER_FREE_TIER_CONFIRMED == 'true'",'environment: digital-me-publish','timeout-minutes: 15','persist-credentials: false','needs: ruleset-attestation'])assert.equal(count(job,anchor),1,anchor);
  for(const anchor of ['cancel-in-progress: false','permissions: {}'])assert.ok(text.includes(anchor),anchor);
  assert.doesNotMatch(text,/pull_request_target|contents: write|pull-requests: write|administration: write/);
  const verify=block(job,'      - name: Verify existing and new dispatcher contracts without secrets',/^ {6}- /);
  const tick=block(job,'      - name: Run bounded governed mission tick',/^ {6}- /);
  assert.ok(job.indexOf(verify)<job.indexOf(tick));
  assert.equal(count(verify,'node --test digital-me/test/*.test.mjs'),1);
  for(const anchor of ['secrets.DIGITAL_ME_APP_PRIVATE_KEY','secrets.DIGITAL_ME_DISPATCHER_DATABASE_URL','needs.ruleset-attestation.outputs.attestation','node --import tsx/esm digital-me/src/dispatcher-scheduler-entry.mjs']){
    assert.equal(count(tick,anchor),1,anchor);assert.equal(count(text,anchor),1,anchor);
  }
  const attestation=block(text,'  ruleset-attestation:',/^ {0,2}\S/);
  assert.equal(count(attestation,'secrets.DIGITAL_ME_RULESET_ATTEST_TOKEN'),1);assert.equal(count(text,'secrets.DIGITAL_ME_RULESET_ATTEST_TOKEN'),1);
  assert.doesNotMatch(job,/DIGITAL_ME_RULESET_ATTEST_TOKEN/);
  assert.doesNotMatch(attestation,/DIGITAL_ME_APP_PRIVATE_KEY|DIGITAL_ME_DISPATCHER_DATABASE_URL/);
}
test('native workflow is opt-in, bounded, main-only and separates credentials',()=>contract(workflow));
test('missing or duplicate schedule is denied',()=>{
  assert.throws(()=>contract(workflow.replace("    - cron: '22 * * * *'\n",'')));
  assert.throws(()=>contract(workflow.replace("    - cron: '22 * * * *'","    - cron: '22 * * * *'\n    - cron: '0 * * * *'")));
});
test('duplicate or misplaced runtime secrets are denied',()=>{
  const line=workflow.split('\n').find(l=>l.includes('secrets.DIGITAL_ME_APP_PRIVATE_KEY'));assert.ok(line);
  assert.throws(()=>contract(workflow.replace(line,line+'\n'+line)));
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
  assert.ok(entry.includes('reviewRemediation,staleMissions}'));
});

test('a successful CI run for a push to main also starts a tick, because GitHub drops most cron events here',()=>{
  const trigger=block(workflow,'  workflow_run:',/^ {0,2}\S/);
  assert.equal(trigger.trim(),"workflow_run:\n    workflows: ['GLORIFIER CI']\n    types: [completed]\n    branches: [main]");
  const gate="(github.event_name == 'workflow_run' && github.event.workflow_run.event == 'push' &&\n"+
    "        github.event.workflow_run.head_branch == 'main' && github.event.workflow_run.conclusion == 'success' &&\n"+
    "        github.event.workflow_run.head_repository.full_name == 'GLORIFIER7/GLORIFIER')";
  for(const job of ['  ruleset-attestation:','  dispatcher:'])assert.equal(count(block(workflow,job,/^ {0,2}\S/),gate),1,job);
  assert.match(entry,/import \{schedulerTriggerAllowed\} from '\.\/dispatcher-scheduler-trigger\.mjs';/);
  assert.match(entry,/requireThat\(schedulerTriggerAllowed\(env,\(\)=>JSON\.parse\(readFileSync\(env\.GITHUB_EVENT_PATH,'utf8'\)\)\)\);/);
  assert.doesNotMatch(entry,/env\.GITHUB_EVENT_NAME==='schedule'\|\|/);
});
