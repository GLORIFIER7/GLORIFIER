import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { AmbiguousProviderExecutionError } from './completion.ts';
import { CodexStdioAdapter, ProviderExecutionError } from './codex-stdio-adapter.ts';

function fixture(reply: (frame: any, send: (value: unknown) => void) => void, allowed: boolean | (() => boolean) = true, deadlineMs = 500, bindThread = async (_binding: { nativeId: string; resumed: boolean; signal: AbortSignal }) => true) {
  const output = new PassThrough();
  const sent: any[] = [];
  const send = (frame: unknown) => output.write(JSON.stringify(frame) + '\n');
  const input = new Writable({ write(chunk, _, done) {
    const frame = JSON.parse(String(chunk));
    sent.push(frame);
    reply(frame, send);
    done();
  } });
  const adapter = new CodexStdioAdapter(input, output, () => typeof allowed === 'function' ? allowed() : allowed, deadlineMs, bindThread);
  return { adapter, input, output, sent, send };
}

function common(frame: any, send: (o: unknown) => void) {
  if (frame.method === 'initialize') send({ id: frame.id, result: { userAgent: 'fixture' } });
  if (frame.method === 'thread/start' || frame.method === 'thread/resume')
    send({ id: frame.id, result: { thread: { id: 'thread-A' } } });
}
const code = (type: string) => (error: unknown) => (error instanceof ProviderExecutionError || error instanceof AmbiguousProviderExecutionError) && error.code === type;

test('Codex stdio lifecycle correlates events and distinguishes interrupt acknowledgement from completion', async (t) => {
  const { adapter, sent, send } = fixture((f, emit) => {
    common(f, emit);
    if (f.method === 'turn/start') {
      emit({ id: f.id, result: { turn: { id: 'turn-1' } } });
      emit({ method: 'item/agentMessage/delta', params: { threadId: 'thread-A', turnId: 'turn-1', delta: 'hi' } });
    }
    if (f.method === 'turn/interrupt') emit({ id: f.id, result: {} });
  });
  t.after(() => adapter.close());
  await adapter.initialize();
  assert.equal(await adapter.openThread('thread-A'), 'thread-A');
  const deltas: string[] = [];
  const turn = await adapter.startTurn('read-only canary fixture', (delta) => { deltas.push(delta); });
  let finished = false;
  void turn.completion.then(() => { finished = true; });
  await adapter.interrupt();
  assert.equal(finished, false);
  send({ method: 'turn/completed', params: { threadId: 'thread-B', turn: { id: 'other-turn', status: 'completed' } } });
  assert.equal(finished, false);
  send({ method: 'turn/completed', params: { threadId: 'thread-A', turn: { id: 'turn-1', status: 'interrupted' } } });
  assert.deepEqual(await turn.completion, { status: 'interrupted', nativeId: 'turn-1' });
  assert.deepEqual(deltas, ['hi']);
  await assert.rejects(() => adapter.startTurn('replay'), code('invalid-state'));
  assert.deepEqual(sent.map(f => f.method), ['initialize', 'initialized', 'thread/resume', 'turn/start', 'turn/interrupt']);
});

test('denial writes no thread or turn request; untrusted server approval never gets an answer', async (t) => {
  const f = fixture(common, false);
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await assert.rejects(() => f.adapter.openThread(), code('unauthorized'));
  f.send({ id: 'server-1', method: 'item/commandExecution/requestApproval', params: {} });
  assert.ok(f.input.destroyed);
  assert.deepEqual(f.sent.map(frame => frame.method), ['initialize', 'initialized']);
});

test('lost start response is ambiguous and cannot be retried on the connection', async (t) => {
  const f = fixture(common, true, 30);
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await f.adapter.openThread();
  await assert.rejects(() => f.adapter.startTurn('no-response'), code('ambiguous'));
  await assert.rejects(() => f.adapter.startTurn('never replay'), code('invalid-state'));
  assert.equal(f.sent.filter(frame => frame.method === 'turn/start').length, 1);
});

