import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { runInNewContext } from 'node:vm';
import { normalizeBrokerPolicyContext } from '../src/lib/ai/broker-policy-context.mjs';
import * as completion from '../src/lib/ai/completion.ts';
import { apiError, requireObject, unexpectedError } from '../src/lib/api-failure.ts';
import { connectionRequiresHumanApproval, isConnectionAuthorizationCurrent, matchesAgentTaskApprovalScope } from '../src/lib/connection-approval.ts';
import { isIndependentComputeFallbackAllowed, normalizeSavedModelPreference } from '../src/lib/ai/model-selection.ts';
import { readPublicRepairList } from '../src/lib/ai/public-repair-list.ts';
import { parseResearchJsonObject } from '../src/lib/linear-string.ts';
import { dataStatusFigures } from '../src/lib/screen-results.ts';
import { REPOSITORY, buildQueue, renderIssue } from './repair-queue.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** Call the real AI routes of server.ts with scripted provider answers; nothing leaves the process. */
function aiRoutes(answers, reserveAiRequest = async () => true, onDispatch = () => {}, standing = {}) {
  const server = read('../server.ts');
  const section = (start, end) => {
    const from = server.indexOf(start);
    const to = server.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `server.ts must contain ${start}`);
    return server.slice(from, to + end.length);
  };
  const source = [
    ...[
      'function incompleteExecutionFields(',
      'function settledExecutionDiagnostics(',
      'function unavailableOrIncompleteLabel(',
      'function sendModelJson(',
      'function clawbackPrompt(',
      'async function standingGeminiRun(',
      'async function runModelExecution(',
      'async function runIntelligenceModel(',
      'async function runAgentTask(',
      'async function handlePatentAttorneyScientistRequest(',
      'async function handleComplianceScientistRequest(',
    ].map((start) => section(start, '\n}\n')),
    section("app.post('/api/ai/patent-attorney-scientist'", ');\n'),
    section("app.post('/api/ai/compliance-scientist'", ');\n'),
    ...[
      "app.get('/api/runtime-verification'",
      "app.post('/api/ai/work-247-gpt/toggle'",
      "app.post('/api/ai/work-247-gpt/trigger'",
      "app.post('/api/ai/role'",
      "app.post('/api/ai/broker-chat'",
      "app.post('/api/ai/evaluate-offer'",
      "app.post('/api/ai/audit-footprint'",
      "app.post('/api/ai/generate-clawback'",
      "app.post('/api/ai/collaborate-gpt-fix'",
      "app.post('/api/ai/work-together-gpt'",
      "app.post('/api/ai/collaborate'",
      "app.post('/api/compute/task'",
      "app.post('/api/agents/tasks'",
      "app.post('/api/connections/approvals/:approvalId/decision'",
    ].map((start) => section(start, '\n});\n')),
  ].join('\n');
  const routes = new Map();
  const register = (path, ...handlers) => routes.set(path, handlers.at(-1));
  const errors = [];
  runInNewContext(stripTypeScriptTypes(source), {
    ...completion,
    connectionRequiresHumanApproval,
    isConnectionAuthorizationCurrent,
    matchesAgentTaskApprovalScope,
    app: { get: register, post: register },
    console: { error: (...entry) => errors.push(entry), warn() {} },
    apiError,
    requireObject,
    unexpectedError: (...answer) => {
      errors.push(answer.at(-1));
      return unexpectedError(...answer);
    },
    process: { env: standing.runtime?.env ?? {} },
    parseResearchJsonObject,
    isIndependentComputeFallbackAllowed,
    normalizeBrokerPolicyContext,
    normalizeSavedModelPreference,
    requestsAiProbe: () => standing.runtime?.probeAi ?? true,
    ...standing.runtime?.dependencies,
    requireAuthenticationForAiProbe: null,
    reserveAiRequest,
    requireOwner: null,
    gpt247State: { enabled: false, cyclesCompleted: 0 },
    randomUUID,
    aiOrchestrator: { collaborate: async (_messages, ids) => ids.map((id) => answers[id]).filter(Boolean) },
    isInternalServiceRequest: (req) => req.internal === true,
    isStandingGeminiRequest: (mission, body) => mission === standing.mission && isDeepStrictEqual(body, standing.body),
    planStandingGeminiMission: async (mission) => standing.plan(mission),
    isOwner: (auth) => auth?.owner === true,
    resolveAgentTaskRequester: (uid, requester, mayOverride) => mayOverride ? requester : uid || null,
    createAgentTask: standing.createAgentTask ?? (async (task) => ({ id: 'task', ...task })),
    requireAgentTaskUpdate: async (_id, patch) => patch,
    updateAgentTask: async (_id, patch) => patch,
    withAgentTaskHeartbeat: (_id, run) => run(),
    agentTaskInferencePatch: ({ text }) => ({ status: 'completed', result: { artifact: text } }),
    ...standing.approvals,
    executeComputeTask: async () => answers.compute ?? { status: 'failed', error: 'no compute resource' },
    executeThroughProviderRegistry: async ({ requiredProvider = 'openai' }) => {
      onDispatch(requiredProvider);
      const result = { errors: [], providerStatuses: {} };
      const answer = answers[requiredProvider];
      if (!answer) return { ...result, provider: 'none', executionOutcome: 'not-dispatched' };
      const { incomplete, ...response } = { ...answer, provider: requiredProvider };
      return {
        ...result,
        provider: requiredProvider,
        ...(incomplete
          ? { executionOutcome: 'incomplete', partialResponse: response }
          : { executionOutcome: 'completed', response }),
      };
    },
  }, { contextCodeGeneration: { strings: false, wasm: false } });

  return async (path, body = {}, internal = false, auth = { uid: 'customer' }) => {
    const result = { status: 200, body: undefined };
    const response = {
      status(code) { result.status = code; return response; },
      json(data) { result.body = JSON.parse(JSON.stringify(data)); return response; },
    };
    await routes.get(path)({ body, internal, auth, params: { approvalId: 'approval' }, query: {} }, response);
    assert.deepEqual(errors, [], path);
    return result;
  };
}

