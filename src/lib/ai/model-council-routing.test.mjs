import test from 'node:test';
import { readFile } from 'node:fs/promises';
import express from 'express';
import { createModelCouncilRateLimit, resolveIngressClientAddress } from './model-council-rate-limit.mjs';
import { executeModelCouncilRequest } from './model-council-execution.mjs';
import assert from 'node:assert/strict';
import {
  executeModelCouncilProviders,
  isValidModelCouncilResponse,
  resolveModelCouncilParticipants,
  resolveModelCouncilProviderIds,
  validateModelCouncilProviderIds,
} from './model-council-routing.mjs';

import { describeServedModel, servedModelEvidence } from './completion.ts';

const knownProviders = ['openai', 'gemini', 'anthropic', 'meta', 'nvidia', 'mistral', 'deepseek', 'qwen', 'groq'];

test('provider selection requires at least one known provider', () => {
  assert.throws(() => validateModelCouncilProviderIds(undefined, knownProviders), /array/i);
  assert.throws(() => validateModelCouncilProviderIds([], knownProviders), /at least one/i);
  assert.throws(() => validateModelCouncilProviderIds(['unknown-provider'], knownProviders), /unknown provider/i);
});

test('provider selection rejects blank, duplicate, and excessive provider IDs', () => {
  assert.throws(() => validateModelCouncilProviderIds(['openai', ' '], knownProviders), /non-empty/i);
  assert.throws(() => validateModelCouncilProviderIds(['openai', 'openai'], knownProviders), /duplicate/i);
  assert.throws(() => validateModelCouncilProviderIds(knownProviders, knownProviders), /at most/i);
});

test('provider selection trims IDs and preserves the owner-selected order', () => {
  assert.deepEqual(
    validateModelCouncilProviderIds([' openai ', 'anthropic', 'gemini'], knownProviders),
    ['openai', 'anthropic', 'gemini'],
  );
});

test('council executes exactly the selected providers and reports actual identities', async () => {
  const calls = [];
  const result = await executeModelCouncilProviders({
    providerIds: ['openai', 'anthropic', 'gemini'],
    messages: [{ role: 'user', content: 'Review this change.' }],
    generate: async (providerId, messages) => {
      calls.push({ providerId, messages });
      return {
        provider: providerId,
        model: `${providerId}-actual-model`,
        text: `Independent findings from ${providerId}.`,
      };
    },
  });

  assert.deepEqual(calls.map(({ providerId }) => providerId), ['openai', 'anthropic', 'gemini']);
  assert.equal(result.status, 'complete');
  assert.equal(result.participantCount, 3);
  assert.equal(result.providerDiversity, 3);
  assert.deepEqual(result.participants.map(({ provider }) => provider), ['openai', 'anthropic', 'gemini']);
  assert.deepEqual(result.participants.map(({ model }) => model), [
    'openai-actual-model', 'anthropic-actual-model', 'gemini-actual-model',
  ]);
  assert.deepEqual(result.failures, []);
});

test('model evidence labels normalize requested IDs and withhold malformed requested IDs', () => {
  assert.equal(describeServedModel('  models/gemini-2.5-flash  ', 'gemini-2.5-flash'), 'models/gemini-2.5-flash');
  assert.equal(describeServedModel('  requested-model  ', '  served-model  '), 'served-model, requested requested-model');
  assert.equal(describeServedModel('  requested-model  ', undefined), 'requested-model requested, served model not reported');
  for (const invalid of [undefined, null, { model: 'secret' }, '', 'a\u0000b', 'a\u001bb', 'a\ud800b', 'x'.repeat(513)]) {
    assert.equal(describeServedModel(invalid, 'served-model'), 'served-model, requested model unavailable');
    assert.equal(describeServedModel(invalid, undefined), 'requested model unavailable, served model not reported');
    assert.deepEqual(servedModelEvidence(invalid, 'served-model'), { servedModel: 'served-model', servedModelVerification: 'differs' });
  }
});

