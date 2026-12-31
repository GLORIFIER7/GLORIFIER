import assert from 'node:assert/strict';
import test from 'node:test';
import type { AIRequest } from '../types.ts';
import { mimoProvider, prepareMiMoChat } from './mimo.ts';

const request = (): AIRequest => ({
  model: 'mimo-v2.6-flash', maxTokens: 16, messages: [{ role: 'user', content: 'offline fixture' }],
});
const receipt = () => ({
  id: 'offline_01', object: 'chat.completion', model: 'mimo-v2.6-flash',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok', tool_calls: null } }],
  usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
});

test('MiMo direct calls refuse before inspecting a prompt or calling fetch', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fetch'); });
  const input = request();
  Object.defineProperty(input, 'messages', { get() { throw new Error('unexpected prompt read'); } });
  await assert.rejects(mimoProvider.generate(input), /^Error: mimo_zero_cost_unverified$/);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(mimoProvider.status(), 'unavailable');
  assert.deepEqual(mimoProvider.models(), []);
});

test('MiMo pins direct POST, one unresolved header reference and bounded text fields', () => {
  const input = Object.assign(request(), {
    baseUrl: 'https://attacker.invalid/', headers: { Authorization: 'canary' }, stream: true,
    tools: ['web_search'], temperature: 0,
  });
  Object.assign(input.messages[0], { toJSON: () => 'canary' });
  const plan = prepareMiMoChat(input);
  assert.equal(plan.url, 'https://api.xiaomimimo.com/v1/chat/completions');
  assert.equal(plan.method, 'POST');
  assert.equal(plan.redirect, 'error');
  assert.deepEqual(plan.headers, { 'Content-Type': 'application/json' });
  assert.deepEqual(plan.auth, { header: 'api-key', secretRef: 'MIMO_API_KEY' });
  assert.equal(Object.isFrozen(plan) && Object.isFrozen(plan.auth) && Object.isFrozen(plan.headers), true);
  assert.deepEqual(JSON.parse(plan.body), {
    model: input.model, messages: request().messages, max_completion_tokens: 16,
    temperature: 0, stream: false, thinking: { type: 'disabled' },
  });
  assert.doesNotMatch(JSON.stringify(plan), /canary|attacker|Authorization/);
});

test('MiMo requires exact model, bounded tokens, text and supported temperature', () => {
  for (const model of [undefined, 'auto', ' mimo-v2.6-flash', 'mimo-v2-flash', 'mimo-v2.6-flash:free']) {
    assert.throws(() => prepareMiMoChat({ ...request(), model }), /mimo_invalid_contract/);
  }
  for (const maxTokens of [undefined, 0, -1, 1.5, 131073, Infinity, NaN]) {
    assert.throws(() => prepareMiMoChat({ ...request(), maxTokens }), /mimo_invalid_contract/);
  }
  for (const temperature of [-1, 1.51, NaN, Infinity]) {
    assert.throws(() => prepareMiMoChat({ ...request(), temperature }), /mimo_invalid_contract/);
  }
  for (const messages of [[], [{ role: 'tool', content: 'x' }], [{ role: 'user', content: ' ' }],
    [{ role: 'user', content: 'x'.repeat(65537) }], Array(129).fill(request().messages[0])]) {
    assert.throws(() => prepareMiMoChat({ ...request(), messages } as AIRequest), /mimo_invalid_contract/);
  }
});

test('MiMo decodes exact served identity, request ID, finish and usage against the original snapshot', () => {
  for (const model of ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed']) {
    const input = { ...request(), model };
    const plan = prepareMiMoChat(input);
    input.model = 'changed';
    assert.deepEqual(plan.decode(200, JSON.stringify({ ...receipt(), model })), {
      provider: 'mimo', model, servedModel: model, text: 'ok', requestId: 'offline_01',
      completion: { status: 'complete', reason: 'stop', providerReason: 'stop' },
      usage: { inputTokens: 9, outputTokens: 2, totalTokens: 11 },
    });
  }
});

test('MiMo rejects missing, fractional, over-budget, unsafe and contradictory usage', () => {
  const { decode } = prepareMiMoChat(request());
  const valid = receipt().usage;
  for (const usage of [undefined, null, {}, { ...valid, total_tokens: undefined }, { ...valid, total_tokens: 12 },
    { ...valid, prompt_tokens: '9' }, { ...valid, prompt_tokens: 9.5, total_tokens: 11.5 },
    { ...valid, completion_tokens: -1, total_tokens: 8 }, { ...valid, completion_tokens: 17, total_tokens: 26 },
    { ...valid, prompt_tokens: 2 ** 53, total_tokens: 2 ** 53 + 2 }]) {
    assert.throws(() => decode(200, JSON.stringify({ ...receipt(), usage })), /mimo_invalid_contract/);
  }
});

test('MiMo withholds missing or substituted identity, ambiguous output, tool turns and incomplete text', () => {
  const { decode } = prepareMiMoChat(request());
  const choice = receipt().choices[0];
  const changes = [
    { model: undefined }, { model: 'mimo-v2.6-pro' }, { model: 'mimo-v2.6-flash ' },
    { id: undefined }, { id: 'bad id' }, { object: 'chat.completion.chunk' }, { error: 'canary' },
    { choices: [] }, { choices: [choice, choice] },
    ...[undefined, 'length', 'content_filter', 'tool_calls', ' stop', 'unknown'].map(finish_reason =>
      ({ choices: [{ ...choice, finish_reason }] })),
    ...[{ content: ' ' }, { role: 'user' }, { tool_calls: [{}] }, { refusal: 'no' }].map(patch =>
      ({ choices: [{ ...choice, message: { ...choice.message, ...patch } }] })),
  ];
  for (const patch of changes) {
    assert.throws(() => decode(200, JSON.stringify({ ...receipt(), ...patch })), /^Error: mimo_invalid_contract$/);
  }
});

test('MiMo rejects redirects, HTTP failures and malformed bodies without echoing raw data', () => {
  const { decode } = prepareMiMoChat(request());
  for (const status of [301, 307, 401, 402, 403, 429, 500, 503]) {
    assert.throws(() => decode(status, 'private-canary'), /^Error: mimo_http_failure$/);
  }
  assert.throws(() => decode(200, 'private-canary'), /^Error: mimo_invalid_json$/);
  assert.throws(() => decode(200, 'x'.repeat(1048577)), /mimo_invalid_contract/);
});

test('MiMo rejects pre-cancelled work and ignores late evidence', () => {
  const controller = new AbortController();
  const input = { ...request(), signal: controller.signal };
  const plan = prepareMiMoChat(input);
  assert.equal(plan.signal, controller.signal);
  controller.abort('private-canary');
  assert.throws(() => prepareMiMoChat(input), /^Error: mimo_aborted$/);
  assert.throws(() => plan.decode(200, JSON.stringify(receipt())), /^Error: mimo_aborted$/);
});
