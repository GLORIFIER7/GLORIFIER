import { strict as assert } from 'node:assert';
import { a2aExecutorResultFromRegistry, createA2ATask, createA2ATaskWithIdempotency, A2AIdempotencyConflictError, A2AInvalidPageTokenError, executeA2ATask, getA2AProtocolManifest, listA2ATasks, listA2ATaskPageForProtocol, getA2ATaskForRequesterProtocol, cancelA2ATaskForRequesterProtocol, type A2ATask, type A2ATaskStatusFilter } from './a2a-runtime.ts';
import { test } from 'node:test';
import { PassThrough, Writable } from 'node:stream';
import { CodexStdioAdapter } from './ai/codex-stdio-adapter.ts';
import crypto from 'node:crypto';
import { getPostgresPool } from './db/postgres';
import { AmbiguousProviderExecutionError, IncompleteProviderResponseError, servedModelEvidence } from './ai/completion.ts';

const withA2ATestEnvironment = async (run: () => Promise<void>): Promise<void> => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const previousSecret = process.env.GLORIFIER_A2A_SIGNING_SECRET;
  delete process.env.DATABASE_URL;
  process.env.GLORIFIER_A2A_SIGNING_SECRET = 'unit-test-a2a-signing-secret';

  try {
    await run();
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousSecret === undefined) delete process.env.GLORIFIER_A2A_SIGNING_SECRET;
    else process.env.GLORIFIER_A2A_SIGNING_SECRET = previousSecret;
  }
};

const claimedRow = (task: A2ATask) => ({
  id: task.id, parent_task_id: task.parentTaskId, requester_agent_id: task.requesterAgentId,
  target_agent_id: task.targetAgentId, capability: task.capability, objective: task.objective,
  input: task.input, status: 'running', attempts: 1, max_attempts: task.maxAttempts,
  created_at: task.createdAt, updated_at: task.updatedAt,
});

await test('A2A task listing is requester-scoped unless an explicit all-task grant is present', async () => {
  await withA2ATestEnvironment(async () => {
    const alice = createA2ATask({
      requesterAgentId: 'alice-uid',
      capability: 'research',
      objective: 'Verify requester-scoped A2A task listing.',
    });
    const bob = createA2ATask({
      requesterAgentId: 'bob-uid',
      capability: 'research',
      objective: 'Verify tenant isolation for A2A task listing.',
    });

    assert.deepEqual(listA2ATasks(50), [], 'unscoped A2A task reads must fail closed');
    assert.deepEqual(listA2ATasks(50, ''), [], 'blank A2A requester identity must fail closed');
    assert.deepEqual(listA2ATasks(50, 'alice-uid').map((task) => task.id), [alice.id]);
    assert.deepEqual(listA2ATasks(50, 'bob-uid').map((task) => task.id), [bob.id]);
    assert.deepEqual(
      listA2ATasks(50, undefined, true).map((task) => task.id).sort(),
      [alice.id, bob.id].sort(),
      'only an explicit all-task grant may return tasks across requesters',
    );
    assert.deepEqual(
      listA2ATasks(50, 'alice-uid', true).map((task) => task.id).sort(),
      [alice.id, bob.id].sort(),
      'an explicit all-task grant must have identical semantics with or without a requester value',
    );
  });
});

await test('an attempt count that is not a whole number cannot reach the database', async () => {
  await withA2ATestEnvironment(() => {
    const attempts = (maxAttempts: unknown) =>
      createA2ATask({ requesterAgentId: 'a2a-runtime-test', capability: 'research', objective: 'x', maxAttempts: maxAttempts as number }).maxAttempts;
    assert.deepEqual([undefined, 'many', 1.5, 2, 99].map(attempts), [3, 3, 1, 2, 5]);
    return Promise.resolve();
  });
});

await test('A2A executor prompts use real line boundaries', async () => {
  await withA2ATestEnvironment(async () => {
    const promptTask = createA2ATask({
      requesterAgentId: 'a2a-runtime-test',
      targetAgentId: 'research-agent',
      capability: 'research',
      objective: 'Check prompt line boundaries',
      input: { source: 'unit-test' },
      maxAttempts: 1,
    });

    let capturedPrompt = '';
    const result = await executeA2ATask(promptTask, async (prompt) => {
      capturedPrompt = prompt;
      return { text: 'test artifact', model: 'test-model' };
    });

    assert.equal(result.status, 'completed');
    assert.ok(
      capturedPrompt.includes('\nAgent identity: research-agent\nCapability: research\nObjective: Check prompt line boundaries'),
      'executor prompt fields must be separated by actual newline characters',
    );
    assert.ok(
      !capturedPrompt.includes('\\nAgent identity:'),
      'executor prompt must not contain literal backslash-n separators',
    );
  });
});


await test('an incomplete provider response fails the A2A task once, keeping partial output and evidence', async () => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'a2a-completion-test',
      targetAgentId: 'research-agent',
      capability: 'research',
      objective: 'Produce a long artifact',
      maxAttempts: 3,
    });
    let calls = 0;
    const result = await executeA2ATask(task, async () => {
      calls += 1;
      return {
        text: '',
        partialText: 'partial artifact',
        model: 'test-model',
        completion: { status: 'incomplete', reason: 'max_output_tokens', providerReason: 'length' },
      };
    });
    assert.equal(calls, 1, 'an incomplete inference is final: no retry and no other agent is tried');
    assert.equal(result.status, 'failed', 'an incomplete task is never recorded as completed');
    const recorded = result.result as Record<string, unknown>;
    assert.equal(recorded.partialArtifact, 'partial artifact');
    assert.equal(recorded.artifact, undefined, 'partial output is not exposed as the task artifact');
    assert.equal(recorded.completionStatus, 'incomplete');
    assert.equal(recorded.completionReason, 'max_output_tokens');
    assert.equal(recorded.providerFinishReason, 'length');
    assert.match(String(result.error), /incomplete \(output token limit reached \[length\]\); partial output preserved; not retried/);
    assert.equal(result.evidenceId, undefined);
  });
});

