#!/usr/bin/env node
// One repeatable run of the whole mission chain against the real server.ts:
//
//   objective -> policy -> admission -> storage -> orchestration -> tool execution -> verification
//   -> receipt -> independent review -> reconciliation -> final report
//
// It uses a private PostgreSQL that it starts and deletes itself, and local stand-ins for GitHub,
// the sign-in check and the model. Every other connection is refused. It costs nothing and proves
// local behavior only; it is not staging or production evidence.
//
//   node scripts/e2e/mission-lifecycle.mjs [--json=result.json] [--keep-logs]
//
// MISSION_E2E_DATABASE_URL uses an existing empty test database instead of starting one.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { FIXTURE_MODEL, startFixtures } from './mission-lifecycle-fixtures.mjs';
import { runCli } from '../glorifier-cli.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const option = name => process.argv.find(argument => argument.startsWith(`--${name}=`))?.slice(name.length + 3);
const work = mkdtempSync(path.join(os.tmpdir(), 'mission-e2e-'));
chmodSync(work, 0o755);
const startedAt = new Date();
const checks = [];
const cleanups = [];
const APP_ID = 1001;
const APP_SLUG = 'glorifier-e2e-fixture';
const OWNER = 'e2e-owner';
const SECOND_ADMIN = 'e2e-second-admin';

async function check(stage, name, run) {
  const started = Date.now();
  try {
    const evidence = await run();
    checks.push({ stage, name, status: 'passed', ms: Date.now() - started, ...(evidence === undefined ? {} : { evidence }) });
    console.log(`ok   ${stage}: ${name}`);
  } catch (error) {
    checks.push({ stage, name, status: 'failed', ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) });
    console.log(`FAIL ${stage}: ${name}`);
    throw error;
  }
}

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

function findPostgres() {
  const candidates = ['/usr/lib/postgresql', '/opt/homebrew/opt', '/usr/local/opt']
    .filter(existsSync)
    .flatMap(base => readdirSync(base).map(entry => path.join(base, entry, 'bin')))
    .concat(process.getuid?.() === 0 ? ['/usr/bin', '/usr/local/bin'] : (process.env.PATH ?? '').split(path.delimiter).filter(directory => path.isAbsolute(directory)))
    .filter(directory => existsSync(path.join(directory, 'initdb')) && existsSync(path.join(directory, 'postgres')));
  const newest = candidates.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  if (!newest) throw new Error('PostgreSQL is not installed here. Install it, or set MISSION_E2E_DATABASE_URL to an empty test database.');
  return newest;
}

async function startPostgres() {
  if (process.env.MISSION_E2E_DATABASE_URL) {
    const value = process.env.MISSION_E2E_DATABASE_URL;
    if (value === process.env.DATABASE_URL) throw new Error('MISSION_E2E_DATABASE_URL must not be the application database.');
    // This fixture creates schema and writes synthetic mission data. An empty
    // remote database is not an authorized test target. Reject parameters that
    // can override the connection destination before any SQL is sent.
    let url;
    try { url = new URL(value); } catch { throw new Error('Mission E2E requires a loopback PostgreSQL test database.'); }
    if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
        !['127.0.0.1', '[::1]'].includes(url.hostname) || !url.port ||
        url.search || url.hash || !/^\/[a-zA-Z0-9_]+$/.test(url.pathname)) {
      throw new Error('Mission E2E requires a loopback PostgreSQL test database.');
    }
    return value;
  }
  const bin = findPostgres();
  const data = path.join(work, 'pg');
  // PostgreSQL refuses to run as root, so a root shell hands it to the packaged account.
  const account = process.getuid?.() === 0
    ? { uid: Number(execFileSync('/usr/bin/id', ['-u', 'postgres'])), gid: Number(execFileSync('/usr/bin/id', ['-g', 'postgres'])) }
    : {};
  if (account.uid !== undefined) {
    mkdirSync(data, { mode: 0o700 });
    chownSync(data, account.uid, account.gid);
  }
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-sync', '-E', 'UTF8', '--locale=C'], { ...account, cwd: '/', stdio: 'pipe' });
  const port = await freePort();
  const server = spawn(path.join(bin, 'postgres'), ['-D', data, '-p', String(port), '-k', data, '-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off'], { ...account, cwd: '/', stdio: 'ignore' });
  cleanups.push(async () => {
    if (server.exitCode !== null) return;
    server.kill('SIGINT');
    await new Promise(resolve => server.once('exit', resolve));
  });
  const url = `postgresql://postgres@127.0.0.1:${port}/postgres`;
  await until('PostgreSQL to accept connections', async () => {
    const client = new pg.Client({ connectionString: url });
    try { await client.connect(); return true; } catch { return false; } finally { await client.end().catch(() => {}); }
  });
  return url;
}

