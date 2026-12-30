import assert from 'node:assert/strict';
import {
  A2A_PROTOCOL_VERSION,
  isCompatibleA2AProtocolVersion,
  isAuthorizedA2AExecution,
  buildA2AAgentCard,
  createA2AJsonRpcHandler,
  toA2ATask,
  A2A_UNKNOWN_OUTCOME_ERROR,
  type A2ATaskLike,
  type A2ACreateTaskInput,
  type A2AJsonRpcResponse,
  type A2AListTasksInput,
} from './a2a-v1';
import { test } from 'node:test';
import './a2a-message-media.test.ts';

const baseTask = (overrides: Partial<A2ATaskLike> = {}): A2ATaskLike => ({
  id: 'a2a-task-1',
  parentTaskId: null,
  requesterAgentId: 'user-123',
  capability: 'a2a-message-intake',
  objective: 'Review this proposal',
  status: 'queued',
  updatedAt: '2026-10-30T00:00:00.000Z',
  ...overrides,
});

const createTestHandler = () => {
  const created: A2ACreateTaskInput[] = [];
  const existing = baseTask({ status: 'running', requesterAgentId: 'verified-user-42' });
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-42',
    createTask(input) {
      created.push(input);
      return baseTask({ requesterAgentId: input.requesterAgentId, objective: input.objective, parentTaskId: input.parentTaskId || null });
    },
    getTask(id) {
      return id === existing.id ? existing : null;
    },
    listTasks: async (input) => ({
      tasks: [existing],
      nextPageToken: '',
      pageSize: input.pageSize,
      totalSize: 1,
    }),
  });
  return { created, existing, handler };
};

await test('A2A protocol never publishes a failed task result as an artifact', () => {
  const base = {
    id: 'a2a-task-failed-partial',
    requesterAgentId: 'requester',
    capability: 'research',
    objective: 'long report',
    updatedAt: '2026-12-09T00:00:00.000Z',
  };
  const failed = toA2ATask({
    ...base,
    status: 'failed',
    result: { partialArtifact: 'half a report', completionStatus: 'incomplete' },
    error: 'Provider response was incomplete',
  } as A2ATaskLike);
  assert.deepEqual(failed.artifacts, [], 'partial output stays internal evidence, not an artifact');
  const completed = toA2ATask({ ...base, status: 'completed', result: { artifact: 'full report' }, evidenceId: 'ev-1' } as A2ATaskLike);
  assert.equal(completed.artifacts.length, 1);
});

await test('A2A v1 Agent Card advertises a valid protocol and requires owner approval', () => {
  const card = buildA2AAgentCard('https://glorifier.glorifier.workers.dev', '0.2.1', true);
  const defaultCard = buildA2AAgentCard('https://glorifier.glorifier.workers.dev');
  assert.equal(defaultCard.securitySchemes.oauth2, undefined);
  assert.deepEqual(defaultCard.securityRequirements, [{ schemes: { bearer: { list: [] } } }]);

  assert.equal(A2A_PROTOCOL_VERSION, '1.0');
  assert.equal(isCompatibleA2AProtocolVersion('1.0'), true);
  assert.equal(isCompatibleA2AProtocolVersion('1.0.1'), true,
    'patch versions remain compatible within the same major/minor protocol');
  assert.equal(isCompatibleA2AProtocolVersion('1.0.12'), true);
  assert.equal(isCompatibleA2AProtocolVersion('1.1'), false);
  assert.equal(isCompatibleA2AProtocolVersion('1.0.invalid'), false);
  assert.equal(isCompatibleA2AProtocolVersion(undefined), false,
    'omitted protocol version defaults to unsupported 0.3');

  assert.equal(isAuthorizedA2AExecution(false, 'approved'), false,
    'caller-supplied approval is never sufficient without verified owner identity');
  assert.equal(isAuthorizedA2AExecution(true, 'pending'), false,
    'owner identity alone is not an approval');
  assert.equal(isAuthorizedA2AExecution(true, 'approved'), true,
    'execution requires authenticated owner identity and explicit approval');
  assert.equal(isAuthorizedA2AExecution(true, 'APPROVED'), false,
    'approval values must match the exact tested token');
  assert.equal(isAuthorizedA2AExecution(true, ['approved']), false,
    'array coercion must not satisfy the approval gate');

  assert.equal(card.name, 'GLORIFIER Services');
  assert.equal(card.version, '0.2.1');
  assert.deepEqual(card.supportedInterfaces, [{
    url: 'https://glorifier.glorifier.workers.dev/api/a2a/v1',
    protocolBinding: 'JSONRPC',
    protocolVersion: '1.0',
  }]);
  assert.equal(card.capabilities.streaming, false);
  assert.equal(card.capabilities.pushNotifications, false);
  assert.deepEqual(card.defaultInputModes, ['text/plain', 'application/json']);
  assert.deepEqual(card.defaultOutputModes, ['application/json']);
  assert.ok(card.skills.some((skill) => skill.id === 'governed-task-intake'));
  assert.ok(card.securitySchemes.bearer.httpAuthSecurityScheme);
  assert.deepEqual(card.securityRequirements, [{ schemes: { bearer: { list: [] } } }, { schemes: { oauth2: { list: ['a2a:tasks'] } } }]);
  assert.equal(card.securitySchemes.oauth2!.oauth2SecurityScheme.flows.clientCredentials.tokenUrl, 'https://glorifier.glorifier.workers.dev/api/a2a/oauth/token');
  assert.equal(card.securitySchemes.oauth2!.oauth2SecurityScheme.oauth2MetadataUrl, 'https://glorifier.glorifier.workers.dev/.well-known/oauth-authorization-server');
  assert.deepEqual(
    card.securityRequirements.flatMap((requirement) => Object.keys(requirement.schemes)).sort(),
    Object.keys(card.securitySchemes).sort(),
    'every security requirement must reference a declared Agent Card security scheme',
  );

  assert.throws(() => buildA2AAgentCard('http://example.com'), /HTTPS/);
  assert.throws(() => buildA2AAgentCard('https://user:pass@example.com'), /credentials/);
  assert.throws(() => buildA2AAgentCard('https://example.com/path'), /origin/);
});