await test('an executor that throws a typed incomplete response is not retried and keeps its partial output', async () => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'a2a-completion-test',
      targetAgentId: 'research-agent',
      capability: 'research',
      objective: 'Analyze a repository operation',
      maxAttempts: 3,
    });
    let calls = 0;
    const result = await executeA2ATask(task, async () => {
      calls += 1;
      throw new IncompleteProviderResponseError({
        provider: 'openrouter',
        model: 'free-model',
        partialText: 'partial analysis',
        completion: { status: 'incomplete', reason: 'max_output_tokens', providerReason: 'length' },
      });
    });
    assert.equal(calls, 1, 'the typed early stop is final, not a generic retryable failure');
    assert.equal(result.status, 'failed');
    const recorded = result.result as Record<string, unknown>;
    assert.equal(recorded.partialArtifact, 'partial analysis');
    assert.equal(recorded.model, 'openrouter:free-model');
    assert.equal(recorded.completionReason, 'max_output_tokens');
  });
});

await test('a provider result without a reported normal stop does not complete an A2A task', async () => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'a2a-completion-test',
      targetAgentId: 'research-agent',
      capability: 'research',
      objective: 'Produce an artifact for a handoff',
      maxAttempts: 3,
    });
    let calls = 0;
    const result = await executeA2ATask(task, async () => {
      calls += 1;
      return { text: 'unproven artifact', model: 'test-model', completion: { status: 'unknown', reason: 'unreported', providerReason: null } };
    });
    assert.equal(calls, 1, 'not retried');
    assert.equal(result.status, 'failed', 'unproven completion cannot issue evidence or feed a handoff');
    assert.equal(result.evidenceId, undefined);
    const recorded = result.result as Record<string, unknown>;
    assert.equal(recorded.unverifiedArtifact, 'unproven artifact');
    assert.equal(recorded.artifact, undefined);
    assert.match(String(result.error), /did not report a normal stop/);
  });
});

await test('a thrown autonomous-gate rejection with unknown completion fails the task and keeps its text', async () => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'a2a-completion-test',
      targetAgentId: 'research-agent',
      capability: 'research',
      objective: 'Analyze a repository operation',
      maxAttempts: 3,
    });
    let calls = 0;
    const result = await executeA2ATask(task, async () => {
      calls += 1;
      throw new IncompleteProviderResponseError({
        provider: 'openrouter',
        model: 'free-model',
        partialText: 'analysis without a finish reason',
        completion: { status: 'unknown', reason: 'unreported', providerReason: null },
        use: 'autonomous mission planning or tool execution',
      });
    });
    assert.equal(calls, 1);
    assert.equal(result.status, 'failed', 'a rejected unknown completion never becomes a completed task');
    assert.equal(result.evidenceId, undefined);
    const recorded = result.result as Record<string, unknown>;
    assert.equal(recorded.unverifiedArtifact, 'analysis without a finish reason');
    assert.equal(recorded.completionStatus, 'unknown');
  });
});

await test('a complete provider response completes the A2A task with its completion evidence', async () => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'a2a-completion-test',
      targetAgentId: 'research-agent',
      capability: 'research',
      objective: 'Produce a short artifact',
      maxAttempts: 1,
    });
    const result = await executeA2ATask(task, async () => ({
      text: 'finished artifact',
      model: 'test-model',
      completion: { status: 'complete', reason: 'stop', providerReason: 'stop' },
    }));
    assert.equal(result.status, 'completed');
    const recorded = result.result as Record<string, unknown>;
    assert.equal(recorded.artifact, 'finished artifact');
    assert.equal(recorded.completionStatus, 'complete');
    assert.equal(recorded.servedModel, null, 'an unreported served model is recorded as unreported');
    assert.equal(recorded.servedModelVerification, 'unreported');
  });
});

await test('A2A evidence records the served model separately, including for a typed early stop', async () => {
  await withA2ATestEnvironment(async () => {
    const newTask = () => createA2ATask({
      requesterAgentId: 'a2a-served-model-test',
      targetAgentId: 'research-agent',
      capability: 'research',
      objective: 'Produce a short artifact',
      maxAttempts: 1,
    });
    const rerouted = await executeA2ATask(newTask(), async () => ({
      text: 'finished artifact',
      model: 'gemini-3.1-flash-lite',
      servedModel: 'gemini-2.5-flash',
      completion: { status: 'complete', reason: 'stop', providerReason: 'STOP' },
    }));
    const recorded = rerouted.result as Record<string, unknown>;
    assert.equal(recorded.model, 'gemini-3.1-flash-lite', 'the requested model is kept as requested');
    assert.equal(recorded.servedModel, 'gemini-2.5-flash');
    assert.equal(recorded.servedModelVerification, 'differs');

    // A thrown early stop is recorded as provider:model; the served model still compares by id.
    const stopped = await executeA2ATask(newTask(), async () => {
      throw new IncompleteProviderResponseError({
        provider: 'anthropic',
        model: 'claude-opus-5',
        servedModel: 'claude-opus-5',
        completion: { status: 'incomplete', reason: 'max_output_tokens', providerReason: 'max_tokens' },
        partialText: 'part',
      });
    });
    const stoppedRecord = stopped.result as Record<string, unknown>;
    assert.equal(stopped.status, 'failed');
    assert.equal(stoppedRecord.model, 'anthropic:claude-opus-5');
    assert.equal(stoppedRecord.servedModel, 'claude-opus-5');
    assert.equal(stoppedRecord.servedModelVerification, 'matches');
  });
});

