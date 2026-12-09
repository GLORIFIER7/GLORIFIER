import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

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