await test('A2A SendMessage returns an exact retry after the referenced task becomes terminal', async () => {
  const requesterAgentId = 'verified-user-terminal-retry';
  const messageId = 'terminal-replay-message';
  const terminalTask = baseTask({
    id: 'terminal-child-task',
    parentTaskId: 'stable-context-1',
    requesterAgentId,
    status: 'completed',
  });
  const created: A2ACreateTaskInput[] = [];
  const handler = createA2AJsonRpcHandler({
    requesterAgentId,
    createTask: async (input) => {
      created.push(input);
      return terminalTask;
    },
    getTask: async (id) => id === terminalTask.id ? terminalTask : null,
    getTaskForIdempotencyKey: async (key, requester) => {
      assert.equal(key, messageId);
      assert.equal(requester, requesterAgentId);
      return terminalTask;
    },
    listTasks: async (input) => ({ tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 }),
  });

  const replay = await handler({
    jsonrpc: '2.0',
    id: 'terminal-retry-1',
    method: 'SendMessage',
    params: {
      message: {
        messageId,
        role: 'ROLE_USER',
        taskId: terminalTask.id,
        contextId: 'stable-context-1',
        parts: [{ text: 'The original follow-up message' }],
      },
    },
  });

  assert.equal(replay.error, undefined,
    'an authenticated exact retry must return its original task even after the task becomes terminal');
  assert.equal(created.length, 1, 'the retry still goes through the durable idempotency verifier');
  assert.equal(created[0].parentTaskId, 'stable-context-1');

  let attemptedCreate = false;
  const newMessageHandler = createA2AJsonRpcHandler({
    requesterAgentId,
    createTask: async () => {
      attemptedCreate = true;
      throw new Error('new messages must not be appended to terminal tasks');
    },
    getTask: async (id) => id === terminalTask.id ? terminalTask : null,
    getTaskForIdempotencyKey: async () => null,
    listTasks: async (input) => ({ tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 }),
  });
  const newMessage = await newMessageHandler({
    jsonrpc: '2.0',
    id: 'terminal-new-1',
    method: 'SendMessage',
    params: {
      message: {
        messageId: 'new-message-after-terminal',
        role: 'ROLE_USER',
        taskId: terminalTask.id,
        contextId: 'stable-context-1',
        parts: [{ text: 'A genuinely new follow-up' }],
      },
    },
  });
  assert.equal((newMessage.error as { code: number }).code, -32004);
  assert.equal(attemptedCreate, false,
    'terminal lifecycle protection must still reject a new message before durable task creation');
});

await test('A2A SendMessage rejects oversized idempotency message IDs', async () => {
  const { created, handler } = createTestHandler();
  const response = await handler({
    jsonrpc: '2.0',
    id: 'oversized-message-id',
    method: 'SendMessage',
    params: {
      message: {
        messageId: 'm'.repeat(257),
        role: 'ROLE_USER',
        parts: [{ text: 'must not create a task' }],
      },
    },
  });
  assert.equal((response.error as { code: number }).code, -32602);
  assert.equal(created.length, 0, 'invalid replay identifiers must not reach durable task creation');
});

await test('A2A SendMessage creates a task for the authenticated requester', async () => {
  const { created, handler } = createTestHandler();
  const submit = await handler({
    jsonrpc: '2.0',
    id: 'request-1',
    method: 'SendMessage',
    params: {
      message: {
        messageId: 'message-1',
        role: 'ROLE_USER',
        parts: [{ text: 'Review this proposal' }],
      },
    },
  });

  assert.equal(submit.id, 'request-1');
  assert.equal(submit.error, undefined);
  const submittedTask = (submit.result as {
    task: {
      id: string;
      status: {
        state: string;
        message: { role: string; contextId: string; taskId: string; parts: Array<{ text: string }> };
      };
    };
  }).task;
  assert.equal(submittedTask.id, 'a2a-task-1');
  assert.equal(submittedTask.status.state, 'TASK_STATE_SUBMITTED');
  assert.match(submittedTask.status.message.parts[0].text, /human approval/i);
  assert.equal(submittedTask.status.message.role, 'ROLE_AGENT');
  assert.equal(submittedTask.status.message.contextId, 'a2a-task-1');
  assert.equal(submittedTask.status.message.taskId, 'a2a-task-1');
  assert.equal(created.length, 1);
  assert.equal(created[0].requesterAgentId, 'verified-user-42');
  assert.equal(created[0].capability, 'a2a-message-intake');
  assert.equal(created[0].objective, 'Review this proposal');
  assert.equal(created[0].idempotencyKey, 'message-1',
    'the authenticated SendMessage messageId must flow into durable idempotency');
});