test('council normalizes optional served model reports before returning participant evidence', async () => {
  for (const [reported, expected] of [
    ['  models/provider-confirmed  ', 'models/provider-confirmed'],
    [undefined, undefined], [null, undefined], [7, undefined], [{ id: 'secret' }, undefined],
    ['  ', undefined], ['a\u0000b', undefined], ['a\ud800b', undefined], ['x'.repeat(513), undefined],
  ]) {
    const result = await executeModelCouncilProviders({
      participants: [{ providerId: 'gemini', modelId: 'requested-model' }],
      messages: [{ role: 'user', content: 'Review model attribution.' }],
      generate: async () => ({ provider: 'gemini', model: 'requested-model', text: 'A complete response.', servedModel: reported }),
    });
    const [participant] = result.participants;
    assert.equal(participant.model, 'requested-model');
    assert.equal(participant.servedModel, expected);
    assert.equal(Object.hasOwn(participant, 'servedModel'), expected !== undefined);
  }
});

test('failed providers are reported without substituting an unselected provider', async () => {
  const calls = [];
  const result = await executeModelCouncilProviders({
    providerIds: ['openai', 'anthropic'],
    messages: [{ role: 'user', content: 'Review this change.' }],
    generate: async (providerId) => {
      calls.push(providerId);
      if (providerId === 'anthropic') throw new Error('credential details must not be exposed');
      return { provider: providerId, model: 'gpt-test', text: 'One independent response.' };
    },
  });

  assert.deepEqual(calls, ['openai', 'anthropic']);
  assert.equal(result.status, 'partial');
  assert.equal(result.participantCount, 1);
  assert.equal(result.providerDiversity, 1);
  assert.deepEqual(result.failures, [{ providerId: 'anthropic', modelId: null, code: 'provider_execution_failed' }]);
  assert.equal(JSON.stringify(result).includes('credential details'), false);
});

test('council rejects a response that claims a different provider or contains no text', async () => {
  const mismatch = await executeModelCouncilProviders({
    providerIds: ['openai'],
    messages: [],
    generate: async () => ({ provider: 'gemini', model: 'model-x', text: 'misattributed response' }),
  });
  assert.equal(mismatch.status, 'unavailable');
  assert.equal(mismatch.participantCount, 0);
  assert.deepEqual(mismatch.failures, [{ providerId: 'openai', modelId: null, code: 'provider_execution_failed' }]);

  const empty = await executeModelCouncilProviders({
    providerIds: ['openai'],
    messages: [],
    generate: async () => ({ provider: 'openai', model: 'gpt-test', text: '   ' }),
  });
  assert.equal(empty.status, 'unavailable');
  assert.equal(empty.participantCount, 0);
});

test('legacy model selection rejects unknown IDs instead of silently dropping them', async () => {
  assert.deepEqual(
    resolveModelCouncilProviderIds({
      activeModels: ['gpt-4o', 'claude', 'gemini-3.8-flash'],
      availableProviderIds: knownProviders,
    }),
    ['openai', 'anthropic', 'gemini'],
  );
  assert.throws(
    () => resolveModelCouncilProviderIds({
      activeModels: ['gpt-4o', 'unrecognized-model'],
      availableProviderIds: knownProviders,
    }),
    /unknown provider/i,
  );
  assert.throws(
    () => resolveModelCouncilProviderIds({
      activeModels: ['gpt-4o', 42],
      availableProviderIds: knownProviders,
    }),
    /non-empty string/i,
  );
});