async function until(what, condition, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
/** An unsigned token that only the sign-in emulator mode accepts. */
function testToken(uid) {
  const now = Math.floor(Date.now() / 1000);
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
    iss: 'https://securetoken.google.com/mission-e2e', aud: 'mission-e2e', auth_time: now, iat: now, exp: now + 3600,
    user_id: uid, sub: uid, ...(uid === SECOND_ADMIN ? { admin: true } : {}), firebase: { identities: {}, sign_in_provider: 'password' },
  })}.`;
}

async function main() {
  const databaseUrl = await startPostgres();
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  pool.on('error', () => {});
  cleanups.unshift(() => pool.end());
  const existing = await pool.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
  if (existing.rows[0].n > 0) throw new Error('The test database is not empty. Refusing to run against data that may matter.');

  const fixtures = await startFixtures({ appId: APP_ID, appSlug: APP_SLUG });
  cleanups.unshift(() => fixtures.close());
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const blockedLog = path.join(work, 'blocked-hosts.log');
  writeFileSync(blockedLog, '');
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  let server = null;
  let starts = 0;

  async function startServer(approvedMissionIds, { withWriter = true } = {}) {
    starts += 1;
    const log = path.join(work, `server-${starts}.log`);
    const now = Date.now();
    const env = {
      PATH: '/usr/bin:/bin', HOME: work, NODE_ENV: 'development', PORT: String(port),
      NODE_OPTIONS: `--import=${path.join(root, 'scripts/e2e/loopback-only-preload.mjs')}`,
      MISSION_E2E_FIXTURE_URL: fixtures.url, MISSION_E2E_BLOCKED_LOG: blockedLog,
      GLORIFIER_LOOPBACK_ONLY: 'true', GLORIFIER_DAEMON_ENABLED: 'false', GLORIFIER_PUBLIC_URL: base,
      DATABASE_URL: databaseUrl,
      FIREBASE_AUTH_EMULATOR_HOST: fixtures.host, FIREBASE_PROJECT_ID: 'mission-e2e', GCLOUD_PROJECT: 'mission-e2e',
      GLORIFIER_OWNER_UID: OWNER,
      GLORIFIER_INTERNAL_SERVICE_TOKEN: 'fixture-internal-'.padEnd(48, '0'),
      GLORIFIER_A2A_SIGNING_SECRET: 'fixture-signing-'.padEnd(48, '0'),
      // The free-provider policy itself: no paid route, and one local model attested for today.
      GLORIFIER_REPOSITORY_AI_FREE_ONLY: 'true', GLORIFIER_REPOSITORY_PUBLIC_CODE_EGRESS: 'true',
      GLORIFIER_MONTHLY_AI_BUDGET_USD: '0', GLORIFIER_PAID_INFERENCE_AUTHORIZED: 'false', GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS: 'false',
      GLORIFIER_REPOSITORY_PUBLIC_CONTENT_APPROVED_MISSION_IDS_JSON: JSON.stringify(approvedMissionIds),
      OLLAMA_AUTH_TOKEN: 'fixture', OLLAMA_AUTHORIZED: 'true', OLLAMA_BASE_URL: `${fixtures.url}/v1`, OLLAMA_MODEL: FIXTURE_MODEL,
      GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([{
        status: 'owner-attested', providerId: 'ollama', mode: 'local-self-hosted', evidenceUrl: 'https://ollama.com/library',
        attestedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(),
        monthlyPaidSpendLimitUsd: 0, autoTopUpEnabled: false, payAsYouGoEnabled: false, paidFallbackEnabled: false,
        monthlyInvoicingEnabled: false, billingEnabled: false, requestsPerMinute: 100, requestsPerDay: 1_000,
        maxTokensPerDay: 5_000_000, maxInputTokens: 100_000, maxOutputTokens: 4_000,
        endpointUrl: `${fixtures.url}/v1`, modelId: FIXTURE_MODEL, localExecution: true, endpointKind: 'loopback',
        cloudComputePaid: false, incrementalComputeCostUsd: 0, modelLicenseReviewed: true, networkEgress: false,
      }]),
      ...(withWriter ? {
        GLORIFIER_GITHUB_APP_ID: String(APP_ID), GLORIFIER_GITHUB_APP_INSTALLATION_ID: '2002',
        GLORIFIER_GITHUB_APP_SLUG: APP_SLUG, GLORIFIER_GITHUB_APP_PRIVATE_KEY: privateKey,
      } : {}),
    };
    const child = spawn(process.execPath, ['--import', 'tsx/esm', 'server.ts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    child.once('exit', () => writeFileSync(log, output));
    server = child;
    await until('the server to finish starting', () => {
      if (child.exitCode !== null) throw new Error(`The server stopped while starting. Log: ${log}`);
      return /readiness enabled/.test(output);
    });
  }
  async function stopServer(signal = 'SIGTERM') {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const exited = new Promise(resolve => server.once('exit', resolve));
    server.kill(signal);
    await exited;
  }
  cleanups.unshift(() => stopServer('SIGKILL'));

  let requests = 0;
  async function call(method, route, { as = OWNER, body } = {}) {
    requests += 1;
    const response = await fetch(base + route, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-real-ip': `10.20.${requests >> 8}.${requests & 255}`,
        ...(as ? { authorization: `Bearer ${testToken(as)}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json().catch(() => null);
    return { status: response.status, body: json };
  }
  const cli = async (args, as = OWNER) => {
    const output = [], errors = [];
    const exit = await runCli(args, { GLORIFIER_CLI_ORIGIN: base, GLORIFIER_CLI_TOKEN: testToken(as) },
      value => output.push(value), value => errors.push(value));
    return { exit, value: output.length ? JSON.parse(output[0]) : null, errors };
  };
  const mission = async (idempotencyKey, objective) => {
    const { status, body } = await call('POST', '/api/autopilot/missions', { body: { idempotencyKey, objective } });
    assert.equal(status, 201);
    return body.mission;
  };
  const missionState = async id => (await call('GET', `/api/autopilot/missions/${id}`)).body.mission;
  const report = async id => {
    const { status, body } = await call('GET', `/api/autopilot/missions/${id}/report`);
    assert.equal(status, 200);
    return body.report;
  };
  const stageState = (value, stage) => value.stages.find(entry => entry.stage === stage).state;
  const orchestrate = async () => {
    const { status, body } = await call('POST', '/api/system/daemon/run');
    assert.equal(status, 201);
    return body.daemon;
  };

  // --- Objective, policy, admission and storage -------------------------------------------------
  await startServer([]);
  let readOnly, change, interrupted, unwanted;
  await check('mission-admission', 'the owner queues four missions, and each one records its policy decision', async () => {
    const admitted = await cli(['plan', 'e2e-read', 'Read the repository facts and report them.']);
    assert.equal(admitted.exit, 0, 'CLI must use the real mission admission route');
    assert.equal(admitted.value.status, 201);
    assert.equal(admitted.value.result.executionStarted, false);
    readOnly = admitted.value.result.mission;
    assert.equal((await cli(['missions'], 'e2e-stranger')).exit, 1, 'CLI does not bypass owner authorization');
    change = await mission('e2e-change', 'CHANGE THE DOCUMENT: set the status to new.');
    interrupted = await mission('e2e-interrupted', 'CHANGE THE DOCUMENT: set the status to new, again.');
    unwanted = await mission('e2e-unwanted', 'This mission will not be needed.');
    for (const item of [readOnly, change, interrupted, unwanted]) {
      assert.equal(item.admission.decision, 'allow');
      assert.equal(item.admission.executionAuthorized, false);
    }
    return { policyVersion: readOnly.admission.policyVersion };
  });
  await check('policy-evaluation', 'strangers, missing sign-in and a key reused for other work are refused', async () => {
    const body = { idempotencyKey: 'e2e-read', objective: 'Something else.' };
    assert.equal((await call('POST', '/api/autopilot/missions', { as: null, body })).status, 401);
    assert.equal((await call('POST', '/api/autopilot/missions', { as: 'e2e-stranger', body })).status, 403);
    assert.equal((await call('GET', `/api/autopilot/missions/${readOnly.id}/report`, { as: 'e2e-stranger' })).status, 403);
    const reused = await call('POST', '/api/autopilot/missions', { body });
    assert.deepEqual([reused.status, reused.body.code], [409, 'IDEMPOTENCY_KEY_REUSED']);
  });
  await check('persistent-storage', 'the missions are rows in PostgreSQL with the admission in their payload', async () => {
    const { rows } = await pool.query("SELECT id, status, payload->'admission'->>'decision' AS decision FROM glorifier_autopilot_missions ORDER BY created_at");
    assert.deepEqual(rows.map(row => row.id), [readOnly.id, change.id, interrupted.id, unwanted.id]);
    assert.ok(rows.every(row => row.status === 'queued' && row.decision === 'allow'));
  });
  await check('policy-evaluation', 'nothing runs before the owner approves the exact mission', async () => {
    await orchestrate();
    assert.equal((await missionState(readOnly.id)).status, 'queued');
    assert.equal(fixtures.counts.modelCalls, 0);
  });
  await check('final-outcome', 'an unwanted mission is cancelled, with a receipt', async () => {
    assert.equal((await cli(['cancel', unwanted.id, 'Not mine.'], 'e2e-stranger')).exit, 1);
    assert.equal((await missionState(unwanted.id)).status, 'queued');
    const cancelled = await cli(['cancel', unwanted.id, 'Not needed.']);
    assert.equal(cancelled.exit, 0, 'CLI must use the real cancellation route');
    const { report: closed } = cancelled.value.result;
    assert.equal(closed.status, 'cancelled');
    assert.equal(stageState(closed, 'durable-receipt'), 'complete');
  });
  await check('policy-evaluation', 'a task on a high-risk connection waits, and the owner decides on it exactly once', async () => {
    const connection = await call('POST', '/api/connections', { body: { provider: 'fixture', displayName: 'Fixture CRM', status: 'authorized', risk: 'high', scopes: ['research'] } });
    const request = () => call('POST', '/api/agents/tasks', { body: { capability: 'research', objective: 'Summarize the fixture.', connectionId: connection.body.connection.id } });
    const taskState = async id => (await call('GET', `/api/agents/tasks/${id}`)).body.task;
    const decide = (id, decision, as) => call('POST', `/api/connections/approvals/${id}/decision`, { as, body: { decision } });

    const refused = (await request()).body;
    assert.equal(refused.status, 'awaiting_human_approval');
    assert.equal((await decide(refused.approvalId, 'approved', 'e2e-stranger')).status, 403);
    assert.equal((await decide(refused.approvalId, 'rejected')).status, 200);
    assert.equal((await taskState(refused.task.id)).status, 'failed');
    assert.equal((await decide(refused.approvalId, 'approved')).status, 409);

    const approved = (await request()).body;
    const answers = await Promise.all([decide(approved.approvalId, 'approved'), decide(approved.approvalId, 'approved')]);
    assert.equal(answers.filter(answer => answer.status === 409).length, 1, 'two taps start one run');
    const settled = await taskState(approved.task.id);
    assert.ok(['completed', 'failed'].includes(settled.status));
    assert.deepEqual((await call('GET', '/api/connections/approvals')).body.approvals, []);
    return { taskAfterApproval: settled.status, reason: settled.error ?? null };
  });
  let waitingA2A;
  await check('policy-evaluation', 'a request from another agent waits for the owner, who can refuse it', async () => {
    const ask = async objective => {
      const response = await call('POST', '/api/a2a/tasks', { as: 'e2e-stranger', body: { capability: 'research', objective } });
      assert.equal(response.status, 202);
      return response.body;
    };
    const [refused, kept] = [await ask('Refuse this.'), await ask('Run this once.')];
    assert.equal(refused.status, 'awaiting_human_approval');
    waitingA2A = kept.task.id;
    const waiting = (await call('GET', '/api/a2a/approvals')).body.tasks;
    assert.deepEqual(waiting.map(task => task.objective).sort((a, b) => a.localeCompare(b, 'en')), ['Refuse this.', 'Run this once.']);
    assert.equal((await call('GET', '/api/a2a/approvals', { as: 'e2e-stranger' })).status, 403);
    const decide = (decision, as) => call('POST', `/api/a2a/tasks/${refused.task.id}/decision`, { as, body: { decision } });
    assert.equal((await decide('approved', 'e2e-stranger')).status, 403);
    assert.equal((await decide('maybe')).status, 400);
    const answer = await decide('rejected');
    assert.equal(answer.status, 200);
    assert.equal(answer.body.task.status, 'canceled');
    assert.equal(answer.body.task.attempts, 0);
    assert.equal((await decide('approved')).status, 409);
  });
  await stopServer();

  // --- A read-only mission and a change, both to the end ----------------------------------------
  await startServer([readOnly.id], { withWriter: false });
  await check('agent-orchestration', 'an approved read-only mission is planned, executed and verified', async () => {
    await orchestrate();
    const done = await missionState(readOnly.id);
    assert.equal(done.status, 'completed', done.lastError);
    assert.equal(done.verificationState, 'verified');
    assert.ok(done.executionTrace.specialists.length > 0);
    assert.equal(done.executionTrace.stepAuthorizations.length, done.steps.length);
    assert.ok(done.steps.every(step => step.verification.sourceSha256 === step.verification.executionSha256));
    return { steps: done.steps.map(step => step.capability), modelCalls: fixtures.counts.modelCalls };
  });
  await stopServer();
  await startServer([change.id]);
  await check('tool-execution', 'an approved change makes one branch, one file update and one draft pull request', async () => {
    await orchestrate();
    const done = await missionState(change.id);
    assert.equal(done.status, 'completed', done.lastError);
    assert.deepEqual(done.steps.map(step => step.capability), ['github.create_branch', 'github.read_file', 'github.update_file', 'github.create_pull_request']);
    assert.equal(fixtures.pulls.length, 1);
    assert.equal(fixtures.pulls[0].draft, true);
    assert.match(fixtures.branches.get(fixtures.pulls[0].head.ref).files[fixtures.document], /status: new/);
    assert.match(fixtures.mainFiles[fixtures.document], /status: old/, 'main is never changed');
    return { branchCreations: fixtures.counts.branchCreations, fileUpdates: fixtures.counts.fileUpdates, pullRequests: fixtures.counts.pullRequests };
  });
  let finished;
  await check('durable-receipt', 'the finished change has one receipt in an intact provenance chain', async () => {
    finished = await report(change.id);
    assert.equal(finished.receipt.matchesRecord, true);
    assert.deepEqual(finished.outstanding, ['independent-review']);
    const chain = (await call('GET', '/api/governance/provenance/verify')).body.verification;
    assert.equal(chain.ok, true);
    assert.equal(chain.checked, 4, 'the refused request, the cancelled mission and the two finished missions');
    return { sequence: finished.receipt.sequence, eventHash: finished.receipt.eventHash };
  });
  await check('independent-review', 'the owner cannot review their own mission; a second administrator can', async () => {
    const body = { decision: 'accepted', reportSha256: finished.reportSha256, note: 'Fixture review.' };
    assert.equal((await call('POST', `/api/autopilot/missions/${change.id}/review`, { body })).status, 409);
    assert.equal((await call('POST', `/api/autopilot/missions/${change.id}/review`, { as: SECOND_ADMIN, body: { ...body, reportSha256: '0'.repeat(64) } })).status, 409);
    const accepted = await call('POST', `/api/autopilot/missions/${change.id}/review`, { as: SECOND_ADMIN, body });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.report.endToEndComplete, true);
    assert.deepEqual(accepted.body.report.outstanding, []);
  });
  await stopServer();

  // --- A crash in the middle of a write ---------------------------------------------------------
  await startServer([interrupted.id]);
  const branchesBefore = fixtures.counts.branchCreations;
  await check('reconciliation', 'the server is killed after GitHub made the branch but before it heard back', async () => {
    const held = fixtures.holdNextBranchCreation();
    const cycle = call('POST', '/api/system/daemon/run').catch(() => null);
    await held;
    await stopServer('SIGKILL');
    await cycle;
    const { rows } = await pool.query('SELECT status, payload FROM glorifier_autopilot_missions WHERE id = $1', [interrupted.id]);
    assert.equal(rows[0].status, 'executing');
    assert.equal(rows[0].payload.steps[0].status, 'running');
    assert.equal(fixtures.counts.branchCreations, branchesBefore + 1);
  });
  // The lease runs for ten minutes. Moving it into the past stands in for that wait.
  await pool.query(
    `UPDATE glorifier_autopilot_missions
     SET lease_expires_at = NOW() - INTERVAL '1 minute',
         payload = jsonb_set(payload, '{leaseExpiresAt}', to_jsonb((NOW() - INTERVAL '1 minute')::text))
     WHERE id = $1`, [interrupted.id]);
  await startServer([interrupted.id]);
  await check('reconciliation', 'after the restart the write is neither repeated nor reported as done', async () => {
    await orchestrate();
    const state = await missionState(interrupted.id);
    assert.equal(state.status, 'reconciliation-required');
    assert.equal(state.steps[0].status, 'reconciliation-required');
    assert.equal(fixtures.counts.branchCreations, branchesBefore + 1);
    const open = await report(interrupted.id);
    assert.equal(open.final, false);
    assert.equal(stageState(open, 'reconciliation'), 'missing');
    assert.equal(open.receipt, null);
  });
  await check('reconciliation', 'the owner settles the step with a reference, and nothing is called verified', async () => {
    const cancelled = await call('POST', `/api/autopilot/missions/${interrupted.id}/cancel`, { body: { reason: 'Stopped after the crash.' } });
    assert.equal(cancelled.body.settled, false, 'a write with an unknown effect is not a clean cancellation');
    const settled = await call('POST', `/api/autopilot/missions/${interrupted.id}/reconcile`, { body: { decisions: [{
      stepId: 'branch', outcome: 'effect-confirmed', evidenceRef: 'fixture: the branch exists', note: 'Read back by hand.',
    }] } });
    assert.equal(settled.status, 200);
    assert.equal(settled.body.report.status, 'cancelled');
    assert.notEqual(settled.body.report.verificationState, 'verified');
    assert.equal(stageState(settled.body.report, 'reconciliation'), 'complete');
    assert.equal(stageState(settled.body.report, 'durable-receipt'), 'complete');
    assert.equal(settled.body.report.endToEndComplete, false);
  });

  await check('policy-evaluation', 'a request outlives the restarts, and an approval without an open model does not use it up', async () => {
    const waiting = async () => (await call('GET', '/api/a2a/approvals')).body.tasks.map(task => task.id);
    assert.deepEqual(await waiting(), [waitingA2A]);
    const answer = await call('POST', `/api/a2a/tasks/${waitingA2A}/decision`, { body: { decision: 'approved' } });
    assert.equal(answer.status, 503);
    assert.match(answer.body.error, /nothing was run\. The request still waits/);
    assert.deepEqual(await waiting(), [waitingA2A]);
    const { rows } = await pool.query("SELECT payload->>'decision' AS decision FROM glorifier_provenance_events WHERE external_ref LIKE 'a2a-task:%'");
    assert.deepEqual(rows.map(row => row.decision), ['rejected'], 'only the decision that was carried out is recorded');
  });
  await check('final-outcome', 'whoever asked can still read their request after a restart, in the state that is stored now', async () => {
    const read = as => call('GET', `/api/a2a/tasks/${waitingA2A}`, { as });
    const listed = async as => (await call('GET', '/api/a2a/tasks', { as })).body.tasks.map(task => [task.objective, task.status]);
    assert.equal((await read('e2e-stranger')).body.task?.status, 'queued');
    assert.deepEqual(await listed('e2e-stranger'), [['Run this once.', 'queued'], ['Refuse this.', 'canceled']]);
    // Another process, or the recovery of requests that a crash cut off, writes to the database only.
    await pool.query("UPDATE a2a_tasks SET status = 'blocked' WHERE id = $1", [waitingA2A]);
    assert.equal((await read('e2e-stranger')).body.task.status, 'blocked');
    assert.deepEqual(await listed('e2e-stranger'), [['Run this once.', 'blocked'], ['Refuse this.', 'canceled']]);
    assert.equal((await read('e2e-other')).status, 404);
    assert.deepEqual(await listed('e2e-other'), []);
  });
  let evidence;
  await check('durable-receipt', 'evidence is recorded and linked by the owner, and nobody else can read it', async () => {
    const graphRoute = '/api/governance/evidence-graph';
    assert.deepEqual((await call('GET', graphRoute)).body.graph, { nodes: [], edges: [], truncated: false });
    const add = async (type, payload) => (await call('POST', `${graphRoute}/nodes`, { body: { type, payload, ref: change.id } })).body.node;
    const [seen, decided] = [await add('observation', { report: finished.reportSha256 }), await add('decision', { accepted: true })];
    const link = to => call('POST', `${graphRoute}/edges`, { body: { from: seen.id, to } });
    assert.equal((await link('ev-unknown')).status, 400);
    assert.equal((await link(decided.id)).status, 201);
    evidence = (await call('GET', graphRoute)).body.graph;
    assert.deepEqual(evidence, { nodes: [seen, decided], edges: [{ from: seen.id, to: decided.id, relation: 'supports' }], truncated: false });
    assert.equal((await call('GET', graphRoute, { as: null })).status, 401);
    assert.equal((await call('GET', graphRoute, { as: 'e2e-stranger' })).status, 403);
  });
  await stopServer();

  // --- Everything survives another restart ------------------------------------------------------
  await startServer([]);
  await check('final-outcome', 'after another restart every report and receipt reads the same', async () => {
    const cliReport = await cli(['report', change.id]);
    assert.equal(cliReport.exit, 0);
    assert.equal(cliReport.value.status, 200);
    const again = cliReport.value.result.report;
    assert.equal(again.reportSha256, finished.reportSha256);
    assert.equal(again.endToEndComplete, true);
    assert.equal(again.receipt.eventHash, finished.receipt.eventHash);
    const chain = (await call('GET', '/api/governance/provenance/verify')).body.verification;
    assert.equal(chain.ok, true);
    assert.equal(chain.checked, 8, 'a receipt for each of the four closed missions, the refused request, two evidence nodes and their link');
    assert.deepEqual((await call('GET', '/api/governance/evidence-graph')).body.graph, evidence, 'the evidence graph outlives the server');
    const { rows } = await pool.query('SELECT status, count(*)::int AS n FROM glorifier_autopilot_missions WHERE requester = $1 GROUP BY status ORDER BY status', [OWNER]);
    assert.deepEqual(rows, [{ status: 'cancelled', n: 2 }, { status: 'completed', n: 2 }]);
    return { chainEntries: chain.checked };
  });
  await stopServer();
  return {
    fixtureCalls: fixtures.counts,
    refusedOutsideHosts: [...new Set(readFileSync(blockedLog, 'utf8').split('\n').filter(Boolean))].sort((a, b) => a.localeCompare(b, 'en')),
    serverStarts: starts,
    postgresVersion: (await pool.query('SHOW server_version')).rows[0].server_version,
  };
}

