import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import express from 'express';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import rateLimit from 'express-rate-limit';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  createA2AExpressRouter,
  configureA2AJsonRpcBodyParsing,
  type A2AExpressDependencies,
} from './a2a-v1-express';
import type { A2ACreateTaskInput, A2AListTasksInput, A2ATaskLike } from './a2a-v1';
import { createRequireAuthentication, verifyBearerToken } from './auth/backend-auth';

type RpcEnvelope = {
  jsonrpc: '2.0';
  id: string;
  method: string;
  params: Record<string, unknown>;
};

const makeTask = (
  id: string,
  input: A2ACreateTaskInput,
): A2ATaskLike => ({
  id,
  parentTaskId: input.parentTaskId ?? null,
  requesterAgentId: input.requesterAgentId,
  capability: input.capability,
  objective: input.objective,
  status: 'queued',
  updatedAt: new Date().toISOString(),
});

function makeSignedAccessToken(
  subject: string,
  issuer: string,
  audience: string,
  privateKey: KeyObject,
  keyId: string,
): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = encode({ alg: 'RS256', typ: 'JWT', kid: keyId });
  const payload = encode({
    iss: issuer,
    sub: subject,
    aud: audience,
    iat: nowSeconds - 10,
    exp: nowSeconds + 300,
  });
  const signedData = `${header}.${payload}`;
  return `${signedData}.${sign('RSA-SHA256', Buffer.from(signedData), privateKey).toString('base64url')}`;
}