test('AI council route requires owner authorization and has a principal-scoped spend limit', async () => {
  const serverSource = await readFile(new URL('../../../server.ts', import.meta.url), 'utf8');
  assert.match(
    serverSource,
    /app\.post\('\/api\/ai\/council',\s*requireOwnerOrInternalService,\s*aiCouncilRateLimit,/,
  );
  assert.match(
    serverSource,
    /app\.post\('\/api\/ai\/specialist-council',\s*aiCouncilRateLimit,/,
    'provider-fanout Specialist Council requests must share the principal/IP-aware spend limiter',
  );
  assert.match(serverSource, /createModelCouncilRateLimit\(\{[\s\S]*?limit:\s*2/);
  assert.match(serverSource, /import \{ isIP \} from 'node:net'/);
  assert.match(serverSource, /req\.get\('x-real-ip'\)/);
  assert.doesNotMatch(serverSource, /const rateLimitKeyGenerator = \(req: Request\): string =>\s*ipKeyGenerator\(resolveIngressClientAddress\(req\)\)/);
  assert.match(serverSource, /singleInstanceConfirmed:\s*process\.env\.AI_COUNCIL_SINGLE_INSTANCE === 'true'/);
  assert.match(serverSource, /handler:\s*\(_req,\s*res\)\s*=>\s*\{[\s\S]*?error:\s*'AI council usage is limited to two requests per minute/);
  assert.match(serverSource, /model:\s*modelId,\s*messages,[^}]*\bsignal\s*,?\s*\}/);
  assert.match(serverSource, /timeoutMs:\s*DEFAULT_MODEL_COUNCIL_TIMEOUT_MS/);
  const executionSource = await readFile(new URL('./model-council-execution.mjs', import.meta.url), 'utf8');
  assert.match(executionSource, /isValidModelCouncilResponse\(response,\s*synthesisParticipant\.provider,\s*synthesisParticipant\.model\)/);
});

test('malformed explicit providerIds are not ignored in favor of legacy activeModels', () => {
  assert.throws(
    () => resolveModelCouncilProviderIds({
      providerIds: 'openai',
      activeModels: ['gpt-4o'],
      availableProviderIds: knownProviders,
    }),
    /array/i,
  );
});

async function withCouncilRateLimit(handler) {
  const app = express();
  app.use((req, _res, next) => {
    const principalId = req.get('x-test-principal');
    if (principalId) req.auth = { uid: principalId };
    next();
  });
  app.use(createModelCouncilRateLimit({ windowMs: 60_000, limit: 2, production: false }));
  app.post('/council', (_req, res) => res.status(200).json({ ok: true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/council`;
  try {
    await handler(url);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('internal council IP keys never fall back to proxy-derived req.ip', () => {
  assert.equal(resolveIngressClientAddress({ socket: {}, ip: '198.51.100.77' }), 'unknown');
});

test('council rate limit is enforced independently per authenticated principal', async () => {
  await withCouncilRateLimit(async (url) => {
    const call = (principal) => fetch(url, {
      method: 'POST',
      headers: { 'x-test-principal': principal },
    });
    assert.equal((await call('owner-a')).status, 200);
    assert.equal((await call('owner-a')).status, 200);
    assert.equal((await call('owner-a')).status, 429);
    assert.equal((await call('owner-b')).status, 200);
  });
});

test('trusted internal-service calls without a user principal are rate-limited by IP', async () => {
  await withCouncilRateLimit(async (url) => {
    const call = () => fetch(url, { method: 'POST' });
    assert.equal((await call()).status, 200);
    assert.equal((await call()).status, 200);
    assert.equal((await call()).status, 429);
    assert.equal((await fetch(url, { method: 'POST', headers: { 'x-real-ip': '203.0.113.10' } })).status, 429);
    assert.equal((await fetch(url, { method: 'POST', headers: { 'x-real-ip': 'not-an-ip' } })).status, 429);
  });
});

const providerCatalog = [
  { id: 'openai', models: ['gpt-4o', 'gpt-4.1'] },
  { id: 'anthropic', models: ['claude-opus-5'] },
  { id: 'gemini', models: ['gemini-3.1-flash-lite'] },
  { id: 'meta', models: ['llama-3.3'] },
];

test('model council resolves exact provider/model pairs and permits distinct models from one provider', () => {
  const selected = resolveModelCouncilParticipants({
    participants: [
      { providerId: 'openai', modelId: 'gpt-4o' },
      { providerId: 'openai', modelId: 'gpt-4.1' },
      { providerId: 'anthropic', modelId: 'claude-opus-5' },
    ],
    availableProviders: providerCatalog,
  });
  assert.deepEqual(selected, [
    { providerId: 'openai', modelId: 'gpt-4o' },
    { providerId: 'openai', modelId: 'gpt-4.1' },
    { providerId: 'anthropic', modelId: 'claude-opus-5' },
  ]);
  assert.throws(() => resolveModelCouncilParticipants({
    participants: [
      { providerId: 'openai', modelId: 'gpt-4o' },
      { providerId: 'openai', modelId: 'gpt-4o' },
    ],
    availableProviders: providerCatalog,
  }), /duplicate/i);
  assert.throws(() => resolveModelCouncilParticipants({
    participants: [{ providerId: 'openai', modelId: 'not-advertised' }],
    availableProviders: providerCatalog,
  }), /unknown model/i);
});

test('model council forwards the exact model and complete agenda messages to each provider', async () => {
  const messages = [
    { role: 'system', content: 'Policy context must be preserved.' },
    { role: 'user', content: 'Review the repository.' },
  ];
  const calls = [];
  const result = await executeModelCouncilProviders({
    participants: [
      { providerId: 'openai', modelId: 'gpt-4o' },
      { providerId: 'openai', modelId: 'gpt-4.1' },
    ],
    messages,
    timeoutMs: 100,
    generate: async (providerId, modelId, forwardedMessages, signal) => {
      calls.push({ providerId, modelId, messages: forwardedMessages, signal });
      return { provider: providerId, model: modelId, text: `Response from ${modelId}` };
    },
  });
  assert.deepEqual(calls.map((call) => [call.providerId, call.modelId]), [
    ['openai', 'gpt-4o'],
    ['openai', 'gpt-4.1'],
  ]);
  assert.deepEqual(calls.map((call) => call.messages), [messages, messages]);
  assert.equal(calls.every((call) => call.signal instanceof AbortSignal), true);
  assert.equal(result.participantCount, 2);
  assert.equal(result.providerDiversity, 1);
  assert.deepEqual(result.participants.map((participant) => participant.model), ['gpt-4o', 'gpt-4.1']);
});

test('a provider timeout aborts the request and reports a sanitized timeout failure', async () => {
  let capturedSignal;
  const result = await executeModelCouncilProviders({
    participants: [{ providerId: 'gemini', modelId: 'gemini-3.1-flash-lite' }],
    messages: [{ role: 'user', content: 'timeout test' }],
    timeoutMs: 5,
    generate: async (_providerId, _modelId, _messages, signal) => {
      capturedSignal = signal;
      return new Promise(() => {});
    },
  });
  assert.equal(capturedSignal.aborted, true);
  assert.deepEqual(result.failures, [{
    providerId: 'gemini',
    modelId: 'gemini-3.1-flash-lite',
    code: 'provider_timeout',
  }]);
});

test('model council response attribution validates both provider and selected model', () => {
  assert.equal(isValidModelCouncilResponse(
    { provider: 'openai', model: 'gpt-4o', text: 'valid response' },
    'openai',
    'gpt-4o',
  ), true);
  assert.equal(isValidModelCouncilResponse(
    { provider: 'gemini', model: 'gpt-4o', text: 'wrong provider' },
    'openai',
    'gpt-4o',
  ), false);
  assert.equal(isValidModelCouncilResponse(
    { provider: 'openai', model: 'gpt-4.1', text: 'wrong model' },
    'openai',
    'gpt-4o',
  ), false);
  assert.equal(isValidModelCouncilResponse(
    { provider: 'openai', model: 'gpt-4o', text: '  ' },
    'openai',
    'gpt-4o',
  ), false);
});

test('both council UIs submit exact configured model pairs and expose provider failures', async () => {
  const managementSource = await readFile(new URL('../../components/AiModelsCollaborationManagement.tsx', import.meta.url), 'utf8');
  const modalSource = await readFile(new URL('../../components/AllAiCollaborationModal.tsx', import.meta.url), 'utf8');
  assert.match(managementSource, /discoverConfiguredModelCouncilParticipants/);
  assert.match(managementSource, /submitAuthenticatedModelCouncilRequest/);
  assert.match(managementSource, /const agendaToRun = customAgenda\.trim\(\) \|\| selectedTopic;/);
  assert.match(managementSource, /setCouncilResult\(null\);\s*setStatusFeedback\(null\);/);
  assert.match(managementSource, /Provider-Linked Configurations/);
  assert.match(managementSource, /Submit an agenda with \{activeProviderNodeCount\} enabled provider-backed nodes/);
  assert.match(managementSource, /formatModelCouncilFailures\(err\.failures\)/);
  assert.match(managementSource, /Council execution failed\. No provider fallback or synthetic response was substituted/);
  assert.match(modalSource, /discoverConfiguredModelCouncilParticipants/);
  assert.match(modalSource, /submitAuthenticatedModelCouncilRequest/);
  assert.match(modalSource, /formatModelCouncilFailures\(err\.failures\)/);
  assert.match(modalSource, /Provider execution failures/);
  assert.match(modalSource, /p\.provider === 'openai'/);
  assert.match(modalSource, /setCouncilResult\(result\)/);
  assert.match(modalSource, /setCouncilResult\(null\);\s*setProviderFailures\(\[\]\);\s*setStatusFeedback\(null\);/);
  assert.match(modalSource, /catch \(err\) \{[\s\S]*?setCouncilResult\(null\);[\s\S]*?setStatusFeedback\(/);
  assert.match(modalSource, /Council execution failed\. No consensus result was produced/);
  assert.match(managementSource, /catch \(err\) \{[\s\S]*?setCouncilResult\(null\);[\s\S]*?setStatusFeedback\(/);
});

test('council UI clients delegate owner-token handling to the shared client', async () => {
  const managementSource = await readFile(new URL('../../components/AiModelsCollaborationManagement.tsx', import.meta.url), 'utf8');
  const modalSource = await readFile(new URL('../../components/AllAiCollaborationModal.tsx', import.meta.url), 'utf8');
  const clientSource = await readFile(new URL('./model-council-client.ts', import.meta.url), 'utf8');
  assert.match(managementSource, /getToken:\s*getIdToken/);
  assert.match(modalSource, /getToken:\s*getIdToken/);
  assert.match(clientSource, /Authorization:\s*\x60Bearer \$\{token\}\x60/);
});
test('production council execution fails closed without a confirmed single-instance boundary', async () => {
  const app = express();
  app.use(createModelCouncilRateLimit({
    windowMs: 60_000,
    limit: 2,
    production: true,
    singleInstanceConfirmed: false,
  }));
  app.post('/council', (_req, res) => res.status(200).json({ ok: true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/council`, { method: 'POST' });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.match(body.error, /shared store|exactly one backend instance/i);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('legacy activeModels preserves exact model IDs and maps them to their provider', () => {
  const selected = resolveModelCouncilParticipants({
    activeModels: ['gpt-4o', 'claude-opus-5'],
    availableProviders: providerCatalog,
  });
  assert.deepEqual(selected, [
    { providerId: 'openai', modelId: 'gpt-4o' },
    { providerId: 'anthropic', modelId: 'claude-opus-5' },
  ]);
  assert.throws(() => resolveModelCouncilParticipants({
    activeModels: ['claude'],
    availableProviders: providerCatalog,
  }), /unknown model ID/i);
  assert.throws(() => resolveModelCouncilParticipants({
    activeModels: ['constructor'],
    availableProviders: providerCatalog,
  }), /unknown legacy model ID/i);
});

test('model council execution maps provider evidence and does not infer consensus from one provider', async () => {
  const result = await executeModelCouncilRequest({
    participants: [{ providerId: 'openai', modelId: 'gpt-4o' }],
    messages: [{ role: 'user', content: 'Review the system.' }],
    topic: 'Review the system.',
    timestamp: () => '2026-10-31T00:00:00.000Z',
    generate: async (providerId, modelId) => ({
      provider: providerId,
      model: modelId,
      text: 'Independent evidence-based output.',
    }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.timestamp, '2026-10-31T00:00:00.000Z');
  assert.equal(result.body.participants[0].modelId, 'openai/gpt-4o');
  assert.equal(result.body.participants[0].model, 'gpt-4o');
  assert.equal(result.body.synthesis, null);
  assert.match(result.body.unifiedConsensus, /only one provider/i);
  assert.equal(result.body.governance.noImplicitProviderFallback, true);
});

test('model council synthesis is pinned to the first successful provider and exact model', async () => {
  const calls = [];
  const result = await executeModelCouncilRequest({
    participants: [
      { providerId: 'openai', modelId: 'gpt-4o' },
      { providerId: 'anthropic', modelId: 'claude-opus-5' },
    ],
    messages: [{ role: 'user', content: 'Review the system.' }],
    topic: 'Review the system.',
    generate: async (providerId, modelId, messages, signal) => {
      calls.push({ providerId, modelId, isSynthesis: messages[0].content.includes('synthesis reviewer'), signal });
      return {
        provider: providerId,
        model: modelId,
        text: messages[0].content.includes('synthesis reviewer')
          ? 'Evidence comparison: agreement, disagreement, and uncertainty.'
          : `${providerId} independent output.`,
      };
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.providerDiversity, 2);
  assert.deepEqual(calls.map(({ providerId, modelId, isSynthesis }) => ({ providerId, modelId, isSynthesis })), [
    { providerId: 'openai', modelId: 'gpt-4o', isSynthesis: false },
    { providerId: 'anthropic', modelId: 'claude-opus-5', isSynthesis: false },
    { providerId: 'openai', modelId: 'gpt-4o', isSynthesis: true },
  ]);
  assert.ok(calls.every((call) => call.signal instanceof AbortSignal));
  assert.equal(result.body.synthesis.provider, 'openai');
  assert.equal(result.body.synthesis.model, 'gpt-4o');
  assert.equal(result.body.unifiedConsensus, result.body.synthesis.output);
});

test('model council names the model the provider reported, never the requested one in its place', async () => {
  const result = await executeModelCouncilRequest({
    participants: [
      { providerId: 'openai', modelId: 'gpt-4o' },
      { providerId: 'anthropic', modelId: 'claude-opus-5' },
    ],
    messages: [{ role: 'user', content: 'Review the system.' }],
    topic: 'Review the system.',
    generate: async (providerId, modelId) => ({
      provider: providerId,
      model: modelId,
      ...(providerId === 'openai' ? { servedModel: 'gpt-4o-2024-08-06' } : {}),
      text: 'Independent output.',
    }),
  });
  const evidence = ({ model, servedModel, servedModelVerification }) => ({ model, servedModel, servedModelVerification });
  const rerouted = { model: 'gpt-4o', servedModel: 'gpt-4o-2024-08-06', servedModelVerification: 'differs' };
  assert.deepEqual(result.body.participants.map(evidence), [
    rerouted,
    { model: 'claude-opus-5', servedModel: null, servedModelVerification: 'unreported' },
  ]);
  assert.deepEqual(evidence(result.body.synthesis), rerouted);
  // Both council panels show `name` as the author of the output.
  assert.deepEqual(result.body.participants.map(({ name }) => name), [
    'gpt-4o-2024-08-06, requested gpt-4o',
    'claude-opus-5 requested, served model not reported',
  ]);
});

test('model council execution returns a non-synthetic 503 when every selected provider fails', async () => {
  const result = await executeModelCouncilRequest({
    participants: [{ providerId: 'gemini', modelId: 'gemini-3.1-flash-lite' }],
    messages: [{ role: 'user', content: 'Review the system.' }],
    topic: 'Review the system.',
    generate: async () => { throw new Error('raw upstream error must not be exposed'); },
  });
  assert.equal(result.status, 503);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.syntheticOutput, false);
  assert.equal(result.body.failures[0].code, 'provider_execution_failed');
  assert.equal(JSON.stringify(result.body).includes('raw upstream error'), false);
});

test('ingress quota key uses direct socket peer and ignores forwarded headers and req.ip', () => {
  const address = resolveIngressClientAddress({
    socket: { remoteAddress: '192.0.2.25' },
    ip: '203.0.113.99',
    get: () => '198.51.100.42',
  });
  assert.equal(address, '192.0.2.25');
});


test('model council enforces one end-to-end deadline across provider responses and synthesis', { timeout: 1_000 }, async () => {
  let synthesisSignal;
  const startedAt = Date.now();
  const result = await executeModelCouncilRequest({
    participants: [
      { providerId: 'openai', modelId: 'gpt-4o' },
      { providerId: 'anthropic', modelId: 'claude-opus-5' },
    ],
    messages: [{ role: 'user', content: 'Check the complete request deadline.' }],
    topic: 'Check the complete request deadline.',
    timeoutMs: 40,
    generate: async (providerId, modelId, messages, signal) => {
      if (messages[0].content.includes('synthesis reviewer')) {
        synthesisSignal = signal;
        return new Promise(() => {});
      }
      return { provider: providerId, model: modelId, text: 'Independent provider evidence.' };
    },
  });

  assert.ok(Date.now() - startedAt < 500, 'the council must not add a second full timeout for synthesis');
  assert.equal(synthesisSignal?.aborted, true, 'the synthesis request must receive the shared deadline');
  assert.equal(result.status, 200);
  assert.equal(result.body.participantCount, 2);
  assert.equal(result.body.synthesis, null);
  assert.equal(result.body.synthesisStatus, 'not-completed');
  assert.match(result.body.unifiedConsensus, /synthesis was not completed/i);
});

const overlappingProviderCatalog = [
  { id: 'meta', models: ['shared-model', 'unique-model', 'gpt-4o'] },
  { id: 'openai', models: ['shared-model', 'gpt-4o'] },
];

test('legacy activeModels rejects shared model IDs in either provider order', () => {
  for (const availableProviders of [overlappingProviderCatalog, [...overlappingProviderCatalog].reverse()]) {
    assert.throws(() => resolveModelCouncilParticipants({
      activeModels: ['shared-model'],
      availableProviders,
    }), /ambiguous legacy model ID.*explicit provider\/model selection/i);
  }
});

test('a uniquely advertised legacy model resolves to its exact provider', () => {
  assert.deepEqual(resolveModelCouncilParticipants({
    activeModels: ['unique-model'],
    availableProviders: overlappingProviderCatalog,
  }), [{ providerId: 'meta', modelId: 'unique-model' }]);
});

test('explicit provider/model pairs can select either provider of a shared model', () => {
  for (const providerId of ['openai', 'meta']) {
    const participants = [{ providerId, modelId: 'shared-model' }];
    assert.deepEqual(resolveModelCouncilParticipants({
      participants,
      availableProviders: overlappingProviderCatalog,
    }), participants);
  }
});

test('a pinned legacy model keeps its designated provider and rejects fallback', () => {
  assert.deepEqual(resolveModelCouncilParticipants({
    activeModels: ['gpt-4o'],
    availableProviders: overlappingProviderCatalog,
  }), [{ providerId: 'openai', modelId: 'gpt-4o' }]);
  assert.throws(() => resolveModelCouncilParticipants({
    activeModels: ['gpt-4o'],
    availableProviders: [overlappingProviderCatalog[0]],
  }), /unknown provider ID: openai/i);
});

test('an unadvertised legacy model is still rejected', () => {
  assert.throws(() => resolveModelCouncilParticipants({
    activeModels: ['missing-model'],
    availableProviders: overlappingProviderCatalog,
  }), /unknown legacy model ID/i);
});