test('stream EOF after start quarantines outstanding turn and closes both pipes', async (t) => {
  const f = fixture((frame, send) => {
    common(frame, send);
    if (frame.method === 'turn/start') send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
  });
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await f.adapter.openThread();
  const turn = await f.adapter.startTurn('wait');
  const rejected = assert.rejects(turn.completion, code('ambiguous'));
  f.output.end();
  await rejected;
  assert.ok(f.input.destroyed && f.output.destroyed);
});

test('EOF after valid resume reply does not reopen a closed connection', async (t) => {
  const f = fixture((frame, send) => {
    common(frame, send);
    if (frame.method === 'thread/resume') f.output.emit('end');
  });
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await assert.rejects(() => f.adapter.openThread('thread-A'), code('invalid-state'));
  await assert.rejects(() => f.adapter.startTurn('never sent'), code('invalid-state'));
  assert.equal(f.sent.some(frame => frame.method === 'turn/start'), false);
});

test('malformed oversized frame terminates transport and never appears in an error', async (t) => {
  const f = fixture(common);
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  f.output.write(Buffer.alloc(256 * 1024 + 1, 65));
  assert.ok(f.input.destroyed && f.output.destroyed);
  await assert.rejects(() => f.adapter.openThread(), code('invalid-state'));
});

test('resume error retains numeric RPC code but never provider message text', async (t) => {
  const f = fixture((frame, send) => frame.method === 'thread/resume'
    ? send({ id: frame.id, error: { code: -32602, message: 'DO NOT LEAK' } })
    : common(frame, send));
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await assert.rejects(() => f.adapter.openThread('thread-A'), (error: unknown) => {
    assert.ok(error instanceof ProviderExecutionError);
    assert.equal(error.code, 'remote');
    assert.equal(error.remoteCode, -32602);
    assert.doesNotMatch(error.message, /DO NOT LEAK/);
    return true;
  });
});

for (const method of ['thread/start', 'turn/start'] as const) {
  test(`definitive ${method} rejection preserves the remote code without retry or disclosure`, async (t) => {
    let bindings = 0;
    const f = fixture((frame, send) => {
      if (frame.method === method) {
        send({ id: frame.id, error: { code: -32602, message: 'DO NOT LEAK' } });
      } else common(frame, send);
    }, true, 500, async () => { ++bindings; return true; });
    t.after(() => f.adapter.close());
    await f.adapter.initialize();
    if (method === 'turn/start') await f.adapter.openThread();
    const operation = method === 'thread/start'
      ? () => f.adapter.openThread()
      : () => f.adapter.startTurn('fixture');
    await assert.rejects(operation, (error: unknown) => {
      assert.ok(error instanceof ProviderExecutionError);
      assert.equal(error.code, 'remote');
      assert.equal(error.phase, method);
      assert.equal(error.remoteCode, -32602);
      assert.doesNotMatch(error.message, /DO NOT LEAK/);
      return true;
    });
    assert.equal(bindings, method === 'thread/start' ? 0 : 1);
    assert.ok(f.input.destroyed && f.output.destroyed);
    await assert.rejects(operation, code('invalid-state'));
    assert.equal(f.sent.filter(frame => frame.method === method).length, 1);
  });
}

for (const method of ['thread/start', 'turn/start'] as const) {
  for (const [name, response] of [
    ['both error and result', { error: { code: -32602, message: 'fixture' }, result: {} }],
    ['missing message', { error: { code: -32602 } }],
    ['fractional code', { error: { code: -32602.5, message: 'fixture' } }],
  ] as const) {
    test(`malformed ${method} rejection (${name}) remains ambiguous`, async (t) => {
      const f = fixture((frame, send) => {
        if (frame.method === method) send({ id: frame.id, ...response });
        else common(frame, send);
      });
      t.after(() => f.adapter.close());
      await f.adapter.initialize();
      if (method === 'turn/start') await f.adapter.openThread();
      await assert.rejects(
        method === 'thread/start' ? () => f.adapter.openThread() : () => f.adapter.startTurn('fixture'),
        code('ambiguous'),
      );
      assert.ok(f.input.destroyed && f.output.destroyed);
    });
  }
}

