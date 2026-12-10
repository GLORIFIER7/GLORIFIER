import { strict as assert } from 'node:assert';
import { AnthropicProvider } from './anthropic';
import { IncompleteProviderResponseError } from '../completion';
import { before, test } from 'node:test';

let assertionsCompleted = false;

before(async () => {
const originalFetch = globalThis.fetch;
const originalKey = process.env.ANTHROPIC_API_KEY;
const originalModel = process.env.ANTHROPIC_MODEL;

try {
  delete process.env.ANTHROPIC_MODEL;
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';

  const provider = new AnthropicProvider();
  assert.equal(provider.status(), 'connected');
  assert.deepEqual(provider.models(), ['claude-opus-5']);

  let captured: any = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    captured = init;
    return new Response(JSON.stringify({
      id: 'msg_test',
      content: [{ type: 'text', text: 'Claude test response' }],
      usage: { input_tokens: 12, output_tokens: 7 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const abortController = new AbortController();
  const response = await provider.generate({
    messages: [
      { role: 'system', content: 'You are a governed assistant.' },
      { role: 'user', content: 'Return a test response.' },
    ],
    temperature: 0.2,
    signal: abortController.signal,
  });

  assert.equal(response.provider, 'anthropic');
  assert.equal(response.model, 'claude-opus-5');
  assert.equal(response.text, 'Claude test response');
  assert.equal(response.usage?.totalTokens, 19);

  const body = JSON.parse(String(captured?.body));
  assert.equal(body.model, 'claude-opus-5');
  assert.equal(body.system, 'You are a governed assistant.');
  assert.equal(body.messages[0].role, 'user');
  assert.equal(body.temperature, undefined);
  assert.equal(captured?.headers?.['x-api-key'], 'test-anthropic-key');
  assert.equal(captured?.signal, abortController.signal);

  globalThis.fetch = (async () => new Response('rate limited', { status: 429 })) as typeof fetch;
  await assert.rejects(
    () => provider.generate({ messages: [{ role: 'user', content: 'test' }] }),
    (error: any) => error?.providerAvailability === 'unavailable' && error?.unavailableReason === 'rate_limited'
  );

  console.log('Anthropic provider integration tests: PASS');
} finally {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalKey;
  if (originalModel === undefined) delete process.env.ANTHROPIC_MODEL;
  else process.env.ANTHROPIC_MODEL = originalModel;
}
  assertionsCompleted = true;
});

test('existing assertions completed in setup hook', () => {
  assert.ok(assertionsCompleted, 'existing assertions completed before the test case');
});

test('Anthropic reports the served model separately and never presents the requested model as served', async (t) => {
  const originalKey = process.env.ANTHROPIC_API_KEY;
  t.after(() => {
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
  });
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  let body: Record<string, unknown> = {};
  t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  const request = { model: 'claude-opus-5', messages: [{ role: 'user' as const, content: 'test' }] };
  const reply = { id: 'msg_served', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };

  body = { ...reply, model: 'claude-opus-5-20261101' };
  const dated = await new AnthropicProvider().generate(request);
  assert.equal(dated.model, 'claude-opus-5', 'routing still sees the requested model');
  assert.equal(dated.servedModel, 'claude-opus-5-20261101', 'evidence sees the model Anthropic reported');

  body = reply;
  assert.equal((await new AnthropicProvider().generate(request)).servedModel, undefined, 'missing stays unreported');

  body = { ...reply, model: 42 };
  assert.equal((await new AnthropicProvider().generate(request)).servedModel, undefined, 'a non-string is not a report');

  body = { ...reply, model: 'claude-opus-5-20261101', stop_reason: 'max_tokens' };
  const error = await new AnthropicProvider().generate(request).then(
    () => assert.fail('max_tokens output must not resolve as complete'),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof IncompleteProviderResponseError);
  assert.equal(error.servedModel, 'claude-opus-5-20261101');
});