await test('registry executions keep served-model evidence at the A2A executor boundary', async () => {
  const complete = { status: 'complete', reason: 'stop', providerReason: 'STOP' } as const;
  const truncated = { status: 'incomplete', reason: 'max_output_tokens', providerReason: 'MAX_TOKENS' } as const;
  assert.deepEqual(a2aExecutorResultFromRegistry({
    executionOutcome: 'completed',
    response: { provider: 'gemini', model: 'gemini-3.1-flash-lite', servedModel: 'gemini-2.5-flash', text: 'done', completion: complete },
  }), {
    text: 'done',
    model: 'gemini/gemini-3.1-flash-lite',
    requestedModel: 'gemini-3.1-flash-lite',
    servedModel: 'gemini-2.5-flash',
    completion: complete,
  });
  assert.deepEqual(a2aExecutorResultFromRegistry({
    executionOutcome: 'incomplete',
    partialResponse: { provider: 'anthropic', model: 'claude-opus-5', servedModel: 'claude-opus-5', text: 'part', completion: truncated },
    completion: truncated,
  }), {
    text: '',
    model: 'anthropic/claude-opus-5',
    requestedModel: 'claude-opus-5',
    servedModel: 'claude-opus-5',
    partialText: 'part',
    completion: truncated,
  });
  assert.equal(a2aExecutorResultFromRegistry({ executionOutcome: 'unconfirmed' }), null);

  await withA2ATestEnvironment(async () => {
    // A provider/model label compares by its bare requested id, so equal ids stay `matches`.
    const task = createA2ATask({
      requesterAgentId: 'a2a-served-label-test',
      targetAgentId: 'research-agent',
      capability: 'research',
      objective: 'Produce a short artifact',
      maxAttempts: 1,
    });
    const labelled = await executeA2ATask(task, async () => a2aExecutorResultFromRegistry({
      executionOutcome: 'completed',
      response: { provider: 'gemini', model: 'gemini-3.1-flash-lite', servedModel: 'gemini-3.1-flash-lite', text: 'done', completion: complete },
    }));
    const recorded = labelled.result as Record<string, unknown>;
    assert.equal(recorded.model, 'gemini/gemini-3.1-flash-lite');
    assert.equal(recorded.servedModelVerification, 'matches');
  });
});

await test('A2A protocol task pages are requester-scoped, filtered, and cursor-stable', async () => {
  await withA2ATestEnvironment(async () => {
    const requester = `a2a-page-${crypto.randomUUID()}`;
    const otherRequester = `a2a-page-other-${crypto.randomUUID()}`;
    const context = `a2a-context-${crypto.randomUUID()}`;
    const created = [
      createA2ATask({ requesterAgentId: requester, capability: 'research', objective: 'page one', parentTaskId: context }),
      createA2ATask({ requesterAgentId: requester, capability: 'research', objective: 'page two', parentTaskId: context }),
      createA2ATask({ requesterAgentId: requester, capability: 'research', objective: 'page three', parentTaskId: context }),
    ];
    createA2ATask({ requesterAgentId: otherRequester, capability: 'research', objective: 'foreign task' });

    const first = await listA2ATaskPageForProtocol({ requesterAgentId: requester, pageSize: 1, contextId: context });
    assert.equal(first.pageSize, 1);
    assert.equal(first.totalSize, 3);
    assert.equal(first.tasks.length, 1);
    assert.ok(first.nextPageToken);

    const second = await listA2ATaskPageForProtocol({
      requesterAgentId: requester,
      pageSize: 1,
      contextId: context,
      pageToken: first.nextPageToken,
    });
    const third = await listA2ATaskPageForProtocol({
      requesterAgentId: requester,
      pageSize: 1,
      contextId: context,
      pageToken: second.nextPageToken,
    });
    assert.equal(second.totalSize, 3);
    assert.equal(third.totalSize, 3);
    assert.equal(second.tasks.length, 1);
    assert.equal(third.tasks.length, 1);
    assert.equal(third.nextPageToken, '');

    const listedIds = [first.tasks[0].id, second.tasks[0].id, third.tasks[0].id];
    assert.equal(new Set(listedIds).size, 3, 'cursor pagination must not repeat tasks');
    assert.deepEqual([...listedIds].sort(), created.map((task) => task.id).sort(),
      'all requester-owned tasks in the selected context must be returned exactly once');

    await assert.rejects(
      listA2ATaskPageForProtocol({
        requesterAgentId: otherRequester,
        pageSize: 1,
        contextId: context,
        pageToken: first.nextPageToken,
      }),
      A2AInvalidPageTokenError,
      'a cursor must not be reusable by a different requester',
    );
  });
});

await test('A2A malformed and mismatched cursors expose a safe, distinguishable validation error', async () => {
  await withA2ATestEnvironment(async () => {
    const cursor = {
      version: 1, requesterAgentId: 'cursor-owner', contextId: 'original-context', statuses: null,
      statusTimestampAfter: null, updatedAt: '2026-11-26T00:00:00.000Z', id: 'a2a-cursor-task',
    };
    for (const pageToken of ['not-json', Buffer.from('null').toString('base64url'), 'x'.repeat(2049), Buffer.from(JSON.stringify(cursor)).toString('base64url')]) {
      await assert.rejects(
        listA2ATaskPageForProtocol({ requesterAgentId: 'cursor-owner', pageSize: 1, contextId: 'changed-context', pageToken }),
        error => {
          assert.ok(error instanceof A2AInvalidPageTokenError);
          assert.equal(error.name, 'A2AInvalidPageTokenError');
          assert.equal(error.message, 'A2A page token is invalid or does not match the current filters.');
          assert.equal(error.cause, undefined);
          return true;
        },
      );
    }
  });
});


await test('A2A protocol task lookup applies requester scope before returning a task', async () => {
  await withA2ATestEnvironment(async () => {
    const owner = `a2a-read-owner-${crypto.randomUUID()}`;
    const stranger = `a2a-read-stranger-${crypto.randomUUID()}`;
    const task = createA2ATask({
      requesterAgentId: owner,
      capability: 'research',
      objective: 'Check requester-scoped task reads',
    });

    assert.equal((await getA2ATaskForRequesterProtocol(task.id, owner))?.id, task.id);
    assert.equal(await getA2ATaskForRequesterProtocol(task.id, stranger), null);
    assert.equal(await getA2ATaskForRequesterProtocol(task.id, ''), null);
    assert.equal(await getA2ATaskForRequesterProtocol('missing-task', owner), null);
  });
});