await test('A2A GetTask returns only tasks owned by the authenticated requester', async () => {
  const { existing, handler } = createTestHandler();
  const getTask = await handler({
    jsonrpc: '2.0',
    id: 2,
    method: 'GetTask',
    params: { id: existing.id },
  });
  assert.equal((getTask.result as { status: { state: string } }).status.state, 'TASK_STATE_WORKING');
  assert.equal(getTask.id, 2);

  const privateTaskHandler = createA2AJsonRpcHandler({
    requesterAgentId: 'other-user',
    createTask: () => { throw new Error('not used'); },
    getTask: () => existing,
    listTasks: async (input) => ({ tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 }),
  });
  const crossUserTask = await privateTaskHandler({
    jsonrpc: '2.0',
    id: 22,
    method: 'GetTask',
    params: { id: existing.id },
  });
  assert.equal((crossUserTask.error as { code: number }).code, -32001,
    'task lookup must not disclose a different user task');

  const missingTask = await handler({
    jsonrpc: '2.0',
    id: 3,
    method: 'GetTask',
    params: { id: 'missing' },
  });
  assert.equal((missingTask.error as { code: number }).code, -32001);
});

await test('A2A JSON-RPC rejects invalid message roles, parts, and disabled push configuration', async () => {
  const { handler } = createTestHandler();

  const invalidRole = await handler({
    jsonrpc: '2.0',
    id: 4,
    method: 'SendMessage',
    params: { message: { messageId: 'x', role: 'ROLE_AGENT', parts: [{ text: 'hello' }] } },
  });
  assert.equal((invalidRole.error as { code: number }).code, -32602);

  const invalidParts = await handler({
    jsonrpc: '2.0',
    id: 5,
    method: 'SendMessage',
    params: { message: { messageId: 'x', role: 'ROLE_USER', parts: [] } },
  });
  assert.equal((invalidParts.error as { code: number }).code, -32602);

  const conflictingPartContent = await handler({
    jsonrpc: '2.0',
    id: 51,
    method: 'SendMessage',
    params: {
      message: {
        messageId: 'conflict',
        role: 'ROLE_USER',
        parts: [{ text: 'do not drop data', data: { confidential: true } }],
      },
    },
  });
  assert.equal((conflictingPartContent.error as { code: number }).code, -32602,
    'A2A Part oneof must reject multiple content fields');

  const unsupportedPushConfig = await handler({
    jsonrpc: '2.0',
    id: 52,
    method: 'SendMessage',
    params: {
      message: { messageId: 'push', role: 'ROLE_USER', parts: [{ text: 'notify me' }] },
      configuration: { taskPushNotificationConfig: { url: 'https://client.invalid/webhook' } },
    },
  });
  assert.equal((unsupportedPushConfig.error as { code: number }).code, -32003,
    'the current A2A 1.0 push configuration field must be rejected when push is disabled');
});

await test('A2A SendMessage accepts every JSON value supported by Part.data', async () => {
  const { created, handler } = createTestHandler();
  const values: unknown[] = [
    { nested: { enabled: true }, tags: ['a', 'b'] },
    ['first', 2, false, null],
    'structured scalar',
    42,
    0,
    true,
    false,
    null,
  ];

  for (const [index, value] of values.entries()) {
    const response = await handler({
      jsonrpc: '2.0',
      id: 'data-' + index,
      method: 'SendMessage',
      params: {
        message: {
          messageId: 'data-message-' + index,
          role: 'ROLE_USER',
          parts: [{ data: value, mediaType: 'application/json' }],
        },
      },
    });

    assert.equal(response.error, undefined, 'valid JSON data value at index ' + index + ' must be accepted');
    const stored = created[index].input as { parts: Array<{ data: unknown; mediaType: string }> };
    assert.deepEqual(stored.parts[0].data, value, 'the original JSON value must be preserved');
    assert.equal(stored.parts[0].mediaType, 'application/json');
    assert.equal(created[index].objective, JSON.stringify(value),
      'the governed task objective must preserve the full JSON value without lossy coercion');
  }
  assert.equal(created.length, values.length);
});

await test('A2A SendMessage continues a requester-owned task inside its stable context', async () => {
  const { existing, created, handler } = createTestHandler();
  const continued = await handler({
    jsonrpc: '2.0',
    id: 'continue-1',
    method: 'SendMessage',
    params: {
      message: {
        messageId: 'follow-up-1',
        role: 'ROLE_USER',
        taskId: existing.id,
        contextId: existing.id,
        parts: [{ text: 'Add this clarification' }],
      },
    },
  });
  assert.equal(continued.error, undefined);
  assert.equal(created.length, 1);
  assert.equal(created[0].parentTaskId, existing.id);
  const task = (continued.result as { task: { contextId: string } }).task;
  assert.equal(task.contextId, existing.id);
});