test('authorization callback cannot synchronously re-enter thread admission or reopen after close', async (t) => {
  let nested: Promise<unknown> | undefined;
  let entered = false;
  const f = fixture(common, () => {
    if (!entered) {
      entered = true;
      nested = f.adapter.openThread();
      void nested.catch(() => {});
    }
    return true;
  });
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await f.adapter.openThread();
  assert.ok(nested);
  await assert.rejects(nested, code('invalid-state'));
  assert.equal(f.sent.filter(frame => frame.method === 'thread/start').length, 1);

  const closed = fixture(common, () => { closed.adapter.close(); return true; });
  t.after(() => closed.adapter.close());
  await closed.adapter.initialize();
  await assert.rejects(() => closed.adapter.openThread(), code('invalid-state'));
  assert.equal(closed.sent.some(frame => frame.method === 'thread/start'), false);
});

test('lost creation response is ambiguous and never opens another thread', async (t) => {
  const f = fixture((frame, send) => {
    if (frame.method === 'initialize') common(frame, send);
  }, true, 30);
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await assert.rejects(() => f.adapter.openThread(), code('ambiguous'));
  await assert.rejects(() => f.adapter.openThread(), code('invalid-state'));
  assert.equal(f.sent.filter(frame => frame.method === 'thread/start').length, 1);
});

test('cumulative output limit stops an otherwise valid per-frame flood', async (t) => {
  const f = fixture((frame, send) => {
    common(frame, send);
    if (frame.method === 'turn/start') send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
  });
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await f.adapter.openThread();
  let delivered = 0;
  const turn = await f.adapter.startTurn('bounded stream', delta => { delivered += Buffer.byteLength(delta); });
  const rejects = assert.rejects(turn.completion, code('ambiguous'));
  for (let i = 0; i < 10 && !f.output.destroyed; ++i) {
    f.send({ method: 'item/agentMessage/delta',
      params: { threadId: 'thread-A', turnId: 'turn-1', delta: 'a'.repeat(120 * 1024) } });
  }
  await rejects;
  assert.ok(f.input.destroyed && f.output.destroyed);
  assert.ok(delivered < 1024 * 1024);
});

test('consumer backpressure refusal closes the stream without buffering or retry', async (t) => {
  const f = fixture((frame, send) => {
    common(frame, send);
    if (frame.method === 'turn/start') send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
  });
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await f.adapter.openThread();
  let delivered = 0;
  const turn = await f.adapter.startTurn('bounded stream', () => { ++delivered; return false; });
  const rejects = assert.rejects(turn.completion, code('ambiguous'));
  f.send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-A', turnId: 'turn-1', delta: 'one' } });
  f.send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-A', turnId: 'turn-1', delta: 'two' } });
  await rejects;
  assert.equal(delivered, 1);
  assert.equal(f.sent.filter(frame => frame.method === 'turn/start').length, 1);
});


for (const [name, params] of [
  ['numeric delta', { turnId: 'turn-1', delta: 42 }],
  ['missing delta', { turnId: 'turn-1' }],
  ['missing turn id', { delta: 'lost' }],
] as const) {
  test(`malformed agent output (${name}) quarantines the turn instead of completing without it`, async (t) => {
    const f = fixture((frame, send) => {
      common(frame, send);
      if (frame.method === 'turn/start') send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
    });
    t.after(() => f.adapter.close());
    await f.adapter.initialize();
    await f.adapter.openThread();
    const deltas: string[] = [];
    const turn = await f.adapter.startTurn('bounded stream', delta => { deltas.push(delta); });
    const rejects = assert.rejects(turn.completion, code('ambiguous'));
    f.send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-A', ...params } });
    f.send({ method: 'turn/completed', params: { threadId: 'thread-A', turn: { id: 'turn-1', status: 'completed' } } });
    await rejects;
    assert.deepEqual(deltas, []);
    assert.ok(f.input.destroyed && f.output.destroyed);
  });
}