await test('A2A cancellation is requester-scoped, queued-only, and prevents later execution', async () => {
  await withA2ATestEnvironment(async () => {
    const queued = createA2ATask({ requesterAgentId: 'alice', capability: 'research', objective: 'Cancelable queued task' });
    const attempts = await Promise.all([
      cancelA2ATaskForRequesterProtocol(queued.id, 'alice'),
      cancelA2ATaskForRequesterProtocol(queued.id, 'alice'),
    ]);
    assert.deepEqual(attempts.map((x) => x?.transitioned), [true, false]);
    const cancelled = attempts[0];
    assert.equal(cancelled?.task.status, 'canceled');

    let executed = false;
    const afterCancel = await executeA2ATask(cancelled!.task, async () => {
      executed = true;
      return { text: 'must not execute', model: 'test-model' };
    });
    assert.equal(executed, false, 'a canceled task must never be handed to a provider');
    assert.equal(afterCancel.status, 'canceled');

    const foreign = await cancelA2ATaskForRequesterProtocol(queued.id, 'bob');
    assert.equal(foreign, null, "cancellation must not disclose another requester's task");

    const running = createA2ATask({ requesterAgentId: 'alice', capability: 'research', objective: 'Already running task' });
    running.status = 'running';
    const notCancelable = await cancelA2ATaskForRequesterProtocol(running.id, 'alice');
    assert.equal(notCancelable?.transitioned, false);
    assert.equal(notCancelable?.task.status, 'running', 'running provider work must not be falsely marked canceled');
  });
});

await test('A2A canceled tasks remain filterable across pages and appear in the protocol lifecycle', async () => {
  await withA2ATestEnvironment(async () => {
    const requester = `a2a-canceled-page-${crypto.randomUUID()}`;
    const created = [
      createA2ATask({ requesterAgentId: requester, capability: 'research', objective: 'canceled page one' }),
      createA2ATask({ requesterAgentId: requester, capability: 'research', objective: 'canceled page two' }),
      createA2ATask({ requesterAgentId: requester, capability: 'research', objective: 'canceled page three' }),
    ];

    for (const task of created) {
      const canceled = await cancelA2ATaskForRequesterProtocol(task.id, requester);
      assert.equal(canceled?.transitioned, true);
      assert.equal(canceled?.task.status, 'canceled');
    }

    const first = await listA2ATaskPageForProtocol({
      requesterAgentId: requester,
      pageSize: 1,
      statuses: ['canceled'],
    });
    const second = await listA2ATaskPageForProtocol({
      requesterAgentId: requester,
      pageSize: 1,
      statuses: ['canceled'],
      pageToken: first.nextPageToken,
    });
    const third = await listA2ATaskPageForProtocol({
      requesterAgentId: requester,
      pageSize: 1,
      statuses: ['canceled'],
      pageToken: second.nextPageToken,
    });

    assert.equal(first.totalSize, 3);
    assert.equal(second.totalSize, 3);
    assert.equal(third.totalSize, 3);
    assert.deepEqual(
      [first.tasks[0].id, second.tasks[0].id, third.tasks[0].id].sort(),
      created.map((task) => task.id).sort(),
      'all canceled tasks must be returned exactly once across pages',
    );
    assert.equal(third.nextPageToken, '');

    const manifest = getA2AProtocolManifest();
    assert.ok(manifest.lifecycle.includes('canceled'),
      'the advertised A2A lifecycle must include the terminal canceled state');
  });
});



await test('A2A JSON data retries ignore object-key order in the derived objective', async () => {
  await withA2ATestEnvironment(async () => {
    type Stored = Record<string, unknown> & {
      idempotency_hash: string;
      requester_agent_id: string;
      idempotency_key: string;
    };
    const records = new Map<string, Stored>();
    const query = async (_sql: string, values: unknown[] = []) => {
      const [
        id, parentTaskId, requesterAgentId, targetAgentId, capability, objective,
        serializedInput, status, attempts, maxAttempts, result, error, evidenceId,
        createdAt, updatedAt, idempotencyKey, idempotencyHash,
      ] = values;
      const key = JSON.stringify([requesterAgentId, idempotencyKey]);
      const existing = records.get(key);
      if (existing) return { rows: [existing] };

      const row: Stored = {
        id: String(id),
        parent_task_id: parentTaskId ?? null,
        requester_agent_id: String(requesterAgentId),
        target_agent_id: targetAgentId ?? null,
        capability: String(capability),
        objective: String(objective),
        input: typeof serializedInput === 'string' ? JSON.parse(serializedInput) : serializedInput,
        status: String(status),
        attempts: Number(attempts),
        max_attempts: Number(maxAttempts),
        result: result ?? null,
        error: error ?? null,
        evidence_id: evidenceId ?? null,
        created_at: String(createdAt),
        updated_at: String(updatedAt),
        idempotency_key: String(idempotencyKey),
        idempotency_hash: String(idempotencyHash),
      };
      records.set(key, row);
      return { rows: [row] };
    };

    const firstData = { nested: { z: 2, a: 1 }, labels: ['same', 'payload'] };
    const replayData = { labels: ['same', 'payload'], nested: { a: 1, z: 2 } };
    const base = {
      requesterAgentId: 'a2a-json-order-requester',
      capability: 'a2a-message-intake',
      idempotencyKey: 'a2a-json-order-message',
    };
    const first = await createA2ATaskWithIdempotency({
      ...base,
      objective: JSON.stringify(firstData),
      input: { messageId: base.idempotencyKey, parts: [{ data: firstData, mediaType: 'application/json' }] },
    }, query);
    const replay = await createA2ATaskWithIdempotency({
      ...base,
      objective: JSON.stringify(replayData),
      input: { messageId: base.idempotencyKey, parts: [{ data: replayData, mediaType: 'application/json' }] },
    }, query);

    assert.equal(replay.id, first.id,
      'semantically identical A2A JSON data must resolve to the original task despite object-key ordering');
    assert.equal(records.size, 1, 'an equivalent JSON-data retry must not create a second durable row');
  });
});