await test('A2A SendMessage rejects foreign and terminal task continuations', async () => {
  const { existing } = createTestHandler();
  const foreign = createA2AJsonRpcHandler({
    requesterAgentId: 'other-user',
    createTask: () => { throw new Error('must not create a task'); },
    getTask: () => existing,
    listTasks: async (input) => ({ tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 }),
  });
  const denied = await foreign({
    jsonrpc: '2.0', id: 61, method: 'SendMessage',
    params: { message: { messageId: 'foreign-follow-up', role: 'ROLE_USER', taskId: existing.id, parts: [{ text: 'no' }] } },
  });
  assert.equal((denied.error as { code: number }).code, -32001);

  const terminal = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-42',
    createTask: () => { throw new Error('terminal tasks cannot be resumed'); },
    getTask: () => ({ ...existing, status: 'completed' }),
    listTasks: async (input) => ({ tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 }),
  });
  const rejected = await terminal({
    jsonrpc: '2.0', id: 62, method: 'SendMessage',
    params: { message: { messageId: 'terminal-follow-up', role: 'ROLE_USER', taskId: existing.id, parts: [{ text: 'no' }] } },
  });
  assert.equal((rejected.error as { code: number }).code, -32004);

  const canceledTask = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-42',
    createTask: () => { throw new Error('canceled tasks cannot be resumed'); },
    getTask: () => ({ ...existing, status: 'canceled' }),
    listTasks: async (input) => ({ tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 }),
  });
  const canceledFollowUp = await canceledTask({
    jsonrpc: '2.0', id: 65, method: 'SendMessage',
    params: { message: { messageId: 'canceled-follow-up', role: 'ROLE_USER', taskId: existing.id, parts: [{ text: 'no' }] } },
  });
  assert.equal((canceledFollowUp.error as { code: number }).code, -32004,
    'canceled tasks are terminal and must reject follow-up messages');
});

await test('A2A SendMessage maps idempotency conflicts to invalid params', async () => {
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-42',
    createTask: async (input) => {
      assert.equal(input.idempotencyKey, 'duplicate-message-1');
      const conflict = new Error('messageId already belongs to different content');
      conflict.name = 'A2AIdempotencyConflictError';
      throw conflict;
    },
    getTask: async () => null,
    listTasks: async (input) => ({
      tasks: [],
      nextPageToken: '',
      pageSize: input.pageSize,
      totalSize: 0,
    }),
  });

  const response = await handler({
    jsonrpc: '2.0',
    id: 'conflict-1',
    method: 'SendMessage',
    params: {
      message: {
        messageId: 'duplicate-message-1',
        role: 'ROLE_USER',
        parts: [{ text: 'Different payload for an existing message ID' }],
      },
    },
  });

  assert.equal(response.result, undefined);
  assert.deepEqual(response.error, {
    code: -32602,
    message: 'messageId was already used with different content.',
  });
});

await test('A2A ListTasks returns a bounded requester-scoped page with stable result fields', async () => {
  const existing = baseTask({ status: 'running', result: { secret: 'only include when requested' } });
  let received: unknown;
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-42',
    createTask: () => { throw new Error('not used'); },
    getTask: () => existing,
    listTasks: async (input) => {
      received = input;
      return { tasks: [existing], nextPageToken: 'next-cursor', pageSize: input.pageSize, totalSize: 3 };
    },
  });
  const page = await handler({
    jsonrpc: '2.0', id: 63, method: 'ListTasks',
    params: { pageSize: 2, pageToken: 'prior-cursor', status: 'TASK_STATE_WORKING', contextId: 'a2a-context' },
  });
  assert.equal(page.error, undefined);
  assert.deepEqual(received, {
    pageSize: 2,
    pageToken: 'prior-cursor',
    contextId: 'a2a-context',
    statuses: ['running', 'degraded'],
  });
  const result = page.result as { tasks: Array<{ status: { state: string } }>; nextPageToken: string; pageSize: number; totalSize: number };
  assert.equal(result.tasks[0].status.state, 'TASK_STATE_WORKING');
  assert.equal(Object.hasOwn(result.tasks[0], 'artifacts'), false, 'list results omit the artifacts field unless requested');
  assert.equal(result.nextPageToken, 'next-cursor');
  assert.equal(result.pageSize, 2);
  assert.equal(result.totalSize, 3);

  const invalid = await handler({
    jsonrpc: '2.0', id: 64, method: 'ListTasks',
    params: { pageSize: 101 },
  });
  assert.equal((invalid.error as { code: number }).code, -32602);
});

await test('A2A ListTasks only includes the artifacts field for explicit opt-in', async () => {
  const withOutput = baseTask({ result: 'literal artifact' });
  const withoutOutput = baseTask({ id: 'no-artifact', result: undefined });
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-42',
    createTask: () => { throw new Error('not used'); },
    getTask: () => withOutput,
    listTasks: (input) => ({ tasks: [withOutput, withoutOutput], nextPageToken: '', pageSize: input.pageSize, totalSize: 2 }),
  });

  for (const params of [{}, { includeArtifacts: false }, { includeArtifacts: true }]) {
    const response = await handler({ jsonrpc: '2.0', id: 1, method: 'ListTasks', params });
    assert.equal(response.error, undefined);
    const { tasks } = response.result as { tasks: Array<{ artifacts?: unknown[] }> };
    assert.equal(tasks.length, 2);
    const optedIn = params.includeArtifacts === true;
    assert.deepEqual(tasks.map((task) => Object.hasOwn(task, 'artifacts')), [optedIn, optedIn]);
    if (optedIn) {
      assert.deepEqual(tasks[0].artifacts, toA2ATask(withOutput).artifacts);
      assert.deepEqual(tasks[1].artifacts, []);
    }
  }
});