for (const [name, params] of [
  ['missing params', undefined],
  ['null params', null],
  ['array params', []],
  ['missing thread id', { turnId: 'turn-1', delta: 'lost' }],
  ['invalid thread id', { threadId: '', turnId: 'turn-1', delta: 'lost' }],
  ['invalid turn id', { threadId: 'thread-A', turnId: '', delta: 'lost' }],
  ['conflicting thread id', { threadId: 'thread-B', turnId: 'turn-1', delta: 'lost' }],
] as const) {
  test(`unattributed agent output (${name}) quarantines rather than completing partially`, async (t) => {
    const f = fixture((frame, send) => {
      common(frame, send);
      if (frame.method === 'turn/start') send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
    });
    t.after(() => f.adapter.close());
    await f.adapter.initialize();
    await f.adapter.openThread();
    const deltas: string[] = [];
    const turn = await f.adapter.startTurn('bounded stream', delta => { deltas.push(delta); });
    const rejected = assert.rejects(turn.completion, code('ambiguous'));
    f.send({ method: 'item/agentMessage/delta', params });
    f.send({ method: 'turn/completed', params: { threadId: 'thread-A', turn: { id: 'turn-1', status: 'completed' } } });
    await rejected;
    assert.deepEqual(deltas, []);
    assert.ok(f.input.destroyed && f.output.destroyed);
    await assert.rejects(() => f.adapter.startTurn('never replay'), code('invalid-state'));
  });
}

test('agent output before the start reply is ambiguous, never silently lost', async (t) => {
  const f = fixture((frame, send) => {
    common(frame, send);
    if (frame.method !== 'turn/start') return;
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-A', turnId: 'turn-1', delta: 'early' } });
    send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
  });
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await f.adapter.openThread();
  await assert.rejects(() => f.adapter.startTurn('bounded stream', () => {}), code('ambiguous'));
  assert.equal(f.sent.filter(frame => frame.method === 'turn/start').length, 1);
});

test('well-formed output for another turn is ignored without failing the active turn', async (t) => {
  const f = fixture((frame, send) => {
    common(frame, send);
    if (frame.method === 'turn/start') send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
  });
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await f.adapter.openThread();
  const deltas: string[] = [];
  const turn = await f.adapter.startTurn('bounded stream', delta => { deltas.push(delta); });
  f.send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-A', turnId: 'turn-0', delta: 'stale' } });
  f.send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-B', turnId: 'turn-2', delta: 'other thread' } });
  f.send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-A', turnId: 'turn-1', delta: 'ok' } });
  f.send({ method: 'turn/completed', params: { threadId: 'thread-A', turn: { id: 'turn-1', status: 'completed' } } });
  assert.deepEqual(await turn.completion, { status: 'completed', nativeId: 'turn-1' });
  assert.deepEqual(deltas, ['ok']);
});

for (const [name, params] of [
  ['missing params', undefined],
  ['null params', null],
  ['array params', []],
  ['missing thread id', { turn: { id: 'turn-1', status: 'completed' } }],
  ['invalid thread id', { threadId: '', turn: { id: 'turn-1', status: 'completed' } }],
  ['missing turn', { threadId: 'thread-A' }],
  ['array turn', { threadId: 'thread-A', turn: [] }],
  ['missing turn id', { threadId: 'thread-A', turn: { status: 'completed' } }],
  ['invalid turn id', { threadId: 'thread-A', turn: { id: '', status: 'completed' } }],
  ['missing status', { threadId: 'thread-A', turn: { id: 'turn-1' } }],
  ['invalid status on active turn', { threadId: 'thread-A', turn: { id: 'turn-1', status: 'unknown' } }],
  ['invalid status on other turn', { threadId: 'thread-B', turn: { id: 'other-turn', status: 'unknown' } }],
  ['active turn with contradictory thread', { threadId: 'thread-B', turn: { id: 'turn-1', status: 'completed' } }],
  ['active thread with contradictory turn', { threadId: 'thread-A', turn: { id: 'other-turn', status: 'completed' } }],
] as const) {
  test(`malformed or contradictory terminal event (${name}) quarantines despite later valid completion`, async (t) => {
    const f = fixture((frame, send) => {
      common(frame, send);
      if (frame.method === 'turn/start') send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
    });
    t.after(() => f.adapter.close());
    await f.adapter.initialize();
    await f.adapter.openThread();
    const turn = await f.adapter.startTurn('fixture');
    const rejected = assert.rejects(turn.completion, code('ambiguous'));
    f.send({ method: 'turn/completed', params });
    f.send({ method: 'turn/completed', params: { threadId: 'thread-A', turn: { id: 'turn-1', status: 'completed' } } });
    await rejected;
    assert.ok(f.input.destroyed && f.output.destroyed);
    await assert.rejects(() => f.adapter.startTurn('never replay'), code('invalid-state'));
    assert.equal(f.sent.filter(frame => frame.method === 'turn/start').length, 1);
  });
}

