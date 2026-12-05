import assert from 'node:assert/strict';
import test from 'node:test';
import { githubMcpRoute } from '../src/lib/github-mcp.ts';
import { verifyLiveMrtr } from './mrtr-live-check.mjs';

test('all MRTR probe checks pass against the actual Worker route with no network or upstream quota', async (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Prompt checks must not call GitHub'));
  const requests = [];
  const evidence = await verifyLiveMrtr({ fetchImpl: (url, init) => {
    requests.push(JSON.parse(init.body));
    return githubMcpRoute(new Request(url, init), undefined);
  } });
  assert.equal(evidence.passed, 7, JSON.stringify(evidence));
  assert.equal(evidence.failed, 0);
  assert.equal(requests.length, 14);
  assert(requests.every(request => ['prompts/list', 'prompts/get'].includes(request.method)));
});