await test('A2A ListTasks rejects inherited object keys before calling persistence', async () => {
  let calls = 0;
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-42',
    createTask: () => { throw new Error('unexpected create'); },
    getTask: () => null,
    listTasks: (input) => {
      calls++;
      return { tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 };
    },
  });
  for (const status of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'UNKNOWN']) {
    const response = await handler({ jsonrpc: '2.0', id: 1, method: 'ListTasks', params: { status } });
    assert.equal(response.error?.code, -32602);
  }
  assert.equal(calls, 0);
  const valid = await handler({ jsonrpc: '2.0', id: 2, method: 'ListTasks', params: { status: 'TASK_STATE_WORKING' } });
  assert.equal(valid.error, undefined);
  assert.equal(calls, 1);
});

await test('A2A ListTasks rejects rolled-over calendar dates before storage and preserves valid filters', async () => {
  const observed: Array<string | undefined> = [];
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-42',
    createTask: () => { throw new Error('unexpected create'); },
    getTask: () => null,
    listTasks: (input) => {
      observed.push(input.statusTimestampAfter);
      return { tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 };
    },
  });
  const list = (statusTimestampAfter: string) => handler({
    jsonrpc: '2.0', id: 1, method: 'ListTasks', params: { statusTimestampAfter },
  });
  for (const date of ['2026-02-29T00:00:00Z', '2026-04-31T23:00:00-04:00', '1900-02-29T00:00:00Z', '2026-12-31T24:00:00Z', '2026-02-29t00:00:00z', '2026-04-30 00:00:00Z', '2026-04-30T00:00:00zz']) {
    assert.equal((await list(date)).error?.code, -32602, date);
  }
  assert.deepEqual(observed, []);
  // RFC 3339 permits lowercase "t" and "z".
  const validDates = ['2024-02-29T23:59:59.123+05:45', '2000-02-29T00:00:00Z', '2026-04-30T00:00:00Z', '2026-04-30t00:00:00z', '2026-04-30t12:00:00+02:00'];
  for (const date of validDates) assert.equal((await list(date)).error, undefined, date);
  assert.deepEqual(observed, validDates);
});

await test('A2A ListTasks reports storage failures as internal errors without leaking details', async () => {
  for (const failure of [new Error('postgresql://private:credential@database.invalid/tasks'), 'private driver payload']) {
    const handler = createA2AJsonRpcHandler({
      requesterAgentId: 'verified-user-42',
      createTask: () => { throw new Error('not used'); },
      getTask: () => null,
      listTasks: async () => { throw failure; },
    });
    const response = await handler({ jsonrpc: '2.0', id: 'list-outage', method: 'ListTasks', params: {} });
    assert.deepEqual(response, {
      jsonrpc: '2.0', id: 'list-outage',
      error: { code: -32603, message: 'Task listing is temporarily unavailable.' },
    });
  }
});

await test('A2A ListTasks retains invalid-params errors for rejected pagination tokens', async () => {
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-42',
    createTask: () => { throw new Error('not used'); },
    getTask: () => null,
    listTasks: () => { throw Object.assign(new Error('private cursor content'), { name: 'A2AInvalidPageTokenError' }); },
  });
  const response = await handler({ jsonrpc: '2.0', id: 65, method: 'ListTasks', params: { pageToken: 'invalid' } });
  assert.deepEqual(response, {
    jsonrpc: '2.0', id: 65,
    error: { code: -32602, message: 'The task page token or filter is invalid.' },
  });
});

await test('A2A JSON-RPC rejects unsupported methods and invalid protocol versions', async () => {
  const { existing, handler } = createTestHandler();

  const unknownMethod = await handler({
    jsonrpc: '2.0',
    id: 7,
    method: 'NotAnA2AMethod',
    params: {},
  });
  assert.equal((unknownMethod.error as { code: number }).code, -32601);

  const invalidVersion = await handler({
    jsonrpc: '1.0',
    id: 8,
    method: 'GetTask',
    params: { id: existing.id },
  });
  assert.equal((invalidVersion.error as { code: number }).code, -32600);
});

await test('A2A CancelTask scopes atomic cancellation to the authenticated requester', async () => {
  const requester = 'verified-user-42';
  const queued = baseTask({ id: 'queued-cancel', requesterAgentId: requester, status: 'queued' });
  const running = baseTask({ id: 'running-cancel', requesterAgentId: requester, status: 'running' });
  const foreignQueued = baseTask({ id: 'foreign-cancel', requesterAgentId: 'other-user', status: 'queued' });
  const cancellationRequests: Array<{ id: string; requesterAgentId: string }> = [];
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: requester,
    createTask: () => { throw new Error('not used'); },
    getTask: (id) => [queued, running, foreignQueued].find((task) => task.id === id) || null,
    listTasks: async (input) => ({ tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 }),
    cancelTask: async (id, requesterAgentId) => {
      cancellationRequests.push({ id, requesterAgentId });
      const task = [queued, running, foreignQueued].find((candidate) => candidate.id === id);
      if (!task || task.requesterAgentId !== requesterAgentId) return null;
      if (task.status !== 'queued') return { task, transitioned: false };
      task.status = 'canceled';
      return { task, transitioned: true };
    },
  });

  const canceled = await handler({
    jsonrpc: '2.0', id: 'cancel-1', method: 'CancelTask', params: { id: queued.id },
  });
  assert.equal(canceled.error, undefined);
  assert.equal((canceled.result as { status: { state: string } }).status.state, 'TASK_STATE_CANCELED');

  const active = await handler({
    jsonrpc: '2.0', id: 'cancel-2', method: 'CancelTask', params: { id: running.id },
  });
  assert.equal((active.error as { code: number }).code, -32002,
    'running tasks must not be reported canceled when the provider cannot be interrupted');

  const foreign = await handler({
    jsonrpc: '2.0', id: 'cancel-3', method: 'CancelTask', params: { id: foreignQueued.id },
  });
  assert.equal((foreign.error as { code: number }).code, -32001,
    'foreign task IDs must not reach an unscoped cancellation implementation');

  const missing = await handler({
    jsonrpc: '2.0', id: 'cancel-4', method: 'CancelTask', params: { id: 'not-owned' },
  });
  assert.equal((missing.error as { code: number }).code, -32001);

  const malformed = await handler({
    jsonrpc: '2.0', id: 'cancel-5', method: 'CancelTask', params: { id: ' ' },
  });
  assert.equal((malformed.error as { code: number }).code, -32602);

  const repeated = await handler({ jsonrpc: '2.0', id: 'cancel-repeat', method: 'CancelTask', params: { id: queued.id } });
  assert.equal(repeated.error?.code, -32002);
  assert.equal(repeated.result, undefined);

  assert.equal(cancellationRequests.length, 5, 'malformed task IDs must not reach cancellation');
  assert.ok(cancellationRequests.every((request) => request.requesterAgentId === requester),
    'every cancellation request must carry the authenticated requester identity');
});

