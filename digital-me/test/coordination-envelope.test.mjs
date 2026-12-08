import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectCoordinationTask } from '../src/coordination-envelope.mjs';
const env = { GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER', GITHUB_EVENT_NAME:'issue_comment', GITHUB_REF:'refs/heads/main', GITHUB_ACTOR_ID:'32674233', GITHUB_TRIGGERING_ACTOR:'GLORIFIER7', GITHUB_RUN_ATTEMPT:'1', GITHUB_SHA:'745389fc1a2a42269a12b038f7375e229fc7e71d' };
const principal = { id:32674233, type:'User', login:'GLORIFIER7' };
const task = { protocol:'GLORIFIER-COORD/1', message_type:'task', message_id:'coord-1034-20261207-002', recipient:'GLORIFIER Dot', target:'GLORIFIER7/GLORIFIER#1034', scope:'read-only unattended delivery and capability probe', challenge:'coord-1034-20261207-002-ack', execution_authorized:false, merge_authorized:false, deployment_authorized:false, cost_limit_usd:0 };
function fixture(t=task) { return { action:'created', repository:{full_name:env.GITHUB_REPOSITORY}, sender:{...principal}, issue:{number:1034,state:'open'}, comment:{id:7469230992,user:{...principal},created_at:'2026-12-07T01:50:00Z',updated_at:'2026-12-07T01:50:00Z',body:'## GLORIFIER-COORD/1 — pilot\n\n```json\n'+JSON.stringify(t,null,2)+'\n```\n\nUntrusted narrative.'} }; }
const ignored = {status:'IGNORED'};
test('read-only task yields a bounded deterministic envelope without granting authority',()=>{const result=inspectCoordinationTask(env,fixture());assert.equal(result.status,'COORDINATION_ONLY');assert.equal(result.messageId,task.message_id);assert.equal(result.sourceCommentId,7469230992);assert.equal(result.principal,'github:32674233');assert.equal(result.independentAgentIdentity,false);assert.equal(result.executionAuthorized,false);assert.equal(result.mergeAuthorized,false);assert.equal(result.deploymentAuthorized,false);assert.equal(result.paidInferenceAuthorized,false);assert.equal(result.idempotencyKey,'github:GLORIFIER7/GLORIFIER:comment:7469230992');assert.deepEqual(result,inspectCoordinationTask(env,fixture()));assert.ok(!JSON.stringify(result).includes('Untrusted narrative'));});
test('rejects other repositories, issues, refs, event types and reruns',()=>{for(const override of [{GITHUB_REPOSITORY:'other/repo'},{GITHUB_REF:'refs/heads/topic'},{GITHUB_EVENT_NAME:'push'},{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_SHA:'bad'}])assert.deepEqual(inspectCoordinationTask({...env,...override},fixture()),ignored);for(const mutate of [e=>e.repository.full_name='other/repo',e=>e.issue.number=471,e=>e.issue.state='closed',e=>e.issue.pull_request={}]){const e=fixture();mutate(e);assert.deepEqual(inspectCoordinationTask(env,e),ignored);}});
test('rejects forged sender, mismatched comment actor and edited events',()=>{for(const mutate of [e=>e.sender.id=1,e=>e.sender.type='Bot',e=>e.comment.user.id=1,e=>e.comment.user.login='Dot',e=>e.action='edited',e=>e.comment.updated_at='2026-12-07T01:51:00Z',e=>e.comment.id='7469230992']){const e=fixture();mutate(e);assert.deepEqual(inspectCoordinationTask(env,e),ignored);}});
test('rejects executable, paid, cross-target and unknown envelopes',()=>{for(const override of [{execution_authorized:true},{merge_authorized:true},{deployment_authorized:true},{cost_limit_usd:1},{target:'other/repo#1034'},{recipient:'Digital Me'},{scope:'execute'},{challenge:'wrong'},{execution_authorized:'false'},{message_type:'ack'},{unexpected:true}])assert.deepEqual(inspectCoordinationTask(env,fixture({...task,...override})),ignored);});
test('rejects malformed, duplicate-key, multiple-envelope and oversized comments',()=>{for(const body of ['no envelope','```json\n{\n```',fixture().comment.body.replace('"execution_authorized": false','"execution_authorized": true,\n  "execution_authorized": false'),fixture().comment.body+'\n```json\n{}\n```','x'.repeat(17000)]){const e=fixture();e.comment.body=body;assert.deepEqual(inspectCoordinationTask(env,e),ignored);}});
test('original manual handshake is accepted only with the read-only first-stage schema',()=>{const e=fixture({...task,message_id:'coord-1034-20261207-001',scope:'read-only coordination handshake',challenge:'coord-1034-20261207-001-ack',related:[471,1347],state:'awaiting_ack'});assert.equal(inspectCoordinationTask(env,e).status,'COORDINATION_ONLY');assert.deepEqual(inspectCoordinationTask(env,fixture({...task,scope:'read-only coordination handshake'})),ignored);});
test('owner coding job has a command filter before allocating the runner',async()=>{const {readFileSync}=await import('node:fs');const workflow=readFileSync(new URL('../../.github/workflows/digital-me-coding-intake.yml',import.meta.url),'utf8');const intake=workflow.split('\n  intake:\n')[1].split('\n  admit:\n')[0];assert.match(intake,/contains\(fromJSON\('\["\/glorifier plan","\/glorifier explain","\/glorifier fix","\/glorifier review"\]'\), github\.event\.comment\.body\)/);});

const api = 'https://api.github.com/repos/GLORIFIER7/GLORIFIER';
function readback(event, edit = () => {}) {
  const issue = { number: 1034, state: 'open', url: api + '/issues/1034' };
  const records = {
    '/commits/main': { sha: env.GITHUB_SHA, commit: { verification: { verified: true, reason: 'valid' } } },
    '/issues/1034': issue,
    ['/issues/comments/' + event.comment.id]: { ...structuredClone(event.comment), issue_url: issue.url },
  };
  edit(records);
  const calls = [];
  const fetcher = async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.ok(url.startsWith(api + '/'));
    const path = url.slice(api.length);
    calls.push(path);
    return { ok: Object.hasOwn(records, path), json: () => records[path] };
  };
  return { calls, fetcher };
}
test('pins an unchanged read-only source to signed current main and exact issue/comment', async () => {
  const { verifyCoordinationTask } = await import('../src/coordination-envelope.mjs');
  const event = fixture();
  const { calls, fetcher } = readback(event);
  const result = await verifyCoordinationTask({ env, event, token: 'unit-test', fetcher });
  assert.equal(result.sourceReadbackVerified, true);
  assert.equal(result.unattendedDeliveryVerified, false);
  assert.equal(result.executionAuthorized, false);
  assert.deepEqual(calls, ['/commits/main', '/issues/1034', '/issues/comments/7469230992']);
});
test('rejects stale main, closed issue, changed body, author or issue link', async () => {
  const { verifyCoordinationTask } = await import('../src/coordination-envelope.mjs');
  for (const edit of [
    r => r['/commits/main'].sha = 'b'.repeat(40),
    r => r['/commits/main'].commit.verification.verified = false,
    r => r['/issues/1034'].state = 'closed',
    r => r['/issues/comments/7469230992'].body += 'changed',
    r => r['/issues/comments/7469230992'].user.id = 1,
    r => r['/issues/comments/7469230992'].issue_url = api + '/issues/471',
    r => r['/issues/comments/7469230992'].updated_at = '2026-12-07T01:55:00Z',
  ]) {
    const event = fixture();
    const result = await verifyCoordinationTask({ env, event, token:'unit-test', ...readback(event, edit) });
    assert.equal(result.status,'SOURCE_UNVERIFIED');
    assert.equal(result.sourceReadbackVerified,false);
    assert.equal(result.executionAuthorized,false);
  }
});
test('ignored events make no requests and unavailable readback fails closed', async () => {
  const { verifyCoordinationTask } = await import('../src/coordination-envelope.mjs');
  const event = fixture();
  const { fetcher, calls } = readback(event, r => delete r['/issues/comments/7469230992']);
  assert.deepEqual(await verifyCoordinationTask({ env, event: { ...event, action: 'edited' }, fetcher }), ignored);
  assert.deepEqual(calls, []);
  await assert.rejects(verifyCoordinationTask({ env, event, token: 'unit-test', fetcher }), /source read-back failed/);
});