test('terminal event before native turn identity is known quarantines the start response', async (t) => {
  const f = fixture((frame, send) => {
    common(frame, send);
    if (frame.method !== 'turn/start') return;
    send({ method: 'turn/completed', params: { threadId: 'thread-B', turn: { id: 'other-turn', status: 'completed' } } });
    send({ id: frame.id, result: { turn: { id: 'turn-1' } } });
    send({ method: 'turn/completed', params: { threadId: 'thread-A', turn: { id: 'turn-1', status: 'completed' } } });
  });
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await f.adapter.openThread();
  await assert.rejects(() => f.adapter.startTurn('fixture'), code('ambiguous'));
  await assert.rejects(() => f.adapter.startTurn('never replay'), code('invalid-state'));
  assert.ok(f.input.destroyed && f.output.destroyed);
});

test('thread open waits for ownership readback and cannot submit a turn while binding is pending', async (t) => {
  let markEntered!: (value: { nativeId: string; resumed: boolean }) => void;
  let finish!: (value: boolean) => void;
  const entered = new Promise<{ nativeId: string; resumed: boolean }>(resolve => { markEntered = resolve; });
  const release = new Promise<boolean>(resolve => { finish = resolve; });
  const f = fixture(common, true, 500, async ({ nativeId, resumed }) => {
    markEntered({ nativeId, resumed });
    return release;
  });
  t.after(() => { finish(false); f.adapter.close(); });
  await f.adapter.initialize();
  const opened = f.adapter.openThread('thread-A');
  void opened.catch(() => {});
  assert.deepEqual(await Promise.race([entered, opened]), { nativeId: 'thread-A', resumed: true });
  await assert.rejects(() => f.adapter.startTurn('no turn until bound'), code('invalid-state'));
  assert.equal(f.sent.some(frame => frame.method === 'turn/start'), false);
  finish(true);
  assert.equal(await opened, 'thread-A');
});

test('rejected new thread binding is ambiguous and never enables a turn', async (t) => {
  const f = fixture(common, true, 500, async () => false);
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await assert.rejects(() => f.adapter.openThread(), code('ambiguous'));
  await assert.rejects(() => f.adapter.openThread(), code('invalid-state'));
  await assert.rejects(() => f.adapter.startTurn('do not send'), code('invalid-state'));
  assert.deepEqual(f.sent.map(frame => frame.method), ['initialize', 'initialized', 'thread/start']);
});

test('stalled binding aborts its signal and quarantines the new session', async (t) => {
  let signal: AbortSignal | undefined;
  const f = fixture(common, true, 30, binding => {
    signal = binding.signal;
    return new Promise<boolean>(() => {});
  });
  t.after(() => f.adapter.close());
  await f.adapter.initialize();
  await assert.rejects(() => f.adapter.openThread(), code('ambiguous'));
  assert.equal(signal?.aborted, true);
  assert.ok(f.input.destroyed);
});


test('an unconfigured binding cannot send either thread RPC', async (t) => {
  const methods: string[] = [];
  const output = new PassThrough();
  const input = new Writable({ write(chunk, _, done) {
    const frame = JSON.parse(String(chunk));
    methods.push(frame.method);
    common(frame, value => output.write(JSON.stringify(value) + '\n'));
    done();
  } });
  const adapter = new CodexStdioAdapter(input, output, () => true, 500);
  t.after(() => adapter.close());
  await adapter.initialize();
  await assert.rejects(() => adapter.openThread(), code('unauthorized'));
  await assert.rejects(() => adapter.openThread('thread-A'), code('unauthorized'));
  assert.deepEqual(methods, ['initialize', 'initialized']);
});
