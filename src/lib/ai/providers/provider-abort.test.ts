import './mimo.test.ts';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AnthropicProvider } from './anthropic.ts';
import { OpenAICompatibleProvider } from './openai-compatible.ts';
import { inspect } from 'node:util';
import {
  assertCompleteForAutonomousExecution,
  completionFromEvidence,
  completionEvidence,
  executionCompletionDiagnostics,
  findProviderCompletionRejection,
  IncompleteProviderResponseError,
  ProviderCompletionRejectedError,
  normalizeAnthropicStopReason,
  normalizeGeminiFinishReason,
  normalizeOpenAIFinishReason,
  reportedServedModel,
  servedModelEvidence,
} from '../completion.ts';
import { providerReliability, recordProviderIncomplete, recordProviderSuccess, snapshotProviderMetrics } from '../metrics.ts';

test('OpenAI-compatible provider forwards exact model and caller abort signal', async () => {
  const envKeys = ['GLR_TEST_OPENAI_KEY', 'GLR_TEST_OPENAI_BASE', 'GLR_TEST_OPENAI_MODEL'];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  try {
    process.env.GLR_TEST_OPENAI_KEY = 'test-key';
    process.env.GLR_TEST_OPENAI_BASE = 'https://provider.invalid/v1';
    process.env.GLR_TEST_OPENAI_MODEL = 'configured-default-model';
    let capturedInit: RequestInit | undefined;
    let capturedBody: Record<string, unknown> | null = null;
    globalThis.fetch = (async (_input, init) => {
      capturedInit = init;
      capturedBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        id: 'test-response',
        choices: [{ message: { content: 'provider abort signal forwarded' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const abortController = new AbortController();
    const provider = new OpenAICompatibleProvider({
      id: 'openai',
      name: 'OpenAI test adapter',
      apiKeyEnv: 'GLR_TEST_OPENAI_KEY',
      baseUrlEnv: 'GLR_TEST_OPENAI_BASE',
      modelEnv: 'GLR_TEST_OPENAI_MODEL',
    });
    const response = await provider.generate({
      messages: [{ role: 'user', content: 'Verify exact model and abort signal.' }],
      model: 'explicit-selected-model',
      signal: abortController.signal,
    });
    assert.equal(response.model, 'explicit-selected-model');
    assert.equal((capturedBody as Record<string, unknown> | null)?.model, 'explicit-selected-model');
    assert.equal((capturedInit as RequestInit | undefined)?.signal, abortController.signal);
    assert.equal((capturedInit as RequestInit | undefined)?.redirect, 'error');
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});

test('OpenAI-compatible profiles refuse unsafe destinations before sending credentials or prompts', async (t) => {
  const prior = process.env;
  process.env = { GLR_TEST_OPENAI_KEY: 'fixture-bearer', GLR_TEST_OPENAI_MODEL: 'fixture' };
  t.after(() => { process.env = prior; });
  const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({
    model: 'fixture', choices: [{ finish_reason: 'stop', message: { content: 'answer' } }],
  }));
  const provider = new OpenAICompatibleProvider({
    id: 'openai', name: 'fixture', apiKeyEnv: 'GLR_TEST_OPENAI_KEY',
    baseUrlEnv: 'GLR_TEST_OPENAI_BASE', modelEnv: 'GLR_TEST_OPENAI_MODEL',
  });
  const request = { messages: [{ role: 'user' as const, content: 'fixture input' }] };
  for (const endpoint of [
    'http://provider.example.invalid/v1',
    'ftp://localhost/v1',
    'http://localhost.example.invalid/v1',
    'http://2130706433/v1',
    'http://127.1/v1',
    'https://profile-user:fixture-secret@provider.example.invalid/v1',
    'https://@provider.example.invalid/v1',
    'https://provider.example.invalid/v1?api_key=fixture-secret',
    'https://provider.example.invalid/v1#fixture-secret',
    'https://provider.example.invalid/v1?',
    'https://provider.example.invalid/v1#',
    'https://provider.example.invalid\\@other.example.invalid/v1',
    'https:provider.example.invalid/v1',
  ]) {
    process.env.GLR_TEST_OPENAI_BASE = endpoint;
    await assert.rejects(provider.generate(request), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /fixture-secret|profile-user|fixture-bearer/);
      return true;
    }, 'unsafe profile must be refused: ' + endpoint.split(/[?#]/, 1)[0]);
    assert.equal(provider.status(), 'disconnected');
    assert.equal(provider.endpointUrl(), null);
  }
  assert.equal(transport.mock.callCount(), 0);
});

test('OpenAI-compatible profiles retain HTTPS gateways and literal local model endpoints', async (t) => {
  const prior = process.env;
  process.env = { GLR_TEST_OPENAI_KEY: 'fixture-bearer', GLR_TEST_OPENAI_MODEL: 'fixture' };
  t.after(() => { process.env = prior; });
  const requests: Array<{ url: string; auth: string | null }> = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
    return Response.json({ model: 'fixture', choices: [{ finish_reason: 'stop', message: { content: 'answer' } } ] });
  });
  const provider = new OpenAICompatibleProvider({
    id: 'openai', name: 'fixture', apiKeyEnv: 'GLR_TEST_OPENAI_KEY',
    baseUrlEnv: 'GLR_TEST_OPENAI_BASE', modelEnv: 'GLR_TEST_OPENAI_MODEL',
  });
  for (const endpoint of ['https://provider.example.invalid/v1', 'http://localhost:1234/v1', 'http://127.0.0.1:1234/v1', 'http://[::1]:1234/v1']) {
    process.env.GLR_TEST_OPENAI_BASE = endpoint + '/';
    assert.equal(provider.status(), 'connected');
    assert.equal((await provider.generate({ messages: [{ role: 'user', content: 'fixture input' }] })).text, 'answer');
    assert.deepEqual(requests.at(-1), { url: endpoint + '/chat/completions', auth: 'Bearer fixture-bearer' });
  }
  assert.equal(requests.length, 4);
});

test('Anthropic sends one request without following redirects and preserves cancellation', async (t) => {
  const previousKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'synthetic-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  });
  const transport = t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.signal, signal);
    return Response.json({ content: [{ type: 'text', text: 'synthetic response' }] });
  });
  const signal = new AbortController().signal;
  await new AnthropicProvider().generate({ messages: [{ role: 'user', content: 'synthetic' }], signal });
  assert.equal(transport.mock.callCount(), 1);
});

// ---------------------------------------------------------------------------
// Provider-neutral completion contract: truncated output is partial, never complete.

test('provider termination reasons normalize to one provider-neutral completion contract', () => {
  // Positive: a normal stop is the only proof of a finished answer.
  assert.deepEqual(normalizeOpenAIFinishReason('stop'), { status: 'complete', reason: 'stop', providerReason: 'stop' });
  assert.deepEqual(normalizeAnthropicStopReason('end_turn'), { status: 'complete', reason: 'stop', providerReason: 'end_turn' });
  assert.deepEqual(normalizeAnthropicStopReason('stop_sequence').status, 'complete');
  assert.deepEqual(normalizeGeminiFinishReason('STOP'), { status: 'complete', reason: 'stop', providerReason: 'STOP' });

  // Negative: every provider's output-limit stop maps to the same incomplete reason.
  for (const completion of [
    normalizeOpenAIFinishReason('length'),
    normalizeAnthropicStopReason('max_tokens'),
    normalizeGeminiFinishReason('MAX_TOKENS'),
  ]) {
    assert.equal(completion.status, 'incomplete');
    assert.equal(completion.reason, 'max_output_tokens');
  }
  assert.equal(normalizeOpenAIFinishReason('content_filter').reason, 'content_filter');
  assert.equal(normalizeOpenAIFinishReason('tool_calls').reason, 'tool_use');
  assert.equal(normalizeAnthropicStopReason('tool_use').reason, 'tool_use');
  assert.equal(normalizeAnthropicStopReason('pause_turn').reason, 'continuation_required');
  assert.equal(normalizeAnthropicStopReason('refusal').reason, 'content_filter');
  assert.equal(normalizeAnthropicStopReason('model_context_window_exceeded').reason, 'context_window');
  assert.equal(normalizeGeminiFinishReason('SAFETY').reason, 'content_filter');
  assert.equal(normalizeGeminiFinishReason('MALFORMED_FUNCTION_CALL').reason, 'tool_use');
  assert.equal(normalizeGeminiFinishReason(undefined, 'continuation-token').reason, 'continuation_required');

  // Unreported or unrecognized values are never treated as complete.
  assert.deepEqual(normalizeOpenAIFinishReason(undefined), { status: 'unknown', reason: 'unreported', providerReason: null });
  assert.deepEqual(normalizeGeminiFinishReason('FINISH_REASON_UNSPECIFIED').status, 'unknown');
  const unrecognized = normalizeOpenAIFinishReason('eos token\n<script>');
  assert.equal(unrecognized.status, 'unknown');
  assert.equal(unrecognized.providerReason, 'eos_token__script_', 'provider values are sanitized before telemetry');
  assert.equal(normalizeOpenAIFinishReason('x'.repeat(500)).providerReason?.length, 64);
  assert.equal(normalizeOpenAIFinishReason('constructor').status, 'unknown', 'prototype names are not table hits');

  // Classification uses the exact provider value; only the evidence copy is sanitized.
  const spaced = normalizeAnthropicStopReason('end turn');
  assert.equal(spaced.status, 'unknown', 'a lossy rewrite never becomes a recognized normal stop');
  assert.equal(spaced.providerReason, 'end_turn');
  assert.equal(normalizeOpenAIFinishReason(' stop ').status, 'complete', 'surrounding whitespace is not a different value');
  // OpenRouter reports an upstream interruption as `error`.
  assert.deepEqual(normalizeOpenAIFinishReason('error'), { status: 'incomplete', reason: 'provider_error', providerReason: 'error' });
  // A Gemini continuation token prevents normal completion.
  assert.deepEqual(normalizeGeminiFinishReason('STOP', 'continuation-token'), { status: 'incomplete', reason: 'continuation_required', providerReason: 'STOP' });
});

test('partial output stays readable on the error but never appears when it is logged or serialized', () => {
  const error = new IncompleteProviderResponseError({
    provider: 'openai',
    model: 'fixture',
    completion: { status: 'incomplete', reason: 'max_output_tokens', providerReason: 'length' },
    partialText: 'confidential partial output',
  });
  assert.equal(error.partialText, 'confidential partial output', 'callers that preserve it read it by name');
  assert.equal(Object.keys(error).includes('partialText'), false);
  assert.doesNotMatch(inspect(error, { depth: 5 }), /confidential partial output/);
  assert.doesNotMatch(inspect(new Error('wrapper', { cause: error }), { depth: 5 }), /confidential partial output/);
  assert.doesNotMatch(JSON.stringify(error), /confidential partial output/);
  assert.equal(findProviderCompletionRejection(new Error('wrapper', { cause: error }))?.reason, 'max_output_tokens');
});

test('completion evidence round-trips from task records; malformed evidence is not a rejection', () => {
  const completion = { status: 'incomplete' as const, reason: 'context_window' as const, providerReason: 'model_context_window_exceeded' };
  assert.deepEqual(completionFromEvidence({ artifact: 'x', ...completionEvidence(completion) }), completion);
  assert.deepEqual(completionFromEvidence(completionEvidence(undefined)), { status: 'unknown', reason: 'unreported', providerReason: null });
  assert.equal(completionFromEvidence({ completionStatus: 'done', completionReason: 'stop' }), undefined);
  assert.equal(completionFromEvidence({ completionStatus: 'incomplete' }), undefined);
  assert.equal(completionFromEvidence('incomplete'), undefined);
  assert.equal(completionFromEvidence(null), undefined);
  assert.equal(completionFromEvidence({ completionStatus: 'incomplete', completionReason: 'other', providerFinishReason: 'a b<c>' })?.providerReason, 'a_b_c_');

  const record = new ProviderCompletionRejectedError('analysis rejected', completion);
  assert.deepEqual(findProviderCompletionRejection(new Error('outer', { cause: record })), completion);
  assert.equal(findProviderCompletionRejection(new Error('provider unavailable')), undefined);
});

test('per-provider diagnostics distinguish a confirmed normal stop from an unreported one', () => {
  const confirmed = executionCompletionDiagnostics({
    executionStatus: 'success',
    completion: { status: 'complete', reason: 'stop', providerReason: 'STOP' },
  });
  const unreported = executionCompletionDiagnostics({
    executionStatus: 'success',
    completion: { status: 'unknown', reason: 'unreported', providerReason: null },
  });
  assert.deepEqual(confirmed, { executionStatus: 'success', completionStatus: 'complete', completionReason: 'stop', providerFinishReason: 'STOP' });
  assert.deepEqual(unreported, { executionStatus: 'success', completionStatus: 'unknown', completionReason: 'unreported', providerFinishReason: null });
  assert.notDeepEqual(confirmed, unreported);
  assert.equal('partialText' in confirmed || 'partialText' in unreported, false, 'partial text is only for incomplete executions');

  assert.deepEqual(executionCompletionDiagnostics({
    executionStatus: 'incomplete',
    partialText: 'partial',
    completion: { status: 'incomplete', reason: 'max_output_tokens', providerReason: 'MAX_TOKENS' },
  }), { executionStatus: 'incomplete', partialText: 'partial', completionStatus: 'incomplete', completionReason: 'max_output_tokens', providerFinishReason: 'MAX_TOKENS' });
  // An execution with no evidence (compute fallback, unavailable) reports only its status.
  assert.deepEqual(executionCompletionDiagnostics({ executionStatus: 'unavailable' }), { executionStatus: 'unavailable' });
});

test('Gemini content filtering takes precedence over continuation metadata', () => {
  for (const finishReason of ['SAFETY', 'PROHIBITED_CONTENT']) {
    const completion = normalizeGeminiFinishReason(finishReason, 'synthetic-continuation');
    const error = new IncompleteProviderResponseError({
      provider: 'gemini',
      model: 'gemini-fixture',
      completion,
      partialText: 'fixture output',
    });
    assert.deepEqual(error.completion, { status: 'incomplete', reason: 'content_filter', providerReason: finishReason });
    assert.equal(error.partialText, '');
    assert.equal(error.partialTextWithheld, true);
  }
});

test('text produced with a content-filter stop is withheld, keeping only the status and reason', async () => {
  await withOpenAITestAdapter({ message: { content: 'filtered text' }, finish_reason: 'content_filter' }, async (provider) => {
    const error = await provider.generate({ messages: [{ role: 'user', content: 'x' }] }).then(
      () => assert.fail('a filtered response must not resolve'),
      (reason: unknown) => reason,
    );
    assert.ok(error instanceof IncompleteProviderResponseError);
    assert.equal(error.partialText, '', 'filtered text is never released as partial output');
    assert.equal(error.partialTextWithheld, true);
    assert.equal(error.completion.reason, 'content_filter');
  });
});

const withOpenAITestAdapter = async (
  choice: Record<string, unknown>,
  run: (provider: OpenAICompatibleProvider) => Promise<void>,
) => {
  const envKeys = ['GLR_TEST_TRUNC_KEY', 'GLR_TEST_TRUNC_BASE', 'GLR_TEST_TRUNC_MODEL'];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  let posts = 0;
  try {
    process.env.GLR_TEST_TRUNC_KEY = 'test-key';
    process.env.GLR_TEST_TRUNC_BASE = 'https://provider.invalid/v1';
    process.env.GLR_TEST_TRUNC_MODEL = 'truncation-model';
    globalThis.fetch = (async () => {
      posts += 1;
      return Response.json({ id: 'truncation-response', choices: [choice], usage: { total_tokens: 7 } });
    }) as typeof fetch;
    await run(new OpenAICompatibleProvider({
      id: 'openai', name: 'OpenAI truncation adapter',
      apiKeyEnv: 'GLR_TEST_TRUNC_KEY', baseUrlEnv: 'GLR_TEST_TRUNC_BASE', modelEnv: 'GLR_TEST_TRUNC_MODEL',
    }));
    assert.equal(posts, 1, 'exactly one inference request; nothing is re-dispatched');
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
};

test('OpenAI-compatible truncation keeps partial text on an incomplete error, never a response', async () => {
  await withOpenAITestAdapter({ message: { content: 'partial answer' }, finish_reason: 'length' }, async (provider) => {
    const error = await provider.generate({ messages: [{ role: 'user', content: 'x' }] }).then(
      () => assert.fail('a truncated response must not resolve'),
      (reason: unknown) => reason,
    );
    assert.ok(error instanceof IncompleteProviderResponseError);
    assert.equal(error.partialText, 'partial answer');
    assert.equal(error.completion.reason, 'max_output_tokens');
    assert.equal(error.requestId, 'truncation-response');
    assert.match(error.message, /incomplete response \(output token limit reached \[length\]\)/);
  });
  await withOpenAITestAdapter({ message: { content: 'finished answer' }, finish_reason: 'stop' }, async (provider) => {
    const response = await provider.generate({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(response.text, 'finished answer');
    assert.equal(response.completion?.status, 'complete');
  });
  await withOpenAITestAdapter({ message: { content: 'unlabeled answer' } }, async (provider) => {
    const response = await provider.generate({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(response.completion?.status, 'unknown', 'an unreported reason is labeled, not assumed complete');
  });
});

test('Anthropic max_tokens truncation is incomplete with partial text and usage preserved', async (t) => {
  const previousKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'synthetic-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  });
  let stopReason = 'max_tokens';
  const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'msg-truncated',
    content: [{ type: 'text', text: 'partial claude answer' }],
    stop_reason: stopReason,
    usage: { input_tokens: 3, output_tokens: 4 },
  }));
  const error = await new AnthropicProvider().generate({ messages: [{ role: 'user', content: 'x' }] }).then(
    () => assert.fail('a truncated response must not resolve'),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof IncompleteProviderResponseError);
  assert.equal(error.partialText, 'partial claude answer');
  assert.equal(error.usage?.outputTokens, 4);
  assert.equal(transport.mock.callCount(), 1);

  stopReason = 'end_turn';
  const response = await new AnthropicProvider().generate({ messages: [{ role: 'user', content: 'x' }] });
  assert.equal(response.completion?.status, 'complete');
});

test('autonomous execution accepts only responses proven complete', () => {
  const base = { provider: 'openai', model: 'm', text: '{"plan":' };
  assert.doesNotThrow(() => assertCompleteForAutonomousExecution(
    { ...base, completion: { status: 'complete', reason: 'stop', providerReason: 'stop' } }, 'structured output'));
  for (const completion of [
    { status: 'incomplete' as const, reason: 'max_output_tokens' as const, providerReason: 'length' },
    { status: 'unknown' as const, reason: 'unreported' as const, providerReason: null },
    undefined,
  ]) {
    assert.throws(
      () => assertCompleteForAutonomousExecution({ ...base, completion }, 'structured output'),
      (error: unknown) => error instanceof IncompleteProviderResponseError
        && error.partialText === '{"plan":' && /rejected for structured output/.test(error.message),
    );
  }
});

test('early stops are recorded without lowering provider reliability', () => {
  const provider = `completion-metrics-${Date.now()}`;
  recordProviderSuccess(provider, 10);
  recordProviderIncomplete(provider, 'max_output_tokens');
  recordProviderIncomplete(provider, 'content_filter');
  assert.equal(providerReliability(provider), 1);
});

test('OpenAI-compatible wire usage is normalized and a truncated generation is costed', async (t) => {
  const previous = process.env.OPENAI_OUTPUT_COST_PER_1K;
  process.env.OPENAI_OUTPUT_COST_PER_1K = '2';
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_OUTPUT_COST_PER_1K;
    else process.env.OPENAI_OUTPUT_COST_PER_1K = previous;
  });
  await withOpenAITestAdapter({ message: { content: 'cut off' }, finish_reason: 'length' }, async (provider) => {
    const error = await provider.generate({ messages: [{ role: 'user', content: 'x' }] }).then(
      () => assert.fail('a truncated response must not resolve'),
      (reason: unknown) => reason,
    );
    assert.ok(error instanceof IncompleteProviderResponseError);
    assert.deepEqual(error.usage, { inputTokens: undefined, outputTokens: undefined, totalTokens: 7 });
  });
  const previousFetch = globalThis.fetch;
  const envKeys = ['GLR_TEST_USAGE_KEY', 'GLR_TEST_USAGE_BASE'];
  t.after(() => { globalThis.fetch = previousFetch; for (const key of envKeys) delete process.env[key]; });
  process.env.GLR_TEST_USAGE_KEY = 'test-key';
  process.env.GLR_TEST_USAGE_BASE = 'https://provider.invalid/v1';
  globalThis.fetch = (async () => Response.json({
    id: 'usage-response',
    choices: [{ message: { content: 'cut off' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 3, completion_tokens: 500, total_tokens: 503 },
  })) as typeof fetch;
  const provider = `completion-wire-cost-${Date.now()}`;
  const error = await new OpenAICompatibleProvider({
    id: provider, name: 'wire usage adapter', apiKeyEnv: 'GLR_TEST_USAGE_KEY', baseUrlEnv: 'GLR_TEST_USAGE_BASE', modelEnv: 'GLR_TEST_USAGE_MODEL',
  }).generate({ messages: [{ role: 'user', content: 'x' }], model: 'm' }).then(() => assert.fail('must not resolve'), (reason: unknown) => reason);
  assert.ok(error instanceof IncompleteProviderResponseError);
  assert.deepEqual(error.usage, { inputTokens: 3, outputTokens: 500, totalTokens: 503 });
  recordProviderIncomplete(provider, error.completion.reason, error.usage);
  const entry = snapshotProviderMetrics().find((item) => item.provider === provider);
  assert.equal(entry?.estimatedCostUsd, 1, '500 output tokens at 2 per 1K are counted');
  assert.equal(entry?.successes, 0);
});

test('billed tokens of a truncated generation are included in estimated cost', (t) => {
  const previous = process.env.OPENAI_OUTPUT_COST_PER_1K;
  process.env.OPENAI_OUTPUT_COST_PER_1K = '2';
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_OUTPUT_COST_PER_1K;
    else process.env.OPENAI_OUTPUT_COST_PER_1K = previous;
  });
  const provider = `completion-cost-${Date.now()}`;
  recordProviderIncomplete(provider, 'max_output_tokens', { outputTokens: 500 });
  const entry = snapshotProviderMetrics().find((item) => item.provider === provider);
  assert.equal(entry?.estimatedCostUsd, 1);
  assert.equal(entry?.incompletes, 1);
  assert.equal(entry?.successes, 0);
});

test('OpenAI-compatible adapters report the served model separately from the requested one', async (t) => {
  const envKeys = ['GLR_TEST_SERVED_KEY', 'GLR_TEST_SERVED_BASE', 'GLR_TEST_SERVED_MODEL'];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  });
  process.env.GLR_TEST_SERVED_KEY = 'test-key';
  process.env.GLR_TEST_SERVED_BASE = 'https://provider.invalid/v1';
  let body: Record<string, unknown> = {};
  t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  const provider = new OpenAICompatibleProvider({
    id: 'openai', name: 'OpenAI served-model adapter',
    apiKeyEnv: 'GLR_TEST_SERVED_KEY', baseUrlEnv: 'GLR_TEST_SERVED_BASE', modelEnv: 'GLR_TEST_SERVED_MODEL',
  });
  const request = { messages: [{ role: 'user' as const, content: 'x' }], model: 'gpt-4o' };

  body = { id: 'r1', model: 'gpt-4o-2024-08-06', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
  const dated = await provider.generate(request);
  assert.equal(dated.model, 'gpt-4o', 'routing still sees the requested model');
  assert.equal(dated.servedModel, 'gpt-4o-2024-08-06');

  body = { id: 'r2', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
  assert.equal((await provider.generate(request)).servedModel, undefined, 'missing stays unreported');

  body = { id: 'r3', model: 'gpt-4o-2024-08-06', choices: [{ message: { content: 'part' }, finish_reason: 'length' }] };
  const error = await provider.generate(request).then(
    () => assert.fail('a truncated response must not resolve'),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof IncompleteProviderResponseError);
  assert.equal(error.servedModel, 'gpt-4o-2024-08-06');
});

test('a served-model report is kept whole or treated as unreported, never truncated or stored malformed', async (t) => {
  const envKeys = ['GLR_TEST_MALFORMED_KEY', 'GLR_TEST_MALFORMED_BASE', 'GLR_TEST_MALFORMED_MODEL'];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  });
  process.env.GLR_TEST_MALFORMED_KEY = 'test-key';
  process.env.GLR_TEST_MALFORMED_BASE = 'https://provider.invalid/v1';
  let reported: unknown;
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'r', model: reported, choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  const provider = new OpenAICompatibleProvider({
    id: 'openai', name: 'OpenAI malformed-report adapter',
    apiKeyEnv: 'GLR_TEST_MALFORMED_KEY', baseUrlEnv: 'GLR_TEST_MALFORMED_BASE', modelEnv: 'GLR_TEST_MALFORMED_MODEL',
  });

  // A long id echoed back whole compares as the same model, not a truncated prefix.
  const longId = `org/${'m'.repeat(300)}`;
  reported = longId;
  const echoed = await provider.generate({ messages: [{ role: 'user', content: 'x' }], model: longId });
  assert.equal(echoed.servedModel, longId, 'kept whole');
  assert.equal(servedModelEvidence(longId, echoed.servedModel).servedModelVerification, 'matches');

  // Values that cannot be stored safely as evidence are unreported; the answer itself is unaffected.
  for (const malformed of ['gpt\u0000-4o', 'gpt-4o\u001b', 'gpt-\ud800-4o', 'x'.repeat(513)]) {
    reported = malformed;
    const response = await provider.generate({ messages: [{ role: 'user', content: 'x' }], model: 'gpt-4o' });
    assert.equal(response.servedModel, undefined, `malformed report is not evidence: ${JSON.stringify(malformed.slice(0, 12))}`);
    assert.equal(response.model, 'gpt-4o');
    assert.equal(response.completion?.status, 'complete');
  }
  assert.equal(reportedServedModel('  gpt-4o  '), 'gpt-4o', 'surrounding whitespace is trimmed');
});
