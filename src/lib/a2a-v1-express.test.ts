import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  createA2AExpressRouter,
  configureA2AJsonRpcBodyParsing,
  type A2AExpressDependencies,
} from './a2a-v1-express';
import type { A2ATaskLike } from './a2a-v1';
import { verifyAgentCardSignature, type PublicSigningJwk } from './a2a-agent-card-signature';
import { test } from 'node:test';

test('a2a-v1-express regression suite', async () => {
const task = (overrides: Partial<A2ATaskLike> = {}): A2ATaskLike => ({
  id: 'express-a2a-task',
  parentTaskId: null,
  requesterAgentId: 'express-test-user',
  capability: 'a2a-message-intake',
  objective: 'Review this request',
  status: 'queued',
  updatedAt: '2026-10-30T00:00:00.000Z',
  ...overrides,
});

async function withServer(
  dependencies: A2AExpressDependencies,
  run: (origin: string) => Promise<void>,
  authUid: string | null = 'express-test-user',
): Promise<void> {
  const app = express();
  configureA2AJsonRpcBodyParsing(app);
  app.use(express.json({ limit: '10mb' }));
  app.use((req, _res, next) => {
    if (authUid !== null) (req as typeof req & { auth?: { uid?: string } }).auth = authUid ? { uid: authUid } : {}; 
    next();
  });
  app.use(createA2AExpressRouter(dependencies));

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

const baseDependencies = (): A2AExpressDependencies => ({
  getPublicBaseUrl: () => 'https://glorifier.glorifier.workers.dev',
  getAgentVersion: () => '0.2.1',
  isPersistenceConfigured: () => true,
  initializePersistence: async () => {},
  createTask: async (input) => task({
    requesterAgentId: input.requesterAgentId,
    objective: input.objective,
  }),
  getTask: async () => null,
  listTasks: async (requesterAgentId, input) => ({
    tasks: [],
    nextPageToken: '',
    pageSize: input.pageSize,
    totalSize: requesterAgentId === 'express-test-user' ? 0 : 999,
  }),
});

async function assertUnsupportedProtocolVersion(origin: string, version?: string): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (version !== undefined) headers.set('A2A-Version', version);
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'SendMessage', params: {} }),
  });
  assert.equal(response.status, 400);
  // The JSON-RPC binding reports this as error -32009 (A2A 1.0 sections 5.4 and
  // 9.5); problem+json belongs to the HTTP+JSON binding, which is not offered.
  assert.equal(response.headers.get('content-type')?.split(';')[0], 'application/json');
  const body = await response.json() as {
    jsonrpc: string; id: unknown; result?: unknown;
    error?: { code: number; data?: Array<Record<string, unknown>> };
  };
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(body.id, 91, 'the caller can correlate the refusal with its request');
  assert.equal(body.result, undefined);
  assert.equal(body.error?.code, -32009);
  assert.deepEqual(body.error?.data, [{
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason: 'VERSION_NOT_SUPPORTED',
    domain: 'a2a-protocol.org',
    metadata: { supportedVersions: '1.0' },
  }]);
}

function postAgentMessage(
  origin: string,
  requestId: string,
  version = '1.0',
  contentType = 'application/json',
): Promise<Response> {
  return fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': contentType, 'A2A-Version': version },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: requestId,
      method: 'SendMessage',
      params: { configuration: { returnImmediately: true }, message: { messageId: requestId, role: 'ROLE_USER', parts: [{ text: 'Test' }] } },
    }),
  });
}


await withServer(baseDependencies(), async (origin) => {
  const cardResponse = await fetch(`${origin}/.well-known/agent-card.json`);
  assert.equal(cardResponse.status, 200);
  const card = await cardResponse.json() as {
    name: string;
    supportedInterfaces: Array<{ url: string; protocolBinding: string; protocolVersion: string }>;
  };
  assert.equal(card.name, 'GLORIFIER Services');
  assert.deepEqual(card.supportedInterfaces, [{
    url: 'https://glorifier.glorifier.workers.dev/api/a2a/v1',
    protocolBinding: 'JSONRPC',
    protocolVersion: '1.0',
  }]);

  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'express-send-1',
      method: 'SendMessage',
      params: { configuration: { returnImmediately: true }, message: { messageId: 'express-message-1', role: 'ROLE_USER', parts: [{ text: 'Review this request' }] } },
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { id: string; result?: { task: { id: string; status: { state: string } } } };
  assert.equal(body.id, 'express-send-1');
  assert.equal(body.result?.task.id, 'express-a2a-task');
  assert.equal(body.result?.task.status.state, 'TASK_STATE_AUTH_REQUIRED');
});