/** Run the real supervisor against a local backend and return its first cycle result. */
async function firstSupervisorCycle(t, failingPaths, overrides = {}, extraEnv = {}) {
  const fixtureToken = 'fixture-only-internal-service-token-not-a-secret';
  const successfulBodies = {
    '/api/health': { ok: true },
    '/api/sync/global': { ok: true, status: 'synchronized', manifest: { id: 'fixture' } },
    '/api/agents/tasks': { ok: true, task: { status: 'completed' } },
    '/api/ai/work-together-gpt': { success: true, gptContribution: 'fixture output' },
    '/api/ai/specialist-council': { result: { specialistCount: 1, findings: [{ output: 'fixture output' }] } },
  };
  const backend = createServer((request, response) => {
    if (request.url === '/api/sync/global' && request.headers['x-glorifier-internal-token'] !== fixtureToken) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false }));
      return;
    }
    const failing = failingPaths.includes(request.url);
    const { status, body } = overrides[request.url] ?? {
      status: failing ? 503 : 200,
      body: failing ? { error: 'No verified AI provider response is currently available.' } : successfulBodies[request.url],
    };
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const supervisor = spawn(process.execPath, [fileURLToPath(new URL('./permanent-orchestrator.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, GLORIFIER_APP_HEALTH_URL: `http://127.0.0.1:${backend.address().port}/api/health`, GLORIFIER_INTERNAL_SERVICE_TOKEN: fixtureToken, ...extraEnv },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => {
    supervisor.kill('SIGKILL');
    backend.closeAllConnections();
    backend.close();
  });
  for await (const line of createInterface({ input: supervisor.stdout })) {
    const entry = JSON.parse(line);
    if (/^AUTONOMOUS_CYCLE_(?!START)/.test(entry.event)) return entry;
  }
  throw new Error('the supervisor exited before finishing a cycle');
}

test('work-together UI labels provider requests and reports agreement as unmeasured', () => {
  const studio = read('../src/components/WorkTogetherWithGptStudio.tsx');

  assert.match(studio, /OpenAI provider request/);
  assert.match(studio, /Google Gemini provider request/);
  assert.match(studio, /agreement NOT MEASURED/i);
  assert.match(studio, /cryptographic review NOT VERIFIED/i);

  for (const unsupportedLabel of [
    /OpenAI GPT-4o/,
    /Google Gemini 3\.8 Flash/,
    /Dual-Consensus/,
    /Cryptographic Cross-Audit/,
    /JOINT CO-AUTHORED ARTIFACT/i,
    /INDIVIDUAL MODEL CONTRIBUTIONS/i,
    /Dual-Model Cross-Validation Enclave/,
    /co-signed by GPT-4o/i,
  ]) {
    assert.doesNotMatch(studio, unsupportedLabel, 'unsupported static collaboration label remains visible');
  }
});

test('work-together backend requires separate provider responses and does not claim consensus or joint authorship', () => {
  const server = read('../server.ts');
  const start = server.indexOf("app.post('/api/ai/work-together-gpt'");
  const boundary = '\n// =========================================================================\n// 24/7 Standing Continuous Co-Working Autopilot Engine';
  const end = server.indexOf(boundary, start);
  assert.ok(start >= 0 && end > start, 'work-together route must end before the 24/7 engine section');
  const route = server.slice(start, end);

  assert.match(route, /requiredProvider: 'openai'/);
  assert.match(route, /requiredProvider: 'gemini'/);
  assert.match(route, /consensusScore: null/);
  assert.match(route, /consensusStatus: 'NOT MEASURED — provider agreement has not been independently tested'/);
  assert.match(route, /actual returned model/);
  assert.match(route, /No agreement or verification is asserted unless both providers actually responded/);
  assert.match(route, /Provider Collaboration Output/);
  assert.doesNotMatch(route, /Joint Co-Authored Artifact/);
});

test('quota is reserved once per dispatch, after validation, and a refusal stops both providers', async () => {
  let attempts = 0;
  const dispatched = [];
  const call = aiRoutes({}, async (_req, res) => {
    attempts++;
    res.status(402).json({ error: 'quota exhausted' });
    return false;
  }, (provider) => dispatched.push(provider));
  for (const [path, body, status] of [
    ['/api/ai/work-247-gpt/toggle', { enabled: true }, 501],
    ['/api/ai/work-247-gpt/toggle', { enabled: false }, 200],
    ['/api/ai/work-247-gpt/trigger', {}, 501],
    ['/api/ai/role', { role: 'invalid' }, 400],
    ['/api/ai/broker-chat', { message: '  ' }, 400],
    ['/api/ai/collaborate', {}, 400],
    ['/api/compute/task', { objective: '' }, 400],
  ]) {
    assert.equal((await call(path, body)).status, status, path);
    assert.equal(attempts, 0, path);
  }
  for (const [path, body] of [
    ['/api/ai/role', { role: 'compliance-scientist' }],
    ['/api/ai/broker-chat', { message: 'hello' }],
    ['/api/ai/collaborate', { messages: [{ role: 'user', content: 'hello' }] }],
    ['/api/compute/task', { objective: 'test' }],
    ['/api/ai/collaborate-gpt-fix', {}],
    ['/api/ai/work-together-gpt', {}],
  ]) {
    const before = attempts;
    assert.equal((await call(path, body)).status, 402, path);
    assert.equal(attempts - before, 1, path);
  }
  assert.deepEqual(dispatched, []);
  const ready = aiRoutes({}, async () => { attempts++; return true; }, (provider) => dispatched.push(provider));
  const before = attempts;
  await ready('/api/ai/work-together-gpt');
  assert.equal(attempts - before, 1);
  assert.deepEqual(dispatched.sort(), ['gemini', 'openai']);
});

test('only a claimed approval can use the original customer quota, never the approver’s', async () => {
  const owner = { uid: 'approver', owner: true };
  const path = '/api/connections/approvals/:approvalId/decision';
  const body = {
    capability: 'synthesis', objective: 'fixture', connectionId: 'high',
    requester: 'human-owner', approvalQuota: { kind: 'owner' }, input: { approvalQuota: { kind: 'owner' } },
  };
  for (const scenario of ['exhausted', 'unavailable', 'accepted', 'rejected', 'legacy', 'mismatch', 'stale', 'owner', 'internal', 'wrong-scope', 'revoked-before-decision', 'expired-before-decision', 'revoked-after-reserve']) {
    const events = [];
    let task, approval;
    let connection = { status: 'authorized', risk: 'high', expiresAt: null, requiresHumanApproval: true };
    const patch = async (_id, changes) => (task = { ...task, ...changes });
    const call = aiRoutes({ openai: { text: 'ok', model: 'fixture' } }, async () => {
      throw new Error('must not reserve against the approver or at intake');
    }, () => events.push('dispatch'), { approvals: {
      getConnection: async () => connection,
      createAgentTask: async input => (task = { id: 'task', status: 'queued', ...input }),
      getAgentTask: async () => task,
      requireAgentTaskUpdate: patch,
      updateAgentTask: patch,
      requestConnectionApproval: async (connectionId, requestedBy, action, scope, relatedTaskId) =>
        (approval = { id: 'approval', connectionId, requestedBy, action, scope, relatedTaskId }),
      getConnectionApproval: async () => approval,
      decideConnectionApproval: async () => approval,
      claimApprovedAgentTask: async expected => {
        if (scenario === 'stale' || expected !== task || task.status !== 'awaiting-approval') return false;
        task = { ...task, status: 'running' };
        return true;
      },
      reserveCustomerAiRequest: async uid => {
        assert.equal(task.status, 'running');
        events.push('reserve:' + uid);
        if (scenario === 'revoked-after-reserve') connection = { ...connection, status: 'revoked' };
        if (scenario === 'exhausted' || scenario === 'unavailable') {
          return { ok: false, status: scenario === 'exhausted' ? 402 : 503, error: scenario };
        }
        return { ok: true };
      },
    } });
    const submitter = scenario === 'owner' ? owner : scenario === 'internal' ? null : { uid: 'customer' };
    assert.equal((await call('/api/agents/tasks', body, scenario === 'internal', submitter)).status, 202);
    assert.deepEqual(events, []);
    if (scenario === 'legacy') delete task.approvalQuota;
    if (scenario === 'mismatch') task.approvalQuota = { kind: 'customer', uid: 'other' };
    if (scenario === 'wrong-scope') approval.scope = ['different-capability'];
    if (scenario === 'revoked-before-decision') connection = { ...connection, status: 'revoked' };
    if (scenario === 'expired-before-decision') connection = { ...connection, expiresAt: '2000-01-01T00:00:00.000Z' };
    const decide = () => call(path, { decision: scenario === 'rejected' ? 'rejected' : 'approved' }, false, owner);
    if (scenario === 'accepted') {
      const both = await Promise.all([decide(), decide()]);
      assert.deepEqual(both.map(x => x.status).sort(), [200, 409]);
      assert.deepEqual(events, ['reserve:customer', 'dispatch']);
    } else {
      const result = await decide();
      if (scenario === 'unavailable' || scenario === 'exhausted') {
        assert.equal(result.status, scenario === 'exhausted' ? 402 : 503);
        assert.equal(task.status, 'failed');
        assert.deepEqual(events, ['reserve:customer']);
      } else if (scenario === 'revoked-after-reserve') {
        assert.equal(result.status, 409);
        assert.equal(task.status, 'failed');
        assert.equal(result.body.executionStarted, false);
        assert.deepEqual(events, ['reserve:customer']);
      } else if (scenario === 'owner' || scenario === 'internal') {
        assert.equal(result.status, 200);
        assert.deepEqual(events, ['dispatch']);
      } else {
        assert.equal(result.status, scenario === 'rejected' ? 200 : 409);
        assert.deepEqual(events, []);
      }
    }
  }
});

test('a standing job set to free Gemini never reaches another provider', async () => {
  const jobs = [
    ['agent-runtime', '/api/agents/tasks', { capability: 'synthesis', objective: 'fixture' }],
    ['gpt-coworking', '/api/ai/work-together-gpt', { taskPrompt: 'fixture' }],
  ];
  const openai = { model: 'gpt-asked', text: 'a paid answer' };
  for (const [mission, path, body] of jobs) {
    const dispatched = [];
    let plans = 0;
    const routes = (plan, more) => aiRoutes({ openai }, undefined, (provider) => dispatched.push(provider), {
      mission, body, plan: (asked) => { assert.equal(asked, mission); plans++; return plan(); }, ...more,
    });
    const ask = (plan, more) => routes(() => plan, more)(path, { ...body }, true);

    const nextRunAt = '2026-12-26T12:00:00.000Z';
    assert.deepEqual(await ask({ status: 'not-due', nextRunAt }), { status: 200, body: { ok: true, status: 'not-due', nextRunAt } }, path);
    const blocked = await ask({ status: 'blocked', reason: 'the reason' });
    assert.equal(blocked.status, 503, path);
    assert.match(blocked.body.error, /the reason/, path);
    const uncounted = await routes(() => { throw new Error('database unavailable'); })(path, body, true);
    assert.equal(uncounted.status, 503, path);

    let runs = 0;
    const ready = (response) => ({ status: 'ready', run: async () => { runs++; return { errors: ['gemini: refused'], response, provider: 'gemini' }; } });
    const answered = await ask(ready({ provider: 'gemini', model: 'free-model', text: 'a free answer' }));
    assert.equal(answered.status, 200, path);
    assert.match(JSON.stringify(answered.body), /a free answer/, path);
    assert.equal((await ask(ready(undefined))).status, 503, path);
    assert.equal(runs, 2, path);
    if (mission === 'agent-runtime') {
      const unsaved = await ask(ready(undefined), { createAgentTask: async () => { throw new Error('database unavailable'); } });
      assert.equal(unsaved.status, 503, path);
      assert.equal(runs, 2, 'a task that is not stored must not use up the free request');
    }
    assert.deepEqual(dispatched, [], path);

    // A customer with the same text, and the orchestrator with another one, are answered as before.
    const planned = plans;
    for (const [sent, internal] of [[body, false], [{ ...body, input: 'anything more' }, true]]) {
      dispatched.length = 0;
      assert.equal((await routes(() => assert.fail('not a standing job'))(path, sent, internal)).status, 200, path);
      assert.ok(dispatched.includes('openai'), path);
    }
    assert.equal(plans, planned, path);
  }
});

test('free Gemini reads every line that the repair list workflow really writes, and no links', async () => {
  const now = '2026-12-26T06:39:48.000Z';
  const failing = { state: 'failing', event: 'push', since: '2026-12-25T14:27:00Z', failedRuns: 3, url: `https://github.com/${REPOSITORY}/actions/runs/1` };
  const list = (results, seen = {}) => {
    const queue = buildQueue({ ...seen, sha: 'a'.repeat(40), live: { known: true, commit: 'c'.repeat(40), behind: 2 }, repairs: new Map([['workflow:ci.yml', [12, 15]]]), now, results });
    const answer = Response.json([{ user: { login: 'github-actions[bot]' }, body: renderIssue(queue) }]);
    return readPublicRepairList(new Date('2026-12-26T12:00:00Z'), async () => answer);
  };
  assert.equal(await list([
    { ...failing, key: 'workflow:ci.yml', path: '.github/workflows/ci.yml', name: 'CI', atLeast: true, where: 'test → unit tests; build and 2 more' },
    { key: 'check:Deploy (production)', name: 'Deploy (production)', state: 'failing', outside: true, url: `https://github.com/${REPOSITORY}/commit/${'a'.repeat(40)}` },
    { ...failing, key: 'workflow:timed.yml', name: 'Timed', event: 'schedule', failedRuns: 1, where: 'the run did not start' },
    { ...failing, key: 'workflow:queued.yml', name: 'Queued', neverStarted: true, where: 'build' },
    { ...failing, key: 'workflow:brand.yml', name: 'Brand', changed: true, skipped: true, where: 'monitor' },
    { ...failing, key: 'workflow:tck.yml', name: 'A2A TCK — staging', changed: true },
    { ...failing, key: 'workflow:hand.yml', name: 'By hand', event: 'workflow_dispatch' },
    { key: 'workflow:new.yml', name: 'New', state: 'unknown' },
  ]), [
    'Checked 2026-12-26 06:39 UTC on aaaaaaa: 8 workflows and outside checks. 1 of them have no result on main yet, so this list cannot say if they work.',
    '## To fix: 2',
    '1. CI (required for merging): failing since 2026-12-25 14:27 UTC, at least 3 failed runs. Breaks at: test → unit tests; build and 2 more. Fix proposed in #12, #15. Item: workflow:ci.yml.',
    '2. Deploy (production): failing now. Item: check:Deploy (production).',
    '## Failed once, waiting for the next timed run',
    '- Timed: failing since 2026-12-25 14:27 UTC, 1 failed run. Breaks at: the run did not start. Item: workflow:timed.yml.',
    '## Never got a machine',
    '- Queued: failing since 2026-12-25 14:27 UTC, 3 failed runs. Breaks at: build. Item: workflow:queued.yml. GitHub had no free machine, so a code change does not help.',
    '## Changed and then skipped, not proven fixed',
    '- Brand: failing since 2026-12-25 14:27 UTC, 3 failed runs. Breaks at: monitor. It changed after that, and its newer run was skipped. The reason is not checked, so a repair is not proven. Item: workflow:brand.yml.',
    '## Changed since it failed, not run again yet',
    '- A2A TCK — staging',
    '## Started by hand only, failed last time',
    '- By hand',
  ].join('\n'));
  assert.match(await list([]), /\n## To fix: 0\nNothing\.$/);
  // An outside check that failed before stays on the list until its own source passes.
  const outside = (name, state, sources) => ({ key: `check:${name}`, name, state, sources, outside: true, url: `https://github.com/${REPOSITORY}/runs/1` });
  const since = '2026-12-25T14:27:00Z';
  assert.equal(await list([outside('Again', 'failing', { a: 'failing' }), outside('Runs', 'pending', { a: 'pending' }), outside('Skipped', 'unknown', { a: 'unknown' })], {
    firstSeen: { 'check:Runs': since, 'check:Skipped': since, 'check:Gone (production)': since, 'check:Old': since },
    priorSources: { 'check:Again': ['a'], 'check:Runs': ['a'], 'check:Skipped': ['a'], 'check:Gone (production)': ['a'], 'check:No date': ['a'] },
  }), [
    'Checked 2026-12-26 06:39 UTC on aaaaaaa: 3 workflows and outside checks.',
    '## To fix: 1',
    '1. Again: failing; first-seen date unavailable. Item: check:Again.',
    '## Previous external failure, not proven fixed',
    '- Runs: current result pending; first seen 2026-12-25 14:27 UTC. Item: check:Runs.',
    '- Skipped: no verified passing result; first seen 2026-12-25 14:27 UTC. Item: check:Skipped.',
    '- Gone (production): no current result from the previously failing source; first seen 2026-12-25 14:27 UTC. Item: check:Gone (production).',
    '- Old: source identity unverified; no verified passing result; first seen 2026-12-25 14:27 UTC. Item: check:Old.',
    '- No date: no current result from the previously failing source; first-seen date unavailable. Item: check:No date.',
  ].join('\n'));
  const wide = await list([{ ...failing, key: `workflow:${'k'.repeat(130)}`, name: 'n'.repeat(100), where: 'w'.repeat(400) }]);
  assert.equal(Math.max(...wide.split('\n').map((line) => line.length)), 600);
  const long = (await list(Array.from({ length: 60 }, (_, index) => ({ ...failing, key: `workflow:${index}.yml`, name: `Job ${index}` })))).split('\n');
  assert.deepEqual([long.length, long.at(-1)], [42, '21 more lines are left out.']);
});

test('AI answers report the requested model and the model the provider says answered', async () => {
  // The answer text names a model too. Generated text must never become evidence.
  const claims = JSON.stringify({ score: 90, modelUsed: 'claimed', servedModel: 'claimed', servedModelVerification: 'matches' });
  const paths = [
    '/api/ai/patent-attorney-scientist',
    '/api/ai/compliance-scientist',
    '/api/ai/broker-chat',
    '/api/ai/evaluate-offer',
    '/api/ai/audit-footprint',
    '/api/ai/generate-clawback',
  ];
  for (const [servedModel, verification] of [['reported', 'differs'], ['asked', 'matches'], [undefined, 'unreported']]) {
    const expected = ['openai', servedModel ?? null, verification];
    for (const text of [claims, `Here is the answer: ${claims}`]) {
      const call = aiRoutes({ openai: { model: 'asked', servedModel, text } });
      for (const path of paths) {
        const { status, body } = await call(path, { message: 'question', offer: {} });
        assert.equal(status, 200, path);
        assert.equal(body.modelUsed, 'asked', path);
        assert.deepEqual([body.provider, body.servedModel, body.servedModelVerification], expected, path);
      }
    }
    const { ai } = (await aiRoutes({ openai: { model: 'asked', servedModel, text: 'probe' } })('/api/runtime-verification')).body.checks;
    assert.equal(ai.model, 'asked');
    assert.deepEqual([ai.provider, ai.servedModel, ai.servedModelVerification], expected);
  }
});

test('an answer that holds no JSON is reported as no answer, not as a failure of ours', async () => {
  for (const text of ['I would take it {or not}.', '[1, 2]', 'No.']) {
    const call = aiRoutes({ openai: { model: 'asked', text } });
    for (const path of ['/api/ai/evaluate-offer', '/api/ai/audit-footprint', '/api/ai/generate-clawback']) {
      const { status, body } = await call(path, { offer: {} });
      assert.equal(status, 503, `${path}: ${text}`);
      assert.equal(body.error, 'No verified AI/provider response is currently available.');
    }
  }
});

test('the application runtime probe reports configured PostgreSQL connectivity, not a provider or durability claim', async (t) => {
  const run = async (configured, reachable, failingInitializer) => {
    const calls = [];
    const call = aiRoutes({}, undefined, () => assert.fail('AI probing was not requested'), {
      runtime: {
        env: configured ? { DATABASE_URL: 'postgresql://fixture.invalid/glorifier_test' } : {},
        probeAi: false,
        dependencies: {
          getPostgresPool: () => ({ async query(sql) {
            calls.push(sql);
            if (!reachable) throw new Error('fixture connection refused');
          } }),
          initializeAppState: async () => {
            calls.push('initializeAppState');
            if (failingInitializer === 'appState') throw new Error('fixture app state initialization refused');
          },
          initializeVerifiedOutcomes: async () => {
            calls.push('initializeVerifiedOutcomes');
            if (failingInitializer === 'evidence') throw new Error('fixture verification store initialization refused');
          },
        },
      },
    });
    return { ...await call('/api/runtime-verification'), calls };
  };
  const connected = await run(true, true);
  assert.equal(connected.status, 200);
  assert.equal(connected.body.persistence, 'postgresql-via-database-url');
  assert.equal(connected.body.checks.database.source, 'postgresql-via-database-url');
  assert.equal(connected.body.checks.database.scope, 'select-1-connectivity-only');
  assert.equal(connected.body.checks.database.providerIdentityVerified, false);
  assert.equal(connected.body.checks.persistence.ok, true);
  assert.equal(connected.body.checks.persistence.durabilityVerified, false);
  assert.equal(connected.body.checks.persistence.scope, 'schema-initialization-only');
  assert.deepEqual(connected.calls, ['SELECT 1', 'initializeAppState', 'initializeVerifiedOutcomes']);
  for (const [failed, succeeded] of [['appState', 'evidence'], ['evidence', 'appState']]) {
    await t.test(`a failed ${failed} initializer does not verify persistence`, async () => {
      const degraded = await run(true, true, failed);
      assert.equal(degraded.status, 503);
      assert.equal(degraded.body.ok, false);
      assert.equal(degraded.body.status, 'degraded');
      assert.equal(degraded.body.checks.database.ok, true);
      assert.equal(degraded.body.checks.database.providerIdentityVerified, false);
      assert.equal(degraded.body.checks[failed].ok, false);
      assert.equal(degraded.body.checks[succeeded].ok, true);
      assert.equal(degraded.body.checks.persistence.ok, false);
      assert.equal(degraded.body.checks.persistence.durabilityVerified, false);
      assert.equal(degraded.body.checks.persistence.scope, 'schema-initialization-only');
      assert.deepEqual(degraded.calls, ['SELECT 1', 'initializeAppState', 'initializeVerifiedOutcomes']);
    });
  }
  for (const [configured, reachable] of [[true, false], [false, false]]) {
    const refused = await run(configured, reachable);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.persistence, configured ? 'postgresql-via-database-url' : 'unconfigured');
    assert.equal(refused.body.checks.database.ok, false);
    assert.equal(refused.body.checks.persistence.durabilityVerified, false);
    assert.equal(refused.body.checks.persistence.skipped, true);
    assert.deepEqual(refused.calls, configured ? ['SELECT 1'] : []);
  }
});

test('an answer that ended early still names the model the provider reported', async () => {
  const call = aiRoutes({ openai: { model: 'asked', servedModel: 'reported', text: 'partial', incomplete: true } });
  const { status, body } = await call('/api/ai/patent-attorney-scientist');
  assert.equal(status, 503);
  assert.equal(body.executionStatus, 'incomplete');
  assert.deepEqual([body.modelUsed, body.servedModel, body.servedModelVerification], ['asked', 'reported', 'differs']);
});

test('a request that no model answered is not reported as a success', async () => {
  const requests = [
    ['/api/ai/collaborate', { messages: [], providerIds: ['openai'] }],
    ['/api/compute/task', { objective: 'a task' }],
  ];
  const answer = { status: 'completed', text: 'answer' };
  for (const [path, body] of requests) {
    const silent = await aiRoutes({})(path, body);
    assert.equal(silent.status, 503, path);
    assert.ok(silent.body.error, path);
    assert.equal((await aiRoutes({ openai: answer, compute: answer })(path, body)).status, 200, path);
  }
});

test('every AI panel shows why the server refused, such as a used-up allowance or a missing sign-in', () => {
  const panels = [
    'AiBrokerConsole', 'AiCodeSentinelManagement', 'ComplianceScientistBot', 'MarketplaceOffers', 'PatentDisclosureDossier', 'WorkTogetherWithGptStudio',
  ];
  for (const panel of panels) {
    const source = read(`../src/components/${panel}.tsx`);
    assert.match(source, /if \(!res\.ok\) throw await refusal\(res\);/, panel);
    assert.doesNotMatch(source, /throw new Error\(`HTTP \$\{res\.status\}`\)/, panel);
  }
});

test('the sentinel panel says so when only one of the two providers answered', () => {
  const panel = read('../src/components/AiCodeSentinelManagement.tsx');
  for (const analysis of ['gptAnalysis', 'geminiAnalysis']) {
    assert.match(panel, new RegExp(`\\{gptGeminiCollaborationResult\\.${analysis} \\|\\| 'No answer from this provider\\.'\\}`));
  }
});

test('the role route never answers for a role that it does not have', async () => {
  const call = aiRoutes({ openai: { model: 'asked', text: 'answer' } });
  const answeredAs = async (role) => (await call('/api/ai/role', { role })).body.specialtyMode;
  assert.equal(await answeredAs('compliance_scientist'), 'gdpr_erasure_dpia');
  assert.equal(await answeredAs('patent-attorney-scientist'), 'general_prosecution');
  assert.equal(await answeredAs(undefined), 'general_prosecution');
  const { status, body } = await call('/api/ai/role', { role: 'data-scientist' });
  assert.equal(status, 400);
  assert.match(body.error, /\/api\/ai\/specialist-council/);
});

test('the role panel asks the specialist council for roles that it has', () => {
  const panel = read('../src/components/AIRoleCommandCenter.tsx');
  const council = read('../src/lib/ai/specialist-council.ts');
  const roles = /^type Role = (.+);$/m.exec(panel)[1].split(' | ').map((role) => role.slice(1, -1));
  for (const role of roles) assert.ok(council.includes(`['${role}',`), role);
  assert.match(panel, /fetch\('\/api\/ai\/specialist-council'/);
});

test('collaboration labels never pass the requested model off as the one that answered', async () => {
  const collaborate = async (answers) => {
    const call = aiRoutes(answers);
    const { collaboratingModels } = (await call('/api/ai/collaborate-gpt-fix')).body;
    const { coAuthors, jointArtifact } = (await call('/api/ai/work-together-gpt')).body;
    assert.deepEqual(coAuthors, collaboratingModels);
    return { coAuthors, headings: jointArtifact.match(/^#### .*$/gm).map((heading) => heading.slice('#### '.length)) };
  };
  const labels = ['OpenAI (gpt-reported, requested gpt-asked)', 'Gemini (gemini-asked requested, served model not reported)'];
  const openai = { model: 'gpt-asked', servedModel: 'gpt-reported', text: 'OpenAI analysis' };
  assert.deepEqual(
    await collaborate({ openai, gemini: { model: 'gemini-asked', text: 'Gemini analysis' } }),
    { coAuthors: labels, headings: labels },
  );
  assert.deepEqual(
    await collaborate({ openai: { ...openai, servedModel: 'gpt-asked' } }),
    { coAuthors: ['OpenAI (gpt-asked)'], headings: ['OpenAI (gpt-asked)', 'Gemini provider unavailable'] },
  );
});

test('the standing supervisor never logs provider output from a failed response', async () => {
  process.env.GLORIFIER_SUPERVISOR_IMPORT_ONLY = 'true';
  const { describeFailedResponse } = await import('./permanent-orchestrator.mjs');
  const marker = 'PARTIAL-PROVIDER-OUTPUT-MARKER';
  const nested = JSON.stringify({
    ok: false,
    inferenceStatus: 'incomplete',
    task: {
      id: 'task-1',
      status: 'failed',
      error: 'Provider response was incomplete (output token limit reached [length]); partial output preserved; not retried.',
      result: { providerModel: 'm', partialArtifact: marker, completionStatus: 'incomplete', completionReason: 'max_output_tokens', providerFinishReason: 'length' },
    },
  });
  const topLevel = JSON.stringify({
    ok: false,
    taskId: 'task-2',
    inferenceStatus: 'unverified',
    taskStatePersistence: 'missing',
    result: { unverifiedArtifact: marker, completionStatus: 'unknown', completionReason: 'unreported', providerFinishReason: null },
    partialText: marker,
    providerCompletion: { openai: { executionStatus: 'incomplete', partialText: marker } },
  });
  for (const body of [nested, topLevel, `${marker} not json`, JSON.stringify([marker])]) {
    assert.doesNotMatch(describeFailedResponse(503, body), new RegExp(marker));
  }
  assert.match(describeFailedResponse(503, nested), /"completionReason":"max_output_tokens"/);
  assert.match(describeFailedResponse(503, nested), /"id":"task-1"/);
  assert.match(describeFailedResponse(503, topLevel), /"inferenceStatus":"unverified"/);
  assert.equal(describeFailedResponse(502, 'upstream html page'), 'HTTP 502');

  const supervisor = read('./permanent-orchestrator.mjs');
  assert.doesNotMatch(supervisor, /body\.slice\(0, 1000\)/, 'no failure path logs the raw response body');
});

test('the standing supervisor reports a cycle with failed missions as degraded, not OK', { timeout: 20_000 }, async (t) => {
  const cycle = await firstSupervisorCycle(t, ['/api/agents/tasks', '/api/ai/work-together-gpt', '/api/ai/specialist-council']);
  assert.equal(cycle.event, 'AUTONOMOUS_CYCLE_DEGRADED');
  assert.deepEqual(cycle.failedMissions, ['agent-runtime', 'gpt-coworking', 'specialist-council']);
});

test('the standing supervisor reports a cycle as OK only when every mission succeeded', { timeout: 20_000 }, async (t) => {
  const cycle = await firstSupervisorCycle(t, []);
  assert.equal(cycle.event, 'AUTONOMOUS_CYCLE_OK');
  assert.deepEqual(cycle.failedMissions, []);
});

test('the standing supervisor treats accepted work and explicit application failures as degraded', { timeout: 20_000 }, async (t) => {
  const cycle = await firstSupervisorCycle(t, [], {
    '/api/agents/tasks': { status: 202, body: { ok: true, status: 'awaiting_human_approval' } },
    '/api/sync/global': { status: 200, body: { ok: false } },
  });
  assert.equal(cycle.event, 'AUTONOMOUS_CYCLE_DEGRADED');
  assert.deepEqual(cycle.failedMissions, ['global-sync', 'agent-runtime']);
});

test('a configured milestone flag is skipped, not a successful cycle or revenue receipt', { timeout: 20_000 }, async (t) => {
  const cycle = await firstSupervisorCycle(t, [], {}, { GLORIFIER_REVENUE_MILESTONE_VERIFIED: 'true' });
  assert.equal(cycle.event, 'AUTONOMOUS_CYCLE_PARTIAL');
  assert.deepEqual(cycle.failedMissions, []);
  assert.deepEqual(cycle.skippedMissions, ['specialist-council']);
  assert.match(cycle.evidenceScope, /not independent mission acceptance/);
});

test('a job that waits for its next free run is skipped, not failed or done', { timeout: 20_000 }, async (t) => {
  const notDue = { status: 200, body: { ok: true, status: 'not-due', nextRunAt: '2026-12-26T12:00:00.000Z' } };
  const cycle = await firstSupervisorCycle(t, [], { '/api/agents/tasks': notDue, '/api/ai/work-together-gpt': notDue });
  assert.equal(cycle.event, 'AUTONOMOUS_CYCLE_PARTIAL');
  assert.deepEqual(cycle.failedMissions, []);
  assert.deepEqual(cycle.skippedMissions, ['agent-runtime', 'gpt-coworking']);

  const unclear = await firstSupervisorCycle(t, [], {
    '/api/agents/tasks': { ...notDue, status: 202 },
    '/api/ai/work-together-gpt': { ...notDue, body: { ...notDue.body, ok: false } },
  });
  assert.deepEqual(unclear.failedMissions, ['agent-runtime', 'gpt-coworking']);
});

test('success:false and an explicit error body cannot be called successful', { timeout: 20_000 }, async (t) => {
  const cycle = await firstSupervisorCycle(t, [], {
    '/api/ai/work-together-gpt': { status: 200, body: { success: false } },
    '/api/ai/specialist-council': { status: 200, body: { error: 'fixture error' } },
  });
  assert.equal(cycle.event, 'AUTONOMOUS_CYCLE_DEGRADED');
  assert.deepEqual(cycle.failedMissions, ['gpt-coworking', 'specialist-council']);
});

test('HTTP 200 without positive route-specific evidence is degraded', { timeout: 20_000 }, async (t) => {
  const cycle = await firstSupervisorCycle(t, [], {
    '/api/sync/global': { status: 200, body: {} },
    '/api/agents/tasks': { status: 200, body: { ok: true, task: { status: 'queued' } } },
    '/api/ai/work-together-gpt': { status: 200, body: { success: true } },
    '/api/ai/specialist-council': { status: 200, body: { result: { specialistCount: 0, findings: [] } } },
  });
  assert.equal(cycle.event, 'AUTONOMOUS_CYCLE_DEGRADED');
  assert.deepEqual(cycle.failedMissions, ['global-sync', 'agent-runtime', 'gpt-coworking', 'specialist-council']);
});

test('global sync cannot complete without the configured shared service token', { timeout: 20_000 }, async (t) => {
  const cycle = await firstSupervisorCycle(t, [], {}, { GLORIFIER_INTERNAL_SERVICE_TOKEN: 'incorrect-fixture-token' });
  assert.equal(cycle.event, 'AUTONOMOUS_CYCLE_DEGRADED');
  assert.deepEqual(cycle.failedMissions, ['global-sync']);
});

test('every API address that a screen calls is one that the server has', () => {
  const sources = (directory, extension) => readdirSync(new URL(directory, import.meta.url), { recursive: true })
    .filter((name) => name.endsWith(extension) && !name.includes('.test.')).map((name) => [name, read(`${directory}${name}`)]);
  const routes = [['server.ts', read('../server.ts')], ...sources('../src/lib/', '.ts')].flatMap(([, source]) =>
    [...source.matchAll(/\b(?:app|\w*router)\.(?:get|post|put|patch|delete|all)\(\s*(\[[^\]]*\]|['"`][^'"`]+['"`])/gi)]
      .flatMap(([, paths]) => [...paths.matchAll(/['"`](\/api\/[^'"`]*)['"`]/g)].map(([, path]) => path)));
  // The value that a screen puts into an address stands for one path part, as a :parameter does in a route.
  const parts = (path) => path.replace(/\$\{[^}]*\}/g, ':value').split('?')[0].split('/').filter(Boolean);
  const served = (path) => routes.some((route) => {
    const [asked, offered] = [parts(path), parts(route)];
    if (path.endsWith('/')) asked.push(':value');
    return asked.length <= offered.length && (path.endsWith('/') || asked.length === offered.length)
      && asked.every((part, index) => part === offered[index] || offered[index].startsWith(':'));
  });
  const calls = [['App.tsx', read('../src/App.tsx')], ...sources('../src/components/', '.tsx')].flatMap(([screen, source]) =>
    [...source.matchAll(/['"`](\/api\/[^'"`\s]*)['"`]/g)].map(([, path]) => `${screen}: ${path}`));
  // Some screens ask through a helper in src/lib, which holds server code too: only its requests count.
  const helperCalls = sources('../src/lib/', '.ts').flatMap(([helper, source]) =>
    [...source.matchAll(/\bfetch\w*\)?\(\s*['"`](\/api\/[^'"`\s]*)['"`]/g)].map(([, path]) => `${helper}: ${path}`));
  assert.ok(helperCalls.length >= 6, 'the scan must find the requests of the shared helpers');
  assert.ok(routes.length > 100 && calls.length > 50, 'the scan must find the routes and the calls');
  assert.deepEqual([...calls, ...helperCalls].filter((call) => !served(call.split(': ')[1])), []);
});

test('the data status counts only states that occur, its screen shows only those, and Railway is configured where it runs', () => {
  const server = read('../server.ts');
  const section = (start, end) => server.slice(server.indexOf(start), server.indexOf(end, server.indexOf(start)) + end.length);
  const answer = (env) => {
    let body;
    runInNewContext(stripTypeScriptTypes([
      section('function classifyIntegration(', '\n}\n'),
      section('function railwayIntegrationStatus(', '\n}\n'),
      section('const integrationStatus = [', '\n];\n'),
      section("app.get('/api/data-status'", '\n});\n'),
    ].join('\n')), {
      process: { env },
      app: { get: (_path, handler) => handler({}, { json: (data) => { body = JSON.parse(JSON.stringify(data)); } }) },
    });
    return body;
  };
  const railway = (env) => answer(env).data.find((item) => item.id === 'railway');
  assert.equal(railway({ RAILWAY_PROJECT_ID: 'fixture' }).configurationStatus, 'configured');
  assert.equal(railway({}).configurationStatus, 'available', 'another host must not be called a Railway deployment');

  // Every state that the server counts must be one that it can report: a figure that is always zero says nothing.
  const { summary, data } = answer({});
  const count = (state) => data.filter((item) => item.configurationStatus === state).length;
  const { total, verified, notVerified, ...counted } = summary;
  assert.deepEqual([total, verified, notVerified], [data.length, 0, data.length]);
  assert.deepEqual(counted, { configured: count('configured'), needsConfiguration: count('needs-configuration') });
  for (const [state, items] of Object.entries(counted)) assert.ok(items > 0, `${state} is never reported`);

  assert.deepEqual(dataStatusFigures(summary).map(([label]) => label), ['Total', 'Verified', 'Not verified', 'Needs configuration']);
  assert.deepEqual(dataStatusFigures({ ...summary, notObservable: 3 }).at(-1), ['Not observable', 3], 'the Worker does send this figure');
});