await test('A2A protocol message idempotency is durable, requester-scoped, and content-bound', async () => {
  await withA2ATestEnvironment(async () => {
    type Stored = Record<string, unknown> & {
      idempotency_hash: string;
      requester_agent_id: string;
      idempotency_key: string;
    };
    const records = new Map<string, Stored>();
    const queryCalls: Array<{ sql: string; values: unknown[] }> = [];
    const expectedInsertColumns = [
      'id', 'parent_task_id', 'requester_agent_id', 'target_agent_id', 'capability', 'objective',
      'input', 'status', 'attempts', 'max_attempts', 'result', 'error', 'evidence_id',
      'created_at', 'updated_at', 'idempotency_key', 'idempotency_hash',
    ];
    const query = async (sql: string, values: unknown[] = []) => {
      queryCalls.push({ sql, values: [...values] });
      if (sql.includes('INSERT INTO a2a_tasks') && sql.includes('idempotency_key')) {
        const columns = sql.match(/INSERT INTO a2a_tasks\s*\(([\s\S]*?)\)\s*VALUES/i)?.[1];
        assert.ok(columns, 'atomic task insert must expose its bound column list');
        assert.deepEqual(
          columns.split(',').map((column) => column.trim()),
          expectedInsertColumns,
          'the SQL column order must stay aligned with the positional parameter bindings',
        );
        assert.match(
          sql,
          /VALUES\s*\(\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9,\$10,\$11,\$12,\$13,\$14,\$15,\$16,\$17\)/,
          'the insert must bind each of the 17 task and idempotency columns in order',
        );
        assert.match(
          sql,
          /ON CONFLICT \(requester_agent_id,idempotency_key\)\s+WHERE idempotency_key IS NOT NULL\s+DO UPDATE SET idempotency_key = EXCLUDED\.idempotency_key/,
          'conflicts must atomically return the existing requester-scoped row without replacing its fingerprint',
        );
        assert.match(
          sql,
          /RETURNING[\s\S]*idempotency_hash/i,
          'the atomic upsert must return the stored fingerprint for exact-replay/conflict comparison',
        );
        assert.equal(values.length, 17, 'the insert must bind all 17 values');
        assert.equal(typeof values[2], 'string', 'parameter $3 must be the authenticated requester ID');
        assert.equal(typeof values[15], 'string', 'parameter $16 must be the message idempotency key');
        assert.match(String(values[16]), /^[a-f0-9]{64}$/, 'parameter $17 must be a SHA-256 fingerprint');

        const [
          id, parentTaskId, requesterAgentId, targetAgentId, capability, objective,
          serializedInput, status, attempts, maxAttempts, result, error, evidenceId,
          createdAt, updatedAt, idempotencyKey, idempotencyHash,
        ] = values;
        const key = JSON.stringify([requesterAgentId, idempotencyKey]);
        const existing = records.get(key);
        if (existing) return { rows: [existing] };

        const row: Stored = {
          id: String(id),
          parent_task_id: parentTaskId ?? null,
          requester_agent_id: String(requesterAgentId),
          target_agent_id: targetAgentId ?? null,
          capability: String(capability),
          objective: String(objective),
          input: typeof serializedInput === 'string' ? JSON.parse(serializedInput) : serializedInput,
          status: String(status),
          attempts: Number(attempts),
          max_attempts: Number(maxAttempts),
          result: result ?? null,
          error: error ?? null,
          evidence_id: evidenceId ?? null,
          created_at: String(createdAt),
          updated_at: String(updatedAt),
          idempotency_key: String(idempotencyKey),
          idempotency_hash: String(idempotencyHash),
        };
        records.set(key, row);
        return { rows: [row] };
      }
      throw new Error('Unexpected A2A idempotency query.');
    };

    const firstInput = {
      requesterAgentId: 'alice',
      capability: 'research',
      objective: 'Review a proposal',
      input: { nested: { z: 1, a: 2 }, labels: ['one', 'two'] },
      idempotencyKey: 'message-123',
    };
    const first = await createA2ATaskWithIdempotency(firstInput, query);
    const firstFingerprint = queryCalls[0].values[16];
    const replay = await createA2ATaskWithIdempotency({
      ...firstInput,
      input: { labels: ['one', 'two'], nested: { a: 2, z: 1 } },
    }, query);

    assert.equal(replay.id, first.id,
      'retrying a message with the same requester, key, and semantic JSON payload must return the original task');
    assert.equal(queryCalls[1].values[16], firstFingerprint,
      'semantically identical payloads must bind the same fingerprint');
    assert.equal(records.size, 1, 'an idempotent retry must not create a second durable task');
    assert.equal(queryCalls.length, 2, 'each initial send and retry must resolve through one atomic upsert');

    await assert.rejects(
      createA2ATaskWithIdempotency({
        ...firstInput,
        objective: 'A different proposal',
      }, query),
      (error: unknown) => error instanceof A2AIdempotencyConflictError,
      'reusing a requester messageId for different content must return a typed conflict',
    );
    assert.notEqual(queryCalls[2].values[16], firstFingerprint,
      'different semantic content must bind a different fingerprint');
    assert.equal(records.size, 1, 'a conflicting retry must not create or overwrite a task');
    assert.equal(queryCalls.length, 3, 'a content conflict must be decided by the atomic upsert result');

    const anotherRequester = await createA2ATaskWithIdempotency({
      ...firstInput,
      requesterAgentId: 'bob',
    }, query);
    assert.notEqual(anotherRequester.id, first.id,
      'the same messageId may be used independently by a different authenticated requester');
    assert.equal(records.size, 2);
    assert.equal(queryCalls.length, 4, 'the second requester must use its own scoped idempotency record');
  });
});