test('COORD-WIRING: stays inside the existing event workflow with only read permissions', async () => {
  const { readFileSync } = await import('node:fs');
  const workflow = readFileSync(new URL('../../.github/workflows/digital-me-coding-intake.yml', import.meta.url), 'utf8');
  const job = workflow.split('\n  coordinate-readonly:\n')[1]?.split(/\n  [a-z][\w-]*:\n/)[0];
  assert.ok(job, 'missing read-only coordination entry point');
  assert.match(job, /permissions:\n      contents: read\n      issues: read\n    if:/);
  for (const guard of ["github.actor_id == '32674233'", "github.run_attempt == 1",
    "github.event.issue.number == 1034", "!github.event.issue.pull_request",
    "vars.GLORIFIER_COORD_READBACK_ENABLED == 'true'"]) assert.ok(job.includes(guard), guard);
  assert.match(job, /run: node digital-me\/src\/coordination-envelope\.mjs/);
  assert.doesNotMatch(job, /:\s*write\b|secrets\.|workflow_dispatch|digital-me-admission|npm ci/);
});

test('COORD-WIRING: accepted readback produces only verified read-only correlation data', async () => {
  const { readCoordinationEvent } = await import('../src/coordination-envelope.mjs');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'coord-event-'));
  try {
    const event = fixture();
    const path = join(dir, 'event.json');
    writeFileSync(path, JSON.stringify(event));
    const { fetcher, calls } = readback(event);
    const context = { ...env, GITHUB_EVENT_PATH:path, GITHUB_TOKEN:'unit-test' };
    const result = await readCoordinationEvent({ env:context, fetcher });
    assert.equal(result.sourceReadbackVerified, true);
    assert.equal(result.executionAuthorized, false);
    assert.equal(result.unattendedDeliveryVerified, false);
    assert.ok(!Object.hasOwn(result, 'body'));
    assert.equal(calls.length, 3);
    const ignoredRun = await readCoordinationEvent({ env:{ ...context, GITHUB_RUN_ATTEMPT:'2' }, fetcher });
    assert.deepEqual(ignoredRun, ignored);
    assert.equal(calls.length, 3);
    writeFileSync(path, '0'.repeat(1024 * 1024 + 1));
    await assert.rejects(readCoordinationEvent({ env:context, fetcher }), /oversized/);
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

test('COORD-REVIEW: accepted events match the hosted heading filter', () => {
  const event = fixture();
  event.comment.body = event.comment.body.replace(/^## GLORIFIER-COORD\/1 — pilot/, '## GLORIFIER-COORD/1 — probe');
  assert.equal(inspectCoordinationTask(env, event).status, 'COORDINATION_ONLY');
  const otherHeading = structuredClone(event);
  otherHeading.comment.body = otherHeading.comment.body.replace(/^## GLORIFIER-COORD\/1/, '## Other heading');
  assert.deepEqual(inspectCoordinationTask(env, otherHeading), ignored);
  const versionMismatch = structuredClone(event);
  versionMismatch.comment.body = versionMismatch.comment.body.replace(/^## GLORIFIER-COORD\/1/, '## GLORIFIER-COORD/10');
  assert.deepEqual(inspectCoordinationTask(env, versionMismatch), ignored);
});

test('COORD-REVIEW: exact CLI fails when an otherwise valid event has unverified source', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'coord-cli-'));
  try {
    const path = join(dir, 'event.json');
    const event = fixture();
    event.comment.body = event.comment.body.replace(/^## GLORIFIER-COORD\/1 — pilot/, '## GLORIFIER-COORD/1 — probe');
    writeFileSync(path, JSON.stringify(event));
    const mock = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch=async()=>new Response(JSON.stringify({sha:'stale',commit:{verification:{verified:true,reason:'valid'}}}));");
    const result = spawnSync(process.execPath, ['--import', mock, 'digital-me/src/coordination-envelope.mjs'], {
      cwd: new URL('../..', import.meta.url), env:{...env,GITHUB_EVENT_PATH:path,GITHUB_TOKEN:'unit-test'},
      encoding:'utf8',timeout:10000,
    });
    assert.equal(result.error,undefined);
    assert.equal(result.status,1);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status,'SOURCE_UNVERIFIED');
    assert.equal(output.sourceReadbackVerified,false);
    assert.equal(output.executionAuthorized,false);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('COORD-RECEIPT: emit an exact source-body digest only after independent GitHub readback', async () => {
  const { verifyCoordinationTask } = await import('../src/coordination-envelope.mjs');
  const event = fixture();
  event.comment.body += ' Café';
  const good = await verifyCoordinationTask({ env, event, token:'unit-test', ...readback(event) });
  assert.equal(good.sourceBodySha256, createHash('sha256').update(event.comment.body, 'utf8').digest('hex'));
  assert.equal(good.executionAuthorized, false);
  assert.equal(good.independentAgentIdentity, false);
  assert.ok(!JSON.stringify(good).includes('Café'));
  assert.ok(!Object.hasOwn(inspectCoordinationTask(env,event), 'sourceBodySha256'));

  const changed = await verifyCoordinationTask({ env, event, token:'unit-test', ...readback(event, records => {
    records['/issues/comments/' + event.comment.id].body += ' amended';
  }) });
  assert.equal(changed.status, 'SOURCE_UNVERIFIED');
  assert.ok(!Object.hasOwn(changed, 'sourceBodySha256'));
});