await withServer(baseDependencies(), async (origin) => {
  for (const configuration of [undefined, { returnImmediately: false }]) {
    const response = await fetch(`${origin}/api/a2a/v1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 'blocking-intake', method: 'SendMessage',
        params: { configuration, message: { messageId: 'blocking-msg', role: 'ROLE_USER', parts: [{ text: 'Review only' }] } },
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { id: string; error?: unknown; result?: { task: { status: { state: string } } } };
    assert.equal(body.id, 'blocking-intake');
    assert.equal(body.error, undefined);
    assert.equal(body.result?.task.status.state, 'TASK_STATE_AUTH_REQUIRED', 'a sender that waits is told what it waits for');
  }
});

await withServer({
  ...baseDependencies(),
  listTasks: async (requesterAgentId, input) => ({
    tasks: [task({ requesterAgentId, status: 'running' })],
    nextPageToken: 'next-page',
    pageSize: input.pageSize,
    totalSize: 4,
  }),
}, async (origin) => {
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'express-list-1',
      method: 'ListTasks',
      params: { pageSize: 1, status: 'TASK_STATE_WORKING' },
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    id: string;
    result?: { tasks: Array<{ status: { state: string } }>; nextPageToken: string; pageSize: number; totalSize: number };
  };
  assert.equal(body.id, 'express-list-1');
  assert.equal(body.result?.tasks[0].status.state, 'TASK_STATE_WORKING');
  assert.equal(body.result?.nextPageToken, 'next-page');
  assert.equal(body.result?.pageSize, 1);
  assert.equal(body.result?.totalSize, 4);
});

await withServer(baseDependencies(), async (origin) => {
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'list-no-auth', method: 'ListTasks', params: {} }),
  });
  const body = await response.json() as { error?: { code: number } };
  assert.equal(body.error?.code, -32603, 'task listing must fail closed without authenticated identity');
}, null);

await withServer({
  ...baseDependencies(),
  isPersistenceConfigured: () => false,
  initializePersistence: async () => { throw new Error('Agent Card must not initialize database'); },
}, async (origin) => {
  const response = await fetch(`${origin}/.well-known/agent-card.json`);
  assert.equal(response.status, 200, 'public discovery metadata must remain available when the database is unavailable');
  const card = await response.json() as { name: string };
  assert.equal(card.name, 'GLORIFIER Services');
});

// Discovery is cacheable only after revalidation, and signed when the owner
// provisions the same key that the edge Worker uses.
await withServer(baseDependencies(), async (origin) => {
  const cardUrl = `${origin}/.well-known/agent-card.json`;
  const response = await fetch(cardUrl);
  assert.match(response.headers.get('cache-control') ?? '', /max-age=0, must-revalidate/);
  const etag = response.headers.get('etag');
  assert.ok(etag);
  assert.equal('signatures' in (await response.json() as object), false);
  const unchanged = await fetch(cardUrl, { headers: { 'If-None-Match': etag } });
  assert.equal(unchanged.status, 304);
  assert.equal((await fetch(`${origin}/.well-known/agent-card-jwks.json`)).status, 404);
});

const signingPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const signingJwk = JSON.stringify({ ...await crypto.subtle.exportKey('jwk', signingPair.privateKey), kid: 'backend-card-key' });
await withServer({ ...baseDependencies(), getAgentCardSigningKey: () => signingJwk }, async (origin) => {
  const card = await (await fetch(`${origin}/.well-known/agent-card.json`)).json();
  const jwks = await (await fetch(`${origin}/.well-known/agent-card-jwks.json`)).json() as { keys: PublicSigningJwk[] };
  assert.equal(jwks.keys.length, 1);
  assert.equal('d' in jwks.keys[0], false);
  assert.deepEqual(await verifyAgentCardSignature(card, [{ kid: 'backend-card-key', jwk: jwks.keys[0] }]),
    { valid: true, kid: 'backend-card-key' });
});
await withServer({ ...baseDependencies(), getAgentCardSigningKey: () => '{"kty":"EC"}' }, async (origin) => {
  assert.equal((await fetch(`${origin}/.well-known/agent-card.json`)).status, 503, 'a broken key must not fall back to an unsigned card');
});

await withServer(baseDependencies(), (origin) => assertUnsupportedProtocolVersion(origin, '0.3'));

await withServer(baseDependencies(), (origin) => assertUnsupportedProtocolVersion(origin));

await withServer(baseDependencies(), async (origin) => {
  const response = await postAgentMessage(origin, 'a2a-preferred-media-type', '1.0', 'application/a2a+json');
  assert.equal(response.status, 200,
    'the A2A 1.0.1 preferred application/a2a+json media type must be parsed and accepted by the backend');
  const body = await response.json() as { id?: string; result?: { task?: { id?: string } }; error?: { code: number } };
  assert.equal(body.id, 'a2a-preferred-media-type');
  assert.equal(body.result?.task?.id, 'express-a2a-task');
  assert.equal(body.error, undefined);
});

await withServer(baseDependencies(), async (origin) => {
  const response = await postAgentMessage(origin, 'patch-version', '1.0.1');
  assert.equal(response.status, 200, 'a compatible 1.0 patch version must pass protocol negotiation');
  const body = await response.json() as { id?: string; error?: { code: number } };
  assert.equal(body.id, 'patch-version');
  assert.equal(body.error, undefined);
});

await withServer(baseDependencies(), async (origin) => {
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: 'true',
  });
  assert.equal(response.status, 200, 'JSON primitives must reach JSON-RPC packet validation');
  const body = await response.json() as { error?: { code: number; message: string } };
  assert.equal(body.error?.code, -32600, 'a valid JSON primitive is a JSON-RPC Invalid Request, not an Express parser error');
});


await withServer(baseDependencies(), async (origin) => {
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: '{"jsonrpc":"2.0","id":',
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('content-type')?.split(';')[0], 'application/json');
  const body = await response.json() as { error?: { code: number } };
  assert.equal(body.error?.code, -32700, 'malformed JSON must use the JSON-RPC parse-error envelope');
});

await withServer(baseDependencies(), async (origin) => {
  const oversized = JSON.stringify({ jsonrpc: '2.0', id: 'large', method: 'SendMessage', params: { message: { messageId: 'large', role: 'ROLE_USER', parts: [{ text: 'x'.repeat(66_000) }] } } });
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: oversized,
  });
  assert.equal(response.status, 413);
  assert.equal(response.headers.get('content-type')?.split(';')[0], 'application/json');
  const body = await response.json() as { error?: { code: number } };
  assert.equal(body.error?.code, -32602, 'oversized JSON-RPC bodies must not leak an HTML parser error');
});

await withServer({
  ...baseDependencies(),
  initializePersistence: async () => { throw new Error('a refused media type must not reach the database'); },
}, async (origin) => {
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'A2A-Version': '1.0' },
    body: '{}',
  });
  assert.equal(response.status, 415);
  const body = await response.json() as { error?: { code: number } };
  assert.equal(body.error?.code, -32005, 'a wrong media type is ContentTypeNotSupportedError');
});

await withServer({
  ...baseDependencies(),
  createTask: async () => { throw new Error('createTask must not run without authenticated requester identity'); },
}, async (origin) => {
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'missing-uid', method: 'SendMessage', params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'No identity' }] } } }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { error?: { code: number } };
  assert.equal(body.error?.code, -32603, 'missing auth uid must fail closed as a JSON-RPC error');
}, '');

await withServer({
  ...baseDependencies(),
  getTask: async () => task({ requesterAgentId: 'someone-else' }),
}, async (origin) => {
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'foreign-task', method: 'GetTask', params: { id: 'express-a2a-task' } }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { error?: { code: number } };
  assert.equal(body.error?.code, -32001, 'GetTask must hide a task owned by another requester');
});

await withServer({
  ...baseDependencies(),
  getTask: async () => task({ requesterAgentId: 'express-test-user' }),
}, async (origin) => {
  const response = await fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'own-task', method: 'GetTask', params: { id: 'express-a2a-task' } }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { error?: { code: number }; result?: { id: string } };
  assert.equal(body.error, undefined);
  assert.equal(body.result?.id, 'express-a2a-task');
});

await withServer({
  ...baseDependencies(),
  cancelTask: async (id, requesterAgentId) => {
    if (requesterAgentId !== 'express-test-user') return null;
    if (id === 'queued-task') return { task: task({ id, status: 'canceled' }), transitioned: true };
    if (id === 'running-task') return { task: task({ id, status: 'running' }), transitioned: false };
    if (id === 'canceled-task') return { task: task({ id, status: 'canceled' }), transitioned: false };
    return null;
  },
}, async (origin) => {
  const canceled = await fetch(origin + '/api/a2a/v1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'cancel-queued', method: 'CancelTask', params: { id: 'queued-task' } }),
  });
  assert.equal(canceled.status, 200);
  const canceledBody = await canceled.json() as { error?: { code: number }; result?: { status: { state: string } } };
  assert.equal(canceledBody.error, undefined);
  assert.equal(canceledBody.result?.status.state, 'TASK_STATE_CANCELED');

  const running = await fetch(origin + '/api/a2a/v1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'cancel-running', method: 'CancelTask', params: { id: 'running-task' } }),
  });
  assert.equal(running.status, 200);
  const runningBody = await running.json() as { error?: { code: number }; result?: unknown };
  assert.equal(runningBody.error?.code, -32002);
  assert.equal(runningBody.result, undefined);

  const repeated = await fetch(origin + '/api/a2a/v1', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'cancel-repeat', method: 'CancelTask', params: { id: 'canceled-task' } }),
  });
  assert.equal(repeated.status, 200);
  const repeatedBody = await repeated.json() as { error?: { code: number }; result?: unknown };
  assert.equal(repeatedBody.error?.code, -32002);
  assert.equal(repeatedBody.result, undefined);
});

await withServer({
  ...baseDependencies(),
  initializePersistence: async () => { throw new Error('database initialization failed'); },
  createTask: async () => { throw new Error('createTask must not run after init failure'); },
}, async (origin) => {
  const response = await postAgentMessage(origin, 'init-failure');
  assert.equal(response.status, 503);
  const body = await response.json() as { id?: string; error?: { code: number; data?: unknown } };
  assert.equal(body.id, 'init-failure', 'a client must be able to match the failure to its request');
  assert.equal(body.error?.code, -32000);
  assert.deepEqual(body.error?.data, [{
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason: 'A2A_PERSISTENCE_UNAVAILABLE',
    domain: 'a2a-protocol.org',
  }]);
});

await withServer({
  ...baseDependencies(),
  createTask: async () => { throw new Error('durable database write failed'); },
}, async (origin) => {
  const response = await postAgentMessage(origin, 'write-failure');
  assert.equal(response.status, 200);
  const body = await response.json() as { error?: { code: number }; result?: unknown };
  assert.equal(body.error?.code, -32603);
  assert.equal(body.result, undefined);
});

  const requesterAgentId = 'express-test-user';
  const terminalTask = task({
    id: 'express-terminal-replay-task',
    parentTaskId: 'express-terminal-context',
    requesterAgentId,
    status: 'completed',
  });
  const created: Array<{ parentTaskId?: string }> = [];
  const dependencies: A2AExpressDependencies = {
    ...baseDependencies(),
    getTask: async (id, requester) =>
      id === terminalTask.id && requester === requesterAgentId ? terminalTask : null,
    getTaskForIdempotencyKey: async (messageId, requester) => {
      assert.equal(messageId, 'express-terminal-replay-message');
      assert.equal(requester, requesterAgentId);
      return terminalTask;
    },
    createTask: async (input) => {
      created.push(input);
      return terminalTask;
    },
  };

  await withServer(dependencies, async (origin) => {
    const response = await fetch(`${origin}/api/a2a/v1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'express-terminal-replay',
        method: 'SendMessage',
        params: {
          configuration: { returnImmediately: true },
          message: {
            messageId: 'express-terminal-replay-message',
            role: 'ROLE_USER',
            taskId: terminalTask.id,
            contextId: 'express-terminal-context',
            parts: [{ text: 'Replay the original terminal task request' }],
          },
        },
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as {
      result?: { task?: { id?: string } };
      error?: { code: number };
    };
    assert.equal(body.error, undefined);
    assert.equal(body.result?.task?.id, terminalTask.id);
    assert.equal(created.length, 1);
    assert.equal(created[0].parentTaskId, 'express-terminal-context');
  });

console.log('A2A Express endpoint regression tests passed.');
});