await test('A2A execution never retries a provider after a successful result whose durable receipt write fails', async (t) => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'receipt-failure-test',
      capability: 'research',
      objective: 'Verify durable receipt failure does not repeat inference',
      maxAttempts: 3,
    });
    // The pool is stubbed before any database query; no network or real credentials.
    process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
    const pool = getPostgresPool();
    let providerCalls = 0;
    let completedWrites = 0;
    const receiptWrite = (values: unknown[]) => {
      if (values[4] === 'completed') {
        completedWrites += 1;
        if (completedWrites === 1) return Promise.reject(new Error('receipt persistence unavailable'));
      }
      return Promise.resolve({ rows: [] });
    };
    const query = t.mock.method(pool, 'query', (sql: string, values: unknown[] = []) => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS a2a_tasks')) return Promise.resolve({ rows: [] });
      if (sql.includes("SET status = 'running'")) return Promise.resolve({ rows: [claimedRow(task)] });
      if (sql.includes('INSERT INTO a2a_handoffs')) return Promise.resolve({ rows: [] });
      if (sql.includes('SET status = $5')) return receiptWrite(values);
      return Promise.reject(new Error('Unexpected test persistence query'));
    });
    try {
      await assert.rejects(executeA2ATask(task, () => {
        providerCalls += 1;
        return Promise.resolve({ text: 'actual provider result', model: 'test-model' });
      }), /receipt persistence unavailable/);
      assert.equal(providerCalls, 1);
      assert.equal(completedWrites, 1);
      assert.equal(task.status, 'running');
      assert.ok(!task.evidenceId, 'uncommitted completion must not be advertised');
    } finally {
      query.mock.restore();
    }
  });
});

await test('A2A execution fails once, without calling a provider, when hand-off signing is not configured', async () => {
  await withA2ATestEnvironment(async () => {
    delete process.env.GLORIFIER_A2A_SIGNING_SECRET;
    const task = createA2ATask({
      requesterAgentId: 'unsigned-handoff-test',
      capability: 'research',
      objective: 'Verify a missing signing secret is not retried as a provider failure',
      maxAttempts: 3,
    });
    let providerCalls = 0;
    const result = await executeA2ATask(task, async () => {
      providerCalls += 1;
      return { text: 'must not run', model: 'test-model' };
    });
    assert.equal(providerCalls, 0);
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /signing is not configured/);
  });
});

await test('A2A execution stores the signed hand-off before the receiving agent runs', async (t) => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'handoff-durability-test',
      capability: 'research',
      objective: 'Verify an unrecorded hand-off never reaches a provider',
      maxAttempts: 1,
    });
    // The pool is stubbed before any database query; no network or real credentials.
    process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
    const pool = getPostgresPool();
    let providerCalls = 0;
    const query = t.mock.method(pool, 'query', (sql: string) => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS a2a_tasks')) return Promise.resolve({ rows: [] });
      if (sql.includes("SET status = 'running'")) return Promise.resolve({ rows: [claimedRow(task)] });
      if (sql.includes('INSERT INTO a2a_handoffs')) return Promise.reject(new Error('handoff store unavailable'));
      if (sql.includes('SET status = $5')) return Promise.resolve({ rows: [{ id: task.id }] });
      return Promise.reject(new Error('Unexpected test persistence query'));
    });
    try {
      const result = await executeA2ATask(task, async () => {
        providerCalls += 1;
        return { text: 'must not run', model: 'test-model' };
      });
      assert.equal(providerCalls, 0, 'a hand-off that was not stored must not reach the receiving agent');
      assert.equal(result.status, 'failed');
      assert.match(result.error ?? '', /handoff store unavailable/);
    } finally {
      query.mock.restore();
    }
  });
});

await test('served-model evidence compares exact model ids, ignoring only Gemini resource prefixes', () => {
  // Gemini's models/ resource prefix is the same model.
  assert.deepEqual(servedModelEvidence('models/gemini-2.5-flash', 'gemini-2.5-flash'),
    { servedModel: 'gemini-2.5-flash', servedModelVerification: 'matches' });
  assert.deepEqual(servedModelEvidence('gemini-2.5-flash', 'models/gemini-2.5-flash'),
    { servedModel: 'models/gemini-2.5-flash', servedModelVerification: 'matches' });
  // A colon is part of a wire id, not a qualifier: team:model-v1 and model-v1 are different ids.
  assert.equal(servedModelEvidence('team:model-v1', 'model-v1').servedModelVerification, 'differs');
  assert.equal(servedModelEvidence('ft:gpt-4o-mini:org::abc', 'ft:gpt-4o-mini:org::abc').servedModelVerification, 'matches');
  assert.equal(servedModelEvidence('gemini-2.5-flash', '   ').servedModelVerification, 'unreported');
});