await test('A2A JSON-RPC enforces the inclusive text limit and rejects unsupported file parts', async () => {
  const { handler } = createTestHandler();

  const oversized = await handler({
    jsonrpc: '2.0',
    id: 9,
    method: 'SendMessage',
    params: {
      message: {
        messageId: 'large',
        role: 'ROLE_USER',
        parts: [{ text: 'x'.repeat(20_001) }],
      },
    },
  });
  assert.equal((oversized.error as { code: number }).code, -32602);

  const exactTextLimit = await handler({
    jsonrpc: '2.0',
    id: 53,
    method: 'SendMessage',
    params: {
      message: {
        messageId: 'exact-limit',
        role: 'ROLE_USER',
        parts: [{ text: 'x'.repeat(20_000) }],
      },
    },
  });
  assert.equal(exactTextLimit.error, undefined,
    'the inclusive 20,000-character message limit must be accepted');
  assert.equal(
    (exactTextLimit.result as { task: { status: { state: string } } }).task.status.state,
    'TASK_STATE_SUBMITTED',
  );

  const unsupportedFilePart = await handler({
    jsonrpc: '2.0',
    id: 54,
    method: 'SendMessage',
    params: {
      message: {
        messageId: 'file-part',
        role: 'ROLE_USER',
        parts: [{ raw: 'YWJj', mediaType: 'application/octet-stream', filename: 'input.bin' }],
      },
    },
  });
  assert.equal((unsupportedFilePart.error as { code: number }).code, -32005,
    'unadvertised file parts must be rejected rather than silently discarded');
});

await test('A2A task status maps failures and governance blocks without exposing diagnostics', () => {
  assert.equal(toA2ATask(baseTask({ status: 'completed' })).status.state, 'TASK_STATE_COMPLETED');

  const failedTaskView = toA2ATask(baseTask({
    status: 'failed',
    error: 'Upstream provider credential rejected: secret details',
  }));
  assert.equal(failedTaskView.status.message.parts[0].text, 'The task failed.');
  assert.ok(!JSON.stringify(failedTaskView).includes('credential rejected'),
    'provider diagnostics must not leak through A2A task status');

  const blockedTaskView = toA2ATask(baseTask({
    status: 'blocked',
    error: 'Internal policy implementation details',
  }));
  assert.equal(blockedTaskView.status.message.parts[0].text,
    'The task was blocked by GLORIFIER governance.');

  assert.equal(toA2ATask(baseTask({ status: 'failed', error: 'provider unavailable' })).status.state, 'TASK_STATE_FAILED');
  assert.equal(toA2ATask(baseTask({ status: 'blocked' })).status.state, 'TASK_STATE_REJECTED');
  assert.equal(toA2ATask(baseTask({ status: 'degraded' })).status.state, 'TASK_STATE_WORKING');
});

await test('A2A never calls a task rejected when it may have run', async () => {
  // Rejected tells a caller that nothing ran, so it may send the same work twice.
  const unknown = toA2ATask(baseTask({ status: 'blocked', error: A2A_UNKNOWN_OUTCOME_ERROR }));
  assert.equal(unknown.status.state, 'TASK_STATE_FAILED');
  assert.equal(unknown.status.message.parts[0].text,
    'The outcome of this task is unknown and it may have run. Check before sending it again.');
  assert.ok(!JSON.stringify(unknown).includes(A2A_UNKNOWN_OUTCOME_ERROR), 'the internal note stays internal');
  assert.deepEqual(unknown.artifacts, []);

  // The list filters have to agree with the state that a task shows.
  const asked: Record<string, unknown> = {};
  let state = '';
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-unknown-outcome',
    createTask: () => { throw new Error('unexpected task admission'); },
    getTask: () => null,
    listTasks: (input) => {
      asked[state] = input.statuses;
      return { tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 };
    },
  });
  for (state of ['TASK_STATE_FAILED', 'TASK_STATE_REJECTED']) {
    assert.equal((await handler({ jsonrpc: '2.0', id: state, method: 'ListTasks', params: { status: state } })).error, undefined);
  }
  assert.deepEqual(asked, { TASK_STATE_FAILED: ['failed', 'unknown-outcome'], TASK_STATE_REJECTED: ['blocked'] });
});