async function withA2AServer(
  aliceToken: string,
  bobToken: string,
  run: (origin: string) => Promise<void>,
  _rateLimitLimit = 100,
): Promise<void> {
  const tasks = new Map<string, A2ATaskLike>();
  let nextId = 0;

  const dependencies: A2AExpressDependencies = {
    getPublicBaseUrl: () => 'https://a2a.integration.test',
    getAgentVersion: () => 'test',
    isPersistenceConfigured: () => true,
    initializePersistence: async () => {},
    createTask: async (input) => {
      const task = makeTask(`task-${++nextId}`, input);
      tasks.set(task.id, task);
      return task;
    },
    getTask: async (id, requesterAgentId) => {
      const task = tasks.get(id);
      return task?.requesterAgentId === requesterAgentId ? task : null;
    },
    listTasks: async (requesterAgentId, input: A2AListTasksInput) => {
      const matching = [...tasks.values()].filter((task) => task.requesterAgentId === requesterAgentId);
      return {
        tasks: matching.slice(0, input.pageSize),
        nextPageToken: '',
        pageSize: input.pageSize,
        totalSize: matching.length,
      };
    },
  };

  const app = express();
  configureA2AJsonRpcBodyParsing(app);
  app.use(express.json({ limit: '10mb' }));
  app.use('/api', rateLimit({
    windowMs: 60_000,
    limit: _rateLimitLimit,
    standardHeaders: true,
    legacyHeaders: false,
  }));
  // Exercise the same bearer-token verifier and authentication middleware used
  // by the backend. The integration supplies locally signed RS256 tokens and
  // a local JWKS response; no production identity provider is contacted.
  app.use('/api', createRequireAuthentication(verifyBearerToken));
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

async function postRpc(
  origin: string,
  token: string | undefined,
  envelope: RpcEnvelope,
): Promise<Response> {
  const headers = new Headers({
    'Content-Type': 'application/a2a+json',
    'A2A-Version': '1.0',
  });
  if (token !== undefined) headers.set('Authorization', `Bearer ${token}`);
  return fetch(`${origin}/api/a2a/v1`, {
    method: 'POST',
    headers,
    body: JSON.stringify(envelope),
  });
}

test('A2A authenticated exchange verifies bearer identity and scopes task lifecycle', async t => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyId = 'a2a-authenticated-exchange-test-key';
  const jwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid: keyId,
    use: 'sig',
    alg: 'RS256',
  };
  const issuer = `https://a2a-${randomUUID()}.integration.test/`;
  const audience = 'https://glorifier-api.integration.test';
  const aliceToken = makeSignedAccessToken('a2a-agent-alice', issuer, audience, privateKey, keyId);
  const bobToken = makeSignedAccessToken('a2a-agent-bob', issuer, audience, privateKey, keyId);
  const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const invalidToken = makeSignedAccessToken('a2a-agent-alice', issuer, audience, wrongKey, keyId);

  // Use the actual backend verifier, but explicitly isolate its alternate Firebase
  // path. A Firebase outage must not make an Auth0-invalid signature test flaky.
  const firebaseApp = initializeApp({ projectId: 'demo-a2a-test' });
  const firebaseVerification = t.mock.method(getAuth(firebaseApp), 'verifyIdToken', async () => {
    throw Object.assign(new Error('Fixture sign-in service unavailable'), { code: 'app/network-timeout' });
  });
  t.after(async () => {
    firebaseVerification.mock.restore();
    await deleteApp(firebaseApp);
  });
  const previousFetch = globalThis.fetch;
  const previousIssuer = process.env.AUTH0_ISSUER_BASE_URL;
  const previousAudience = process.env.AUTH0_AUDIENCE;
  process.env.AUTH0_ISSUER_BASE_URL = issuer;
  process.env.AUTH0_AUDIENCE = audience;
  globalThis.fetch = async (input, init) => {
    const requestUrl = input instanceof Request ? input.url : String(input);
    if (new URL(requestUrl).href === new URL('.well-known/jwks.json', issuer).href) {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const url = new URL(requestUrl);
    assert.equal(url.protocol, 'http:');
    assert.equal(url.hostname, '127.0.0.1', 'No external identity-provider request is allowed');
    return previousFetch(input, init);
  };

  try {
    await withA2AServer(aliceToken, bobToken, async (origin) => {
      const missing = await postRpc(origin, undefined, {
        jsonrpc: '2.0',
        id: 'missing-auth',
        method: 'SendMessage',
        params: {
          message: {
            messageId: 'message-missing-auth',
            role: 'ROLE_USER',
            parts: [{ text: 'This must not be stored.' }],
          },
        },
      });
      assert.equal(missing.status, 401);
      assert.equal(missing.headers.get('www-authenticate'), 'Bearer');

      const invalid = await postRpc(origin, invalidToken, {
        jsonrpc: '2.0',
        id: 'invalid-auth',
        method: 'SendMessage',
        params: {
          message: {
            messageId: 'message-invalid-auth',
            role: 'ROLE_USER',
            parts: [{ text: 'This must not be stored either.' }],
          },
        },
      });
      assert.equal(invalid.status, 401);
      assert.equal(invalid.headers.get('www-authenticate'), 'Bearer');
      assert.equal(firebaseVerification.mock.callCount(), 0, 'Auth0-shaped invalid tokens must not fall back to Firebase');

      const unavailable = await postRpc(origin, 'invalid-token', {
        jsonrpc: '2.0',
        id: 'unavailable-auth',
        method: 'SendMessage',
        params: {
          message: {
            messageId: 'message-unavailable-auth',
            role: 'ROLE_USER',
            parts: [{ text: 'This must not be stored during an authentication outage.' }],
          },
        },
      });
      assert.equal(unavailable.status, 503);
      assert.deepEqual(await unavailable.json(), { ok: false, error: 'Authentication unavailable' });
      assert.equal(firebaseVerification.mock.callCount(), 1);

      const submitted = await postRpc(origin, aliceToken, {
        jsonrpc: '2.0',
        id: 'alice-submit',
        method: 'SendMessage',
        params: {
          configuration: { returnImmediately: true },
          message: {
            messageId: 'alice-message-1',
            role: 'ROLE_USER',
            parts: [{ text: 'Prepare a proposal for owner review.' }],
          },
        },
      });
      assert.equal(submitted.status, 200);
      const submittedBody = await submitted.json() as {
        id: string;
        result?: { task?: { id: string; status: { state: string } } };
        error?: { code: number; message: string };
      };
      assert.equal(submittedBody.id, 'alice-submit');
      assert.equal(submittedBody.error, undefined);
      assert.equal(submittedBody.result?.task?.status.state, 'TASK_STATE_SUBMITTED');
      const taskId = submittedBody.result?.task?.id;
      assert.ok(taskId, 'authenticated SendMessage must return the task identifier');

      const aliceRead = await postRpc(origin, aliceToken, {
        jsonrpc: '2.0',
        id: 'alice-get',
        method: 'GetTask',
        params: { id: taskId },
      });
      assert.equal(aliceRead.status, 200);
      const aliceBody = await aliceRead.json() as {
        result?: { id: string; status: { state: string } };
        error?: { code: number };
      };
      assert.equal(aliceBody.error, undefined);
      assert.equal(aliceBody.result?.id, taskId);
      assert.equal(aliceBody.result?.status.state, 'TASK_STATE_SUBMITTED');

      const bobRead = await postRpc(origin, bobToken, {
        jsonrpc: '2.0',
        id: 'bob-get-alice-task',
        method: 'GetTask',
        params: { id: taskId },
      });
      const bobBody = await bobRead.json() as { error?: { code: number; message: string } };
      assert.equal(bobRead.status, 200);
      assert.equal(bobBody.error?.code, -32001, 'a different verified identity must not read Alice task details');
      assert.equal(bobBody.error?.message, 'Task not found.');

      const aliceList = await postRpc(origin, aliceToken, {
        jsonrpc: '2.0',
        id: 'alice-list',
        method: 'ListTasks',
        params: { pageSize: 10 },
      });
      const aliceListBody = await aliceList.json() as { result?: { tasks: Array<{ id: string }> } };
      assert.deepEqual(aliceListBody.result?.tasks.map((task) => task.id), [taskId]);

      const bobList = await postRpc(origin, bobToken, {
        jsonrpc: '2.0',
        id: 'bob-list',
        method: 'ListTasks',
        params: { pageSize: 10 },
      });
      const bobListBody = await bobList.json() as { result?: { tasks: Array<{ id: string }> } };
      assert.deepEqual(bobListBody.result?.tasks, []);
    });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousIssuer === undefined) delete process.env.AUTH0_ISSUER_BASE_URL;
    else process.env.AUTH0_ISSUER_BASE_URL = previousIssuer;
    if (previousAudience === undefined) delete process.env.AUTH0_AUDIENCE;
    else process.env.AUTH0_AUDIENCE = previousAudience;
  }
});

test('A2A integration harness rate-limits repeated unauthorized requests', async () => {
  const envelope = (id: string): RpcEnvelope => ({
    jsonrpc: '2.0',
    id,
    method: 'SendMessage',
    params: {
      message: {
        messageId: id,
        role: 'ROLE_USER',
        parts: [{ text: 'This unauthorized request must not be stored.' }],
      },
    },
  });

  await withA2AServer('', '', async (origin) => {
    const first = await postRpc(origin, undefined, envelope('rate-limit-first'));
    const second = await postRpc(origin, undefined, envelope('rate-limit-second'));

    assert.equal(first.status, 401, 'the first request must reach bearer authentication');
    assert.equal(second.status, 429, 'repeated unauthorized requests must be rate-limited');
  }, 1);
});
