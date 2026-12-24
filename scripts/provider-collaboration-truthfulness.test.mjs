import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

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