await test('A2A JSON-RPC waits for durable creation and reports persistence failures', async () => {
  const { existing } = createTestHandler();
  let finishDurableCreate!: (task: A2ATaskLike) => void;
  const durableCreate = new Promise<A2ATaskLike>((resolve) => {
    finishDurableCreate = resolve;
  });
  const asyncCreateHandler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-async',
    createTask: async () => durableCreate,
    getTask: async (id) => id === existing.id ? existing : null,
    listTasks: async (input) => ({ tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 }),
  });

  let responseSettled = false;
  const pendingAcknowledgement = asyncCreateHandler({
    jsonrpc: '2.0',
    id: 23,
    method: 'SendMessage',
    params: { message: { messageId: 'async-message', role: 'ROLE_USER', parts: [{ text: 'Durably record this' }] } },
  }).then((response) => {
    responseSettled = true;
    return response;
  });
  await Promise.resolve();
  assert.equal(responseSettled, false,
    'SendMessage must not acknowledge before durable task creation resolves');

  finishDurableCreate(baseTask({
    requesterAgentId: 'verified-user-async',
    objective: 'Durably record this',
  }));
  const asyncCreated = await pendingAcknowledgement;
  const asyncSubmittedTask = (asyncCreated.result as {
    task: { status: { state: string; message: { parts: Array<{ text: string }> } } };
  }).task;
  assert.equal(asyncSubmittedTask.status.state, 'TASK_STATE_SUBMITTED');
  assert.match(asyncSubmittedTask.status.message.parts[0].text, /human approval/i);

  const persistenceFailureHandler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-async',
    createTask: async () => { throw new Error('database write failed'); },
    getTask: async () => null,
    listTasks: async (input) => ({ tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 }),
  });
  const persistenceFailure = await persistenceFailureHandler({
    jsonrpc: '2.0',
    id: 24,
    method: 'SendMessage',
    params: { message: { messageId: 'failed-write', role: 'ROLE_USER', parts: [{ text: 'Do not acknowledge me' }] } },
  });
  assert.equal((persistenceFailure.error as { code: number }).code, -32603);
  assert.equal(persistenceFailure.result, undefined,
    'failed durable writes must not return a successful task acknowledgement');
  console.log('A2A 1.0 JSON-RPC contract tests passed.');
});

await test('A2A distinguishes unsupported media from malformed messages without creating tasks', async () => {
  const { handler, created } = createTestHandler();
  const send = (parts: unknown[]) => handler({
    jsonrpc: '2.0', id: 81, method: 'SendMessage',
    params: { message: { role: 'ROLE_USER', messageId: 'media-regression', parts } },
  });
  for (const part of [
    {raw:'YWJj',mediaType:'application/octet-stream'},
    {url:'https://example.invalid/file',mediaType:'image/png'},
    {text:'hello',mediaType:'image/png'},
    {data:{ok:true},mediaType:'text/plain'},
  ]) {
    const response = await send([part]);
    assert.equal(response.id, 81);
    assert.equal(response.error?.code, -32005);
    assert.equal(response.result, undefined);
  }
  for (const parts of [
    [{text:'x',raw:'YWJj'}],
    [{raw:3}],
    [{text:'x',mediaType:7}],
    [{raw:'YWJj'},{text:3}],
  ]) {
    assert.equal((await send(parts)).error?.code, -32602);
  }
  assert.equal(created.length, 0);
  assert.equal((await send([{text:'hello',mediaType:'Text/Plain; charset=utf-8'}])).error, undefined);
  assert.equal(created.length, 1);
});

await test('A2A SendMessage rejects malformed configuration before creating a task', async () => {
  const { handler, created } = createTestHandler();
  for (const configuration of [null, [], 'invalid', 1, false, { returnImmediately: null }, { returnImmediately: 'true' }, { returnImmediately: 1 }, { returnImmediately: [] }]) {
    const response = await handler({
      jsonrpc: '2.0',
      id: 'invalid-config',
      method: 'SendMessage',
      params: {
        message: { messageId: 'invalid-config-message', role: 'ROLE_USER', parts: [{ text: 'Review this proposal' }] },
        configuration,
      },
    });
    assert.equal(response.error?.code, -32602, JSON.stringify(configuration));
    assert.equal(created.length, 0, 'invalid input must not create a task');
  }
});

await test('A2A dispatch rejects inherited method names without admitting tasks', async () => {
  const { handler, created } = createTestHandler();
  for (const method of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const response = await handler({ jsonrpc: '2.0', id: method, method, params: {} });
    assert.equal(response.error?.code, -32601, method);
    assert.equal(response.id, method);
  }
  assert.equal(created.length, 0);
});