let failure = null;
let details = {};
try {
  details = await main();
} catch (error) {
  failure = error;
}
for (const cleanup of cleanups) await Promise.resolve().then(cleanup).catch(error => console.warn('cleanup:', error.message));

const git = (...parameters) => {
  const run = spawnSync('/usr/bin/git', parameters, { cwd: root, encoding: 'utf8' });
  return run.status === 0 ? run.stdout.trim() : null;
};
const result = {
  schemaVersion: 1,
  test: 'mission-lifecycle',
  evidenceClass: 'local-simulated',
  provesNothingAbout: ['staging', 'production', 'real GitHub responses', 'real model quality', 'Digital Me publication'],
  commit: git('rev-parse', 'HEAD'),
  worktreeClean: git('status', '--porcelain') === '',
  startedAt: startedAt.toISOString(),
  durationMs: Date.now() - startedAt.getTime(),
  status: failure ? 'failed' : 'passed',
  additionalSpendUsd: 0,
  nodeVersion: process.version,
  ...details,
  checks,
};
if (option('json')) writeFileSync(path.resolve(option('json')), `${JSON.stringify(result, null, 2)}\n`);
if (failure || process.argv.includes('--keep-logs')) console.log(`Server logs: ${work}`);
else rmSync(work, { recursive: true, force: true });
if (failure) {
  console.error(failure);
  process.exit(1);
}
console.log(`All ${checks.length} checks passed in ${Math.round(result.durationMs / 1000)} s (${result.evidenceClass}).`);
