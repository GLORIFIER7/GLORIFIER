import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeComputeTask, getComputeSnapshot } from '../compute/index.ts';
import { ollamaModelMatches, ollamaModelNames, ollamaOpenAIUrl, ollamaServerUrl } from './ollama-endpoint.ts';
import { discoverGlobalProviders } from './provider-discovery.ts';
import { executeThroughProviderRegistry, getProvider, isProviderReadyForInference } from './registry.ts';

test('both documented forms of the address lead to the same two interfaces', () => {
  for (const base of ['http://localhost:11434', 'http://localhost:11434/', 'http://localhost:11434/v1', ' http://localhost:11434/v1/ ', 'http://localhost:11434/v1?token=x#y']) {
    assert.equal(ollamaServerUrl(base), 'http://localhost:11434', base);
    assert.equal(ollamaOpenAIUrl(base), 'http://localhost:11434/v1', base);
  }
  assert.equal(ollamaServerUrl('http://host.test/ollama/v1'), 'http://host.test/ollama');
  assert.deepEqual(ollamaModelNames(['qwen3:latest', 'llama3:8b']), ['qwen3:latest', 'qwen3', 'llama3:8b']);
  assert.equal(ollamaModelMatches('host.test:5000/company/model', 'host.test:5000/company/model:latest'), true);
  assert.equal(ollamaModelMatches('qwen3:latest', 'qwen3:latest:latest'), false);
  assert.equal(ollamaModelMatches('qwen3:8b', 'qwen3:latest'), false);
});

// The stand-in answers exactly the paths a real Ollama server has, and 404 for everything else.
test('a local Ollama server set up as .env.example shows can be found and used', async t => {
  const keys = ['OLLAMA_AUTH_TOKEN', 'OLLAMA_BASE_URL', 'OLLAMA_MODEL', 'OLLAMA_MODELS', 'OLLAMA_AUTHORIZED', 'DATABASE_URL'] as const;
  const previous = new Map(keys.map(key => [key, process.env[key]] as const));
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  delete process.env.DATABASE_URL;
  delete process.env.OLLAMA_MODELS;
  process.env.OLLAMA_AUTH_TOKEN = 'fixture';
  process.env.OLLAMA_AUTHORIZED = 'true';
  process.env.OLLAMA_MODEL = 'qwen3';
  const seen: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'localhost:11434') throw new TypeError('fetch failed');
    seen.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    const answers: Record<string, unknown> = {
      '/api/tags': { models: [{ name: 'qwen3:latest', model: 'qwen3:latest' }] },
      '/api/generate': { model: 'qwen3', response: 'A local answer from the generate interface.', done: true, done_reason: 'stop' },
      '/v1/chat/completions': {
        id: 'chatcmpl-1', model: 'qwen3',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'A local answer from the chat interface.' } }],
      },
    };
    return url.pathname in answers ? Response.json(answers[url.pathname]) : new Response('404 page not found', { status: 404 });
  }) as typeof fetch;

  for (const base of ['http://localhost:11434/v1', 'http://localhost:11434']) {
    process.env.OLLAMA_BASE_URL = base;
    seen.length = 0;
    const entry = (await discoverGlobalProviders('ollama-endpoint-test', { persistConnections: false })).find(item => item.id === 'ollama');
    assert.equal(entry?.availability, 'available', base);
    assert.equal(isProviderReadyForInference(getProvider('ollama'), 'qwen3'), true, base);
    const chat = await executeThroughProviderRegistry({ requiredProvider: 'ollama', messages: [{ role: 'user', content: 'Hello' }] });
    assert.match(JSON.stringify(chat), /chat interface/, base);
    assert.deepEqual(getComputeSnapshot().resources.find(item => item.id === 'ollama-gpu')?.models, ['qwen3']);
    const computed = await executeComputeTask({ id: 'task-1', taskType: 'inference', objective: 'Hello' } as never);
    assert.equal(computed.text, 'A local answer from the generate interface.', base);
    assert.deepEqual([...new Set(seen)].sort(), ['GET /api/tags', 'POST /api/generate', 'POST /v1/chat/completions'], base);
  }
});