// A2A 1.0 section 3.3.4: a capability that the Agent Card declares as false has
// its own error. -32601 would say that the protocol has no such method.
await test('A2A methods for undeclared capabilities return their own protocol errors', async () => {
  const { handler, created } = createTestHandler();
  const { capabilities } = buildA2AAgentCard('https://glorifier.example');
  assert.deepEqual(capabilities, { streaming: false, pushNotifications: false, extendedAgentCard: false });
  const expected: Array<[number, string[]]> = [
    [-32003, ['CreateTaskPushNotificationConfig', 'GetTaskPushNotificationConfig',
      'ListTaskPushNotificationConfigs', 'DeleteTaskPushNotificationConfig']],
    [-32004, ['SendStreamingMessage', 'SubscribeToTask', 'GetExtendedAgentCard']],
  ];
  for (const [code, methods] of expected) {
    for (const method of methods) {
      const response = await handler({ jsonrpc: '2.0', id: method, method, params: {} });
      assert.equal(response.error?.code, code, method);
      assert.equal(response.id, method);
      assert.equal(response.result, undefined);
    }
  }
  assert.equal(created.length, 0);
});

await test('A2A ListTasks passes a fresh status array to persistence for each request', async () => {
  const observed: unknown[][] = [];
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'verified-user-filter-isolation',
    createTask: () => { throw new Error('unexpected task admission'); },
    getTask: () => null,
    listTasks: (input) => {
      assert.ok(input.statuses);
      observed.push([...input.statuses]);
      input.statuses.length = 0;
      return { tasks: [], nextPageToken: '', pageSize: input.pageSize, totalSize: 0 };
    },
  });
  const request = { jsonrpc: '2.0', id: 'status-isolation', method: 'ListTasks', params: { status: 'TASK_STATE_WORKING' } };
  assert.equal(typeof (await handler(request)).error, 'undefined');
  assert.equal(typeof (await handler(request)).error, 'undefined');
  assert.deepEqual(observed, [['running', 'degraded'], ['running', 'degraded']]);
});

await test('an intake that needs the owner answers every sender with a task that waits for approval', async () => {
  const stored = new Map<string, A2ATaskLike>();
  let created = 0;
  let listed: A2AListTasksInput | undefined;
  const handler = createA2AJsonRpcHandler({
    requesterAgentId: 'intake-user',
    queuedTasksNeedApproval: true,
    createTask(input) {
      const key = String(input.idempotencyKey);
      if (!stored.has(key)) {
        created += 1;
        stored.set(key, baseTask({ id: key, requesterAgentId: input.requesterAgentId }));
      }
      return stored.get(key)!;
    },
    getTask: (id) => stored.get(id) ?? null,
    listTasks: (input) => {
      listed = input;
      return { tasks: [...stored.values()], nextPageToken: '', pageSize: 50, totalSize: stored.size };
    },
  });
  const call = (method: string, params: unknown) => handler({ jsonrpc: '2.0', id: 'intake', method, params });
  const send = (messageId: string, configuration?: unknown, taskId?: string) => call('SendMessage', {
    message: { messageId, role: 'ROLE_USER', parts: [{ text: 'Owner review only' }], ...(taskId ? { taskId } : {}) },
    ...(configuration === undefined ? {} : { configuration }),
  });
  const stateOf = (response: A2AJsonRpcResponse) => (response.result as { task?: { status: { state: string } } } | undefined)?.task?.status.state;

  // Invalid requests are still refused before anything is stored.
  assert.equal((await send('m0', { returnImmediately: 'true' })).error?.code, -32602);
  assert.equal((await send('m0', { taskPushNotificationConfig: {} })).error?.code, -32003);
  assert.equal((await send('m0', undefined, 'unavailable-task')).error?.code, -32001);
  assert.equal(created, 0);

  // A2A 1.0 section 3.2.2: a waiting send may return in this interrupted state, and only there or at the end.
  for (const [index, configuration] of [undefined, {}, { returnImmediately: false }, { returnImmediately: true }].entries()) {
    const response = await send(`m${index}`, configuration);
    assert.equal(stateOf(response), 'TASK_STATE_AUTH_REQUIRED');
    const { status } = (response.result as { task: { status: { message: { parts: Array<{ text: string }> } } } }).task;
    assert.match(status.message.parts[0].text, /owner/, 'section 7.6.1: the message explains the missing approval');
  }
  assert.equal(created, 4);

  // Every way of reading the task gives the state that the send gave.
  assert.equal(((await call('GetTask', { id: 'm0' })).result as { status: { state: string } }).status.state, 'TASK_STATE_AUTH_REQUIRED');
  const states = ((await call('ListTasks', { status: 'TASK_STATE_AUTH_REQUIRED' })).result as { tasks: Array<{ status: { state: string } }> }).tasks;
  assert.deepEqual(listed?.statuses, ['queued']);
  assert.deepEqual([...new Set(states.map(task => task.status.state))], ['TASK_STATE_AUTH_REQUIRED']);
  listed = undefined;
  assert.deepEqual((await call('ListTasks', { status: 'TASK_STATE_SUBMITTED', pageSize: 5 })).result,
    { tasks: [], nextPageToken: '', pageSize: 5, totalSize: 0 }, 'no task of this intake is merely submitted');
  assert.equal(listed, undefined);

  // The same message again: a decided request is not a new one, and a waiting sender never gets a task in progress.
  stored.set('m0', baseTask({ id: 'm0', requesterAgentId: 'intake-user', status: 'canceled' }));
  assert.equal(stateOf(await send('m0')), 'TASK_STATE_CANCELED');
  for (const status of ['running', 'degraded'] as const) {
    stored.set('m1', baseTask({ id: 'm1', requesterAgentId: 'intake-user', status }));
    assert.equal((await send('m1')).error?.code, -32004);
    assert.equal(stateOf(await send('m1', { returnImmediately: true })), 'TASK_STATE_WORKING');
  }
  assert.equal(created, 4);
});