await test('ambiguous dispatch fences the existing A2A task and stale queued callers cannot replay', async (t) => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'ambiguity-fixture',
      capability: 'research',
      objective: 'Check the dispatch reconciliation fence without a provider',
      maxAttempts: 3,
    });
    const staleQueued = structuredClone(task);
    process.env.DATABASE_URL = 'postgresql://fixture.invalid/not-used';
    const events: string[] = [];
    let state = 'queued';
    const query = t.mock.method(getPostgresPool(), 'query', async (sql: string, values: unknown[] = []) => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS a2a_tasks')) return { rows: [] };
      if (sql.includes("SET status = 'running'")) {
        assert.deepEqual(values, [task.id, task.requesterAgentId]);
        if (state !== 'queued') return { rows: [] };
        state = 'running'; events.push('claim');
        return { rows: [claimedRow(task)] };
      }
      if (sql.includes('INSERT INTO a2a_handoffs')) { events.push('handoff'); return { rows: [] }; }
      if (sql.includes("SET status = 'blocked'")) {
        assert.match(sql, /requester_agent_id = \$2 AND status = 'running' AND attempts = \$3/);
        assert.deepEqual(values.slice(0, 3), [task.id, task.requesterAgentId, 1]);
        assert.equal(state, 'running');
        state = 'blocked'; events.push('quarantine');
        return { rows: [{ id: task.id }] };
      }
      if (sql.includes('FROM a2a_tasks')) return { rows: [{
        id: task.id, requester_agent_id: task.requesterAgentId, capability: task.capability,
        objective: task.objective, status: state, attempts: 1, max_attempts: 3,
        created_at: task.createdAt, updated_at: task.updatedAt,
      }] };
      if (sql.includes('INSERT INTO a2a_tasks')) return { rows: [] };
      throw new Error('Unexpected fixture SQL');
    });
    try {
      // Connect actual adapter code to simulated peer pipes, with no child or
      // credentials. Lose the response only after the request was written.
      const stdout = new PassThrough();
      const reply = (value: unknown) => stdout.write(JSON.stringify(value) + '\n');
      const stdin = new Writable({ write(chunk, _encoding, callback) {
        const frame = JSON.parse(String(chunk));
        if (frame.method === 'initialize') reply({ id: frame.id, result: { userAgent: 'test-fixture' } });
        else if (frame.method === 'thread/start') reply({ id: frame.id, result: { thread: { id: 'fixture-thread' } } });
        else if (frame.method === 'turn/start') {
          events.push('dispatch');
          stdout.end();
        }
        callback();
      } });
      const adapter = new CodexStdioAdapter(stdin, stdout, () => true, 500, async () => true);
      let result;
      try {
        result = await executeA2ATask(task, async () => {
          await adapter.initialize();
          await adapter.openThread();
          await adapter.startTurn('model-free test');
          throw new Error('A lost response must not return a turn');
        });
      } finally { adapter.close(); }
      assert.equal(result.status, 'blocked');
      assert.match(result.error ?? '', /reconciliation/);
      assert.equal(result.evidenceId, undefined);
      const attemptedReplay = await executeA2ATask(staleQueued, async () => {
        events.push('duplicate-dispatch'); throw new Error('must not run');
      });
      assert.equal(attemptedReplay.status, 'blocked');
      assert.deepEqual(events, ['claim', 'handoff', 'dispatch', 'quarantine']);
    } finally { query.mock.restore(); }
  });
});

await test('a task with an unknown outcome is listed as failed, never as refused', async () => {
  await withA2ATestEnvironment(async () => {
    const requesterAgentId = 'unknown-outcome-list-fixture';
    const task = createA2ATask({ requesterAgentId, capability: 'research', objective: 'List a lost provider answer', maxAttempts: 1 });
    assert.equal((await executeA2ATask(task, async () => { throw new AmbiguousProviderExecutionError(); })).status, 'blocked');
    const listed = async (statuses: A2ATaskStatusFilter[]) =>
      (await listA2ATaskPageForProtocol({ requesterAgentId, pageSize: 10, statuses })).tasks.map((item) => item.id);
    assert.deepEqual(await listed(['failed', 'unknown-outcome']), [task.id]);
    assert.deepEqual(await listed(['blocked']), []);
  });
});

for (const outcome of ['unavailable write', 'lost fence']) {
  await test(`ambiguous dispatch with ${outcome} leaves the original claim running and does not retry`, async (t) => {
    await withA2ATestEnvironment(async () => {
      const task = createA2ATask({
        requesterAgentId: 'ambiguity-write-failure-fixture', capability: 'research',
        objective: 'Check quarantine failure does not restart a provider', maxAttempts: 3,
      });
      process.env.DATABASE_URL = 'postgresql://fixture.invalid/not-used';
      let calls = 0;
      const query = t.mock.method(getPostgresPool(), 'query', async (sql: string) => {
        if (sql.includes('CREATE TABLE IF NOT EXISTS a2a_tasks')) return { rows: [] };
        if (sql.includes("SET status = 'running'")) return { rows: [claimedRow(task)] };
        if (sql.includes('INSERT INTO a2a_handoffs') || sql.includes('INSERT INTO a2a_tasks')) return { rows: [] };
        if (sql.includes("SET status = 'blocked'")) {
          if (outcome === 'unavailable write') throw new Error('fixture quarantine storage unavailable');
          return { rows: [] };
        }
        throw new Error('Unexpected fixture SQL');
      });
      try {
        await assert.rejects(() => executeA2ATask(task, async () => {
          ++calls; throw new AmbiguousProviderExecutionError();
        }), outcome === 'unavailable write' ? /fixture quarantine storage unavailable/ : /fence could not be confirmed/);
        assert.equal(calls, 1);
        assert.equal(task.status, 'running');
        assert.equal(task.evidenceId, undefined);
      } finally { query.mock.restore(); }
    });
  });
}

await test('fenced A2A stale durable receipt cannot replace a newer attempt or cause a second dispatch', async (t) => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'stale-receipt-fixture', capability: 'research',
      objective: 'Check receipt compare-and-swap without a provider', maxAttempts: 3,
    });
    process.env.DATABASE_URL = 'postgresql://fixture.invalid/not-used';
    let calls = 0;
    let writes = 0;
    const query = t.mock.method(getPostgresPool(), 'query', async (sql: string, values: unknown[] = []) => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS a2a_tasks') || sql.includes('INSERT INTO a2a_handoffs')) return { rows: [] };
      if (sql.includes("SET status = 'running'")) return { rows: [claimedRow(task)] };
      if (sql.includes('SET status = $5')) {
        ++writes;
        assert.deepEqual(values.slice(0, 5), [task.id, task.requesterAgentId, 'running', 1, 'completed']);
        assert.match(sql, /WHERE id = \$1 AND requester_agent_id = \$2 AND status = \$3 AND attempts = \$4/);
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO a2a_tasks')) throw new Error('unexpected unfenced upsert');
      throw new Error('Unexpected fixture SQL');
    });
    try {
      await assert.rejects(executeA2ATask(task, async () => {
        ++calls;
        return { text: 'fixture output', model: 'fixture' };
      }), /transition fence/);
      assert.equal(calls, 1);
      assert.equal(writes, 1);
      assert.equal(task.status, 'running');
      assert.equal(task.evidenceId, undefined);
    } finally { query.mock.restore(); }
  });
});

await test('fenced A2A retry does not dispatch when another phase wins the durable row', async (t) => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'lost-retry-fence-fixture', capability: 'research',
      objective: 'Do not dispatch when retry reservation is unconfirmed', maxAttempts: 3,
    });
    process.env.DATABASE_URL = 'postgresql://fixture.invalid/not-used';
    const phases: unknown[][] = [];
    let calls = 0;
    const query = t.mock.method(getPostgresPool(), 'query', async (sql: string, values: unknown[] = []) => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS a2a_tasks') || sql.includes('INSERT INTO a2a_handoffs')) return { rows: [] };
      if (sql.includes("SET status = 'running'")) return { rows: [claimedRow(task)] };
      if (sql.includes('SET status = $5')) {
        phases.push(values.slice(2, 6));
        return { rows: values[4] === 'degraded' ? [{ id: task.id }] : [] };
      }
      throw new Error('Unexpected fixture SQL');
    });
    try {
      await assert.rejects(executeA2ATask(task, async () => {
        ++calls; throw new Error('synthetic provider rejected before work');
      }), /transition fence/);
      assert.deepEqual(phases, [['running', 1, 'degraded', 1], ['degraded', 1, 'running', 2]]);
      assert.equal(calls, 1);
      assert.equal(task.status, 'degraded');
      assert.equal(task.attempts, 1);
    } finally { query.mock.restore(); }
  });
});

await test('fenced A2A legacy asynchronous creation has no conflict-state write', async (t) => {
  await withA2ATestEnvironment(async () => {
    process.env.DATABASE_URL = 'postgresql://fixture.invalid/not-used';
    let insert: { sql: string; values: unknown[] } | undefined;
    const query = t.mock.method(getPostgresPool(), 'query', async (sql: string, values: unknown[] = []) => {
      insert = { sql, values };
      return { rows: [] };
    });
    try {
      const task = createA2ATask({ requesterAgentId: 'late-create-fixture', capability: 'research', objective: 'fixture' });
      assert.ok(insert);
      assert.match(insert.sql, /ON CONFLICT\(id\) DO NOTHING/);
      assert.doesNotMatch(insert.sql, /DO UPDATE/);
      assert.deepEqual(insert.values.slice(7, 9), ['queued', 0]);
      assert.equal(insert.values[0], task.id);
      assert.equal(insert.values[2], task.requesterAgentId);
    } finally { query.mock.restore(); }
  });
});


await test('fenced A2A admission dispatches the claimed database snapshot, not stale caller input', async (t) => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'canonical-claim-fixture', capability: 'research',
      objective: 'Durable fixture objective', input: { classification: 'durable' }, maxAttempts: 1,
    });
    const canonical = claimedRow(task);
    const stale = { ...task, objective: 'stale objective', input: { classification: 'stale' }, maxAttempts: 3 };
    process.env.DATABASE_URL = 'postgresql://fixture.invalid/not-used';
    const query = t.mock.method(getPostgresPool(), 'query', async (sql: string) => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS a2a_tasks') || sql.includes('INSERT INTO a2a_handoffs')) return { rows: [] };
      if (sql.includes("SET status = 'running'")) {
        assert.match(sql, /RETURNING id,parent_task_id,requester_agent_id/);
        return { rows: [canonical] };
      }
      if (sql.includes('SET status = $5')) return { rows: [{ id: task.id }] };
      throw new Error('Unexpected fixture SQL');
    });
    try {
      const result = await executeA2ATask(stale, async prompt => {
        assert.match(prompt, /Durable fixture objective/);
        assert.match(prompt, /"classification":"durable"/);
        assert.doesNotMatch(prompt, /stale/);
        return { text: 'synthetic fixture receipt', model: 'fixture' };
      });
      assert.equal(result.status, 'completed');
      assert.equal(stale.maxAttempts, 1);
    } finally { query.mock.restore(); }
  });
});

await test('memory-only cancellation leaves a previously attempted task untouched, like the PostgreSQL predicate', async () => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({ requesterAgentId: 'attempted-cancel-fixture', capability: 'research', objective: 'fixture' });
    task.attempts = 1;
    const outcome = await cancelA2ATaskForRequesterProtocol(task.id, task.requesterAgentId);
    assert.equal(outcome?.transitioned, false);
    assert.equal(outcome?.task.status, 'queued');
    assert.equal((await getA2ATaskForRequesterProtocol(task.id, task.requesterAgentId))?.status, 'queued');
  });
});

await test('a reserved retry does not carry the previous attempt error while it is running', async () => {
  await withA2ATestEnvironment(async () => {
    const task = createA2ATask({
      requesterAgentId: 'retry-error-fixture', capability: 'research', objective: 'fixture', maxAttempts: 2,
    });
    const observed: Array<[string | undefined, number | undefined, string | undefined]> = [];
    const result = await executeA2ATask(task, async () => {
      const current = await getA2ATaskForRequesterProtocol(task.id, task.requesterAgentId);
      observed.push([current?.status, current?.attempts, current?.error]);
      if (observed.length === 1) throw new Error('synthetic first failure');
      return { text: 'fixture output', model: 'fixture' };
    });
    assert.deepEqual(observed, [['running', 1, undefined], ['running', 2, undefined]]);
    assert.equal(result.status, 'completed');
  });
});
