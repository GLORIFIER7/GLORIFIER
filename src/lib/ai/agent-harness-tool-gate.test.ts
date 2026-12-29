import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { createHash } from 'node:crypto';
import {
  createGovernedToolGate,
  type GovernedToolDefinition,
  type GovernedToolEvent,
  type GovernedToolGrant,
  type GovernedToolGateDependencies,
} from './agent-harness-tool-gate.ts';

// Model-free, offline tests: a deterministic fake transport stands in for every tool.
// Any network attempt during this file is recorded and fails the final assertion.
const originalFetch = globalThis.fetch;
let networkAttempts = 0;
globalThis.fetch = (async () => {
  networkAttempts += 1;
  throw new Error('network access is not allowed in governed tool gate tests');
}) as typeof fetch;
after(() => {
  globalThis.fetch = originalFetch;
  assert.equal(networkAttempts, 0, 'governed tool gate tests must make no network calls');
});

const NOW = Date.parse('2026-12-16T05:00:00Z');
const SECRET = 'unit-test-secret-value-not-a-credential';

type ReadArgs = { path: string };
const isReadArgs = (value: unknown): value is ReadArgs =>
  typeof value === 'object' && value !== null && !Array.isArray(value) &&
  Object.keys(value).length === 1 && typeof (value as ReadArgs).path === 'string';

function fakeTool(overrides: Partial<GovernedToolDefinition<ReadArgs, unknown>> = {}): GovernedToolDefinition<ReadArgs, unknown> {
  return {
    name: 'repo.read_file',
    capability: 'repository.inspect',
    risk: 'low',
    costMicrousd: 0,
    timeoutMs: 200,
    maxAttempts: 1,
    idempotent: true,
    validateTarget: (target) => target === 'github:GLORIFIER7/GLORIFIER',
    validateArgs: isReadArgs,
    handler: async (args) => ({ path: args.path, bytes: 12 }),
    ...overrides,
  };
}

function grantFor(overrides: Partial<GovernedToolGrant> = {}): GovernedToolGrant {
  return {
    grantId: 'grant-1',
    principal: 'github:32674233',
    missionId: 'mission-1',
    tool: 'repo.read_file',
    target: 'github:GLORIFIER7/GLORIFIER',
    expiresAt: '2026-12-16T06:00:00Z',
    revoked: false,
    evidence: 'VERIFIED',
    zeroCost: true,
    humanApproved: false,
    ...overrides,
  };
}

let callSequence = 0;
function call(overrides: Record<string, unknown> = {}) {
  callSequence += 1;
  return {
    callId: `call-${callSequence}`,
    principal: 'github:32674233',
    sessionId: 'session-a',
    missionId: 'mission-1',
    tool: 'repo.read_file',
    target: 'github:GLORIFIER7/GLORIFIER',
    args: { path: 'README.md' },
    ...overrides,
  } as Parameters<ReturnType<typeof createGovernedToolGate>['execute']>[0];
}

function harness(options: {
  tools?: GovernedToolDefinition<any, any>[];
  grant?: GovernedToolGrant | null | ((request: { principal: string }) => GovernedToolGrant | null);
  owners?: Record<string, string>;
  quota?: number;
  overrides?: Partial<GovernedToolGateDependencies>;
} = {}) {
  const claimed = new Set<string>();
  const events: GovernedToolEvent[] = [];
  let quota = options.quota ?? Number.POSITIVE_INFINITY;
  const owners = options.owners ?? { 'session-a': 'github:32674233' };
  const grant = options.grant === undefined ? grantFor() : options.grant;
  const gate = createGovernedToolGate({
    catalog: options.tools ?? [fakeTool()],
    resolveGrant: async (request) => (typeof grant === 'function' ? grant(request) : grant),
    resolveSessionPrincipal: async (sessionId) => owners[sessionId] ?? null,
    claimCall: async (callId) => {
      if (claimed.has(callId)) return false;
      claimed.add(callId);
      return true;
    },
    consumeQuota: async () => {
      if (quota <= 0) return false;
      quota -= 1;
      return true;
    },
    now: () => NOW,
    onEvent: (event) => events.push(event),
    ...options.overrides,
  });
  return { gate, events };
}

test('catalog must be explicit, zero-cost and bounded', () => {
  const deps = { resolveGrant: async () => null, resolveSessionPrincipal: async () => null, claimCall: async () => true, consumeQuota: async () => true };
  assert.throws(() => createGovernedToolGate({ ...deps, catalog: [] }), /at least one tool/);
  assert.throws(() => createGovernedToolGate({ ...deps, catalog: [fakeTool({ costMicrousd: 1 })] }), /not zero-cost/);
  assert.throws(() => createGovernedToolGate({ ...deps, catalog: [fakeTool({ idempotent: false, maxAttempts: 2 })] }), /only when idempotent/);
  assert.throws(() => createGovernedToolGate({ ...deps, catalog: [fakeTool({ maxAttempts: 4 })] }), /at most 3/);
  assert.throws(() => createGovernedToolGate({ ...deps, catalog: [fakeTool({ timeoutMs: 0 })] }), /timeout/);
  assert.throws(() => createGovernedToolGate({ ...deps, catalog: [fakeTool(), fakeTool()] }), /duplicate tool/);
  assert.throws(() => createGovernedToolGate({ ...deps, catalog: [fakeTool({ risk: 'none' as never })] }), /risk/);
  assert.throws(() => createGovernedToolGate({ ...deps, catalog: [fakeTool()], consumeQuota: undefined as never }), /consumeQuota/);
});

test('an authorized low-risk call completes with a correlated, redacted receipt', async () => {
  const { gate, events } = harness();
  const outcome = await gate.execute(call({ args: { path: SECRET } }));
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(outcome.result, { path: SECRET, bytes: 12 });
  const { receipt } = outcome;
  assert.equal(receipt.receiptVersion, 'glorifier.tool-call-receipt/v1');
  assert.equal(receipt.grantId, 'grant-1');
  assert.equal(receipt.missionId, 'mission-1');
  assert.equal(receipt.attempts, 1);
  assert.equal(receipt.costMicrousd, 0);
  assert.match(receipt.argsSha256 ?? '', /^[a-f0-9]{64}$/);
  assert.match(receipt.resultSha256 ?? '', /^[a-f0-9]{64}$/);
  assert.match(receipt.receiptSha256, /^[a-f0-9]{64}$/);
  assert.ok(Object.isFrozen(receipt));
  assert.deepEqual(events.map((event) => event.type), ['tool.requested', 'tool.attempt.started', 'tool.completed']);
  assert.ok(events.every((event) => event.callId === receipt.callId && event.sessionId === 'session-a'));
  assert.ok(!JSON.stringify(receipt).includes(SECRET), 'receipt must not contain raw arguments');
  assert.ok(!JSON.stringify(events).includes(SECRET), 'events must not contain raw arguments');
  assert.deepEqual(gate.listTools().map((tool) => tool.name), ['repo.read_file']);
});

test('unknown tools, disallowed targets and invalid arguments are denied before execution', async () => {
  let runs = 0;
  const { gate } = harness({ tools: [fakeTool({ handler: async () => { runs += 1; return null; } })] });
  assert.equal((await gate.execute(call({ tool: 'shell.exec' }))).reason, 'unknown-tool');
  assert.equal((await gate.execute(call({ target: 'github:someone/else' }))).reason, 'target-not-allowed');
  assert.equal((await gate.execute(call({ args: { path: 1 } }))).reason, 'invalid-arguments');
  assert.equal((await gate.execute(call({ args: { path: 'a', extra: true } }))).reason, 'invalid-arguments');
  assert.equal((await gate.execute({ ...call(), extra: 1 } as never)).reason, 'invalid-call');
  assert.equal((await gate.execute(call({ principal: ' padded' }))).reason, 'invalid-call');
  assert.equal(runs, 0);
});

test('grants are bound to principal, mission, tool and target', async () => {
  let runs = 0;
  const tools = [fakeTool({ handler: async () => { runs += 1; return null; } })];
  for (const grant of [grantFor({ tool: 'repo.write_file' }), grantFor({ target: 'github:other/repo' }),
    grantFor({ missionId: 'mission-2' }), grantFor({ principal: 'github:1' })]) {
    const { gate } = harness({ tools, grant });
    const outcome = await gate.execute(call());
    assert.equal(outcome.status, 'denied');
    assert.equal(outcome.reason, 'grant-scope-mismatch');
  }
  assert.equal(runs, 0);
});

test('a principal cannot drive a session it does not own', async () => {
  const { gate } = harness({ owners: { 'session-a': 'github:999' } });
  assert.equal((await gate.execute(call())).reason, 'principal-mismatch');
  assert.equal((await gate.execute(call({ sessionId: 'session-missing' }))).reason, 'unknown-session');
});

test('absent, stale, revoked or unverified authority denies the call', async () => {
  const cases: Array<[GovernedToolGrant | null, string]> = [
    [null, 'no-authority'],
    [grantFor({ expiresAt: '2026-12-16T05:00:00Z' }), 'grant-expired'],
    [grantFor({ expiresAt: '2026-12-16 06:00:00' }), 'grant-expired'],
    [grantFor({ revoked: true }), 'grant-revoked'],
    [grantFor({ evidence: 'NOT VERIFIED' }), 'grant-unverified'],
    [grantFor({ zeroCost: false }), 'grant-unverified'],
  ];
  for (const [grant, reason] of cases) {
    const { gate } = harness({ grant });
    const outcome = await gate.execute(call());
    assert.equal(outcome.status, 'denied');
    assert.equal(outcome.reason, reason);
    assert.equal(outcome.receipt.attempts, 0);
  }
  const { gate } = harness({ overrides: { resolveGrant: async () => { throw new Error('store down'); } } });
  assert.equal((await gate.execute(call())).reason, 'grant-lookup-failed');
});

test('high-risk and irreversible tools need a human-approved grant', async () => {
  const tools = [fakeTool({ name: 'repo.write_file', risk: 'irreversible', idempotent: false })];
  const denied = harness({ tools, grant: grantFor({ tool: 'repo.write_file' }) });
  assert.equal((await denied.gate.execute(call({ tool: 'repo.write_file' }))).reason, 'human-approval-required');
  const approved = harness({ tools, grant: grantFor({ tool: 'repo.write_file', humanApproved: true }) });
  assert.equal((await approved.gate.execute(call({ tool: 'repo.write_file' }))).status, 'completed');
});

test('quota exhaustion denies further calls', async () => {
  const { gate } = harness({ quota: 1 });
  assert.equal((await gate.execute(call())).status, 'completed');
  assert.equal((await gate.execute(call())).reason, 'quota-exhausted');
});

test('replayed and concurrent duplicate call ids execute at most once', async () => {
  let runs = 0;
  const { gate } = harness({ tools: [fakeTool({ handler: async () => { runs += 1; return runs; } })] });
  const first = call();
  assert.equal((await gate.execute(first)).status, 'completed');
  assert.equal((await gate.execute({ ...first })).reason, 'duplicate-call');
  const concurrent = call();
  const outcomes = await Promise.all([gate.execute(concurrent), gate.execute({ ...concurrent }), gate.execute({ ...concurrent })]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'completed').length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.reason === 'duplicate-call').length, 2);
  assert.equal(runs, 2);
  // A denied call's id is spent too, so it cannot be replayed once authority appears.
  const deniedId = call({ tool: 'shell.exec' });
  assert.equal((await gate.execute(deniedId)).reason, 'unknown-tool');
  assert.equal((await gate.execute({ ...deniedId, tool: 'repo.read_file' })).reason, 'duplicate-call');
});

test('session state never leaks across sessions or principals', async () => {
  const seen: Array<unknown> = [];
  const tools = [fakeTool({
    handler: async (args, context) => {
      seen.push(context.sessionState.get('marker') ?? null);
      context.sessionState.set('marker', `${context.principal}/${context.sessionId}/${args.path}`);
      return null;
    },
  })];
  const owners = { 'session-a': 'github:32674233', 'session-b': 'github:32674233', 'session-c': 'github:2' };
  const { gate } = harness({ tools, owners, grant: (request) => grantFor({ principal: request.principal }) });
  await gate.execute(call({ args: { path: 'one' } }));
  await gate.execute(call({ sessionId: 'session-b', args: { path: 'two' } }));
  await gate.execute(call({ sessionId: 'session-c', principal: 'github:2' }));
  await gate.execute(call({ args: { path: 'three' } }));
  assert.deepEqual(seen, [null, null, null, 'github:32674233/session-a/one']);
  assert.equal(gate.endSession('github:32674233', 'session-a'), true);
  await gate.execute(call({ args: { path: 'four' } }));
  assert.equal(seen.at(-1), null, 'ended session state is dropped');
});

test('a non-idempotent call that times out is aborted and needs reconciliation', async () => {
  let handlerSignal: AbortSignal | undefined;
  const tools = [fakeTool({
    idempotent: false,
    timeoutMs: 20,
    handler: (_args, context) => { handlerSignal = context.signal; return new Promise(() => {}); },
  })];
  const { gate } = harness({ tools });
  const outcome = await gate.execute(call());
  assert.equal(outcome.status, 'timed-out');
  assert.equal(outcome.receipt.reconciliationRequired, true);
  assert.equal(outcome.receipt.attempts, 1);
  assert.equal(handlerSignal?.aborted, true);
});

test('external cancellation stops the attempt and is never retried', async () => {
  let runs = 0;
  const tools = [fakeTool({
    maxAttempts: 3,
    timeoutMs: 5_000,
    handler: () => { runs += 1; return new Promise(() => {}); },
  })];
  const { gate } = harness({ tools });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  const outcome = await gate.execute(call(), { signal: controller.signal });
  assert.equal(outcome.status, 'cancelled');
  assert.equal(outcome.reason, 'cancelled-during-attempt');
  assert.equal(runs, 1);
  const already = new AbortController();
  already.abort();
  const before = await gate.execute(call(), { signal: already.signal });
  assert.equal(before.reason, 'cancelled-before-attempt');
  assert.equal(runs, 1);
});

test('retries are bounded, idempotent-only and recheck authority each attempt', async () => {
  let flaky = 0;
  const retrying = harness({ tools: [fakeTool({ maxAttempts: 3, handler: async () => { flaky += 1; if (flaky < 3) throw new Error('transient'); return 'ok'; } })] });
  const recovered = await retrying.gate.execute(call());
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.receipt.attempts, 3);

  let failing = 0;
  const exhausted = harness({ tools: [fakeTool({ maxAttempts: 3, handler: async () => { failing += 1; throw new Error('down'); } })] });
  const gaveUp = await exhausted.gate.execute(call());
  assert.equal(gaveUp.status, 'failed');
  assert.equal(gaveUp.receipt.attempts, 3);
  assert.equal(gaveUp.receipt.reconciliationRequired, false);
  assert.equal(failing, 3);

  let once = 0;
  const single = harness({ tools: [fakeTool({ idempotent: false, handler: async () => { once += 1; throw new Error('down'); } })] });
  const noRetry = await single.gate.execute(call());
  assert.equal(noRetry.status, 'failed');
  assert.equal(noRetry.receipt.reconciliationRequired, true);
  assert.equal(once, 1);

  let revoked = false;
  let revokedRuns = 0;
  const revocation = harness({
    grant: () => grantFor({ revoked }),
    tools: [fakeTool({ maxAttempts: 3, handler: async () => { revokedRuns += 1; revoked = true; throw new Error('transient'); } })],
  });
  const stopped = await revocation.gate.execute(call());
  assert.equal(stopped.status, 'denied');
  assert.equal(stopped.reason, 'grant-revoked');
  assert.equal(stopped.receipt.attempts, 1);
  assert.equal(revokedRuns, 1);
});

test('retries stay bound to the first admitted grant', async () => {
  let rotated = false;
  let runs = 0;
  const { gate } = harness({
    grant: () => grantFor({ grantId: rotated ? 'grant-2' : 'grant-1' }),
    tools: [fakeTool({ maxAttempts: 3, handler: async () => { runs += 1; rotated = true; throw new Error('transient'); } })],
  });
  const outcome = await gate.execute(call());
  assert.equal(outcome.status, 'denied');
  assert.equal(outcome.reason, 'grant-changed');
  assert.equal(outcome.receipt.grantId, 'grant-1');
  assert.equal(runs, 1);
});

test('digests follow JSON semantics for undefined values', async () => {
  const { gate } = harness({ tools: [fakeTool({ handler: async () => undefined })] });
  const empty = await gate.execute(call());
  assert.equal(empty.status, 'completed');
  assert.match(empty.receipt.resultSha256 ?? '', /^[a-f0-9]{64}$/);
  const sparse = harness({ tools: [fakeTool({ handler: async () => ({ a: 1, b: undefined }) })] });
  const dense = harness({ tools: [fakeTool({ handler: async () => ({ a: 1 }) })] });
  assert.equal((await sparse.gate.execute(call())).receipt.resultSha256, (await dense.gate.execute(call())).receipt.resultSha256);
});

test('a malformed request spends its call id, and ledger failures are reported as such', async () => {
  let runs = 0;
  const { gate } = harness({ tools: [fakeTool({ handler: async () => { runs += 1; return null; } })] });
  const malformed = call({ tool: ' padded' });
  assert.equal((await gate.execute(malformed)).reason, 'invalid-call');
  assert.equal((await gate.execute({ ...malformed, tool: 'repo.read_file' })).reason, 'duplicate-call');
  assert.equal(runs, 0);
  const failing = harness({ overrides: { claimCall: async () => { throw new Error('ledger down'); } } });
  assert.equal((await failing.gate.execute(call())).reason, 'claim-failed');
});

test('arguments are snapshotted at admission', async () => {
  let received: unknown;
  const { gate } = harness({
    tools: [fakeTool({ handler: async (args) => { received = args; return null; } })],
    overrides: { preToolUse: [async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return null; }] },
  });
  const args = { path: 'README.md' };
  const pending = gate.execute(call({ args }));
  args.path = '/etc/passwd';
  const outcome = await pending;
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(received, { path: 'README.md' });
});

test('class-based tool definitions keep their methods; undigestable results are withheld', async () => {
  class ReadTool {
    name = 'repo.read_file'; capability = 'repository.inspect'; risk = 'low' as const; costMicrousd = 0;
    timeoutMs = 200; maxAttempts = 1; idempotent = true;
    validateTarget(target: string) { return target === 'github:GLORIFIER7/GLORIFIER'; }
    validateArgs(args: unknown): args is ReadArgs { return isReadArgs(args); }
    async handler(args: ReadArgs) { return { path: args.path }; }
  }
  const { gate } = harness({ tools: [new ReadTool()] });
  assert.equal((await gate.execute(call())).status, 'completed');
  const mapResult = harness({ tools: [fakeTool({ handler: async () => new Map([['a', 1]]) })] });
  const withheld = await mapResult.gate.execute(call());
  assert.equal(withheld.reason, 'result-not-digestable');
  assert.equal(withheld.receipt.resultWithheld, true);
  assert.equal(Object.hasOwn(withheld, 'result'), false);
});

test('authority, ownership and quota are rechecked before every attempt', async () => {
  let owner = 'github:32674233';
  let ownerRuns = 0;
  const ownership = harness({
    overrides: { resolveSessionPrincipal: async () => owner },
    tools: [fakeTool({ maxAttempts: 3, handler: async () => { ownerRuns += 1; owner = 'github:999'; throw new Error('transient'); } })],
  });
  const moved = await ownership.gate.execute(call());
  assert.equal(moved.reason, 'principal-mismatch');
  assert.equal(ownerRuns, 1);

  let quotaRuns = 0;
  const quota = harness({ quota: 1, tools: [fakeTool({ maxAttempts: 3, handler: async () => { quotaRuns += 1; throw new Error('transient'); } })] });
  const spent = await quota.gate.execute(call());
  assert.equal(spent.reason, 'quota-exhausted');
  assert.equal(spent.receipt.attempts, 1);
  assert.equal(quotaRuns, 1);

  let revoked = false;
  let hookRuns = 0;
  const revokedDuringHook = harness({
    grant: () => grantFor({ revoked }),
    tools: [fakeTool({ handler: async () => { hookRuns += 1; return null; } })],
    overrides: { preToolUse: [() => { revoked = true; return null; }] },
  });
  const stopped = await revokedDuringHook.gate.execute(call());
  assert.equal(stopped.reason, 'grant-revoked');
  assert.equal(stopped.receipt.attempts, 0);
  assert.equal(hookRuns, 0);
});

test('an attempt that times out is never retried, even for an idempotent tool', async () => {
  let runs = 0;
  const { gate } = harness({ tools: [fakeTool({ maxAttempts: 3, timeoutMs: 20, handler: () => { runs += 1; return new Promise(() => {}); } })] });
  const outcome = await gate.execute(call());
  assert.equal(outcome.status, 'timed-out');
  assert.equal(outcome.receipt.reconciliationRequired, true);
  assert.equal(runs, 1);
});

test('hooks are bounded by the tool deadline', async () => {
  let runs = 0;
  const tools = [fakeTool({ timeoutMs: 20, handler: async () => { runs += 1; return { token: SECRET }; } })];
  const slowPre = harness({ tools, overrides: { preToolUse: [() => new Promise(() => {})] } });
  assert.equal((await slowPre.gate.execute(call())).reason, 'pre-hook-timeout');
  assert.equal(runs, 0);
  const slowPost = harness({ tools, overrides: { postToolUse: [() => new Promise(() => {})] } });
  const withheld = await slowPost.gate.execute(call());
  assert.equal(withheld.reason, 'post-hook-error');
  assert.equal(withheld.receipt.resultWithheld, true);
  assert.ok(!JSON.stringify(withheld).includes(SECRET));
});

test('grant expiry accepts millisecond ISO timestamps and rejects impossible dates', async () => {
  assert.equal((await harness({ grant: grantFor({ expiresAt: '2026-12-16T06:00:00.000Z' }) }).gate.execute(call())).status, 'completed');
  assert.equal((await harness({ grant: grantFor({ expiresAt: '2027-02-30T06:00:00Z' }) }).gate.execute(call())).reason, 'grant-expired');
});

test('sparse arrays digest as JSON null entries', async () => {
  const sparse = harness({ tools: [fakeTool({ handler: async () => [, ] })] }); // eslint-disable-line no-sparse-arrays
  const empty = harness({ tools: [fakeTool({ handler: async () => [] })] });
  const nulls = harness({ tools: [fakeTool({ handler: async () => [null] })] });
  const sparseDigest = (await sparse.gate.execute(call())).receipt.resultSha256;
  assert.notEqual(sparseDigest, (await empty.gate.execute(call())).receipt.resultSha256);
  assert.equal(sparseDigest, (await nulls.gate.execute(call())).receipt.resultSha256);
});

test('oversized or deeply nested arguments are denied after the call id is claimed', async () => {
  let runs = 0;
  const tools = [fakeTool({ validateArgs: (value: unknown): value is ReadArgs => true, handler: async () => { runs += 1; return null; } })];
  const { gate } = harness({ tools });
  let deep: Record<string, unknown> = { path: 'x' };
  for (let level = 0; level < 40; level += 1) deep = { nested: deep };
  const nested = call({ args: deep });
  assert.equal((await gate.execute(nested)).reason, 'arguments-too-large');
  assert.equal((await gate.execute({ ...nested, args: { path: 'ok' } })).reason, 'duplicate-call');
  assert.equal((await gate.execute(call({ args: { path: 'x'.repeat(1_048_577) } }))).reason, 'arguments-too-large');
  assert.equal((await gate.execute(call({ args: { items: Array.from({ length: 10_001 }, () => 0) } }))).reason, 'arguments-too-large');
  assert.equal(runs, 0);
});

test('accessor, proxy and non-plain arguments are denied without being invoked', async () => {
  let getterRuns = 0;
  let runs = 0;
  const tools = [fakeTool({ validateArgs: (value: unknown): value is ReadArgs => true, handler: async () => { runs += 1; return null; } })];
  const { gate } = harness({ tools });
  const withGetter = { path: 'x', nested: {} as Record<string, unknown> };
  Object.defineProperty(withGetter.nested, 'secret', { enumerable: true, get() { getterRuns += 1; throw new Error('getter ran'); } });
  assert.equal((await gate.execute(call({ args: withGetter }))).reason, 'invalid-arguments');
  const proxy = new Proxy({}, { ownKeys() { throw new Error('trap'); } });
  assert.equal((await gate.execute(call({ args: { path: 'x', proxy } }))).reason, 'invalid-arguments');
  assert.equal((await gate.execute(call({ args: { when: new Date(0) } }))).reason, 'invalid-arguments');
  const sparse = [] as unknown[];
  sparse.length = 5_000;
  assert.equal((await gate.execute(call({ args: { items: sparse } }))).reason, 'invalid-arguments');
  const hugeSparse = [] as unknown[];
  hugeSparse.length = 1_000_000;
  assert.equal((await gate.execute(call({ args: { items: hugeSparse } }))).reason, 'arguments-too-large');
  const named = Object.assign([1, 2], { hidden: 'not digested' });
  assert.equal((await gate.execute(call({ args: { items: named } }))).reason, 'invalid-arguments');
  assert.equal((await gate.execute(call({ args: { items: [1, [2, 3]] } }))).status, 'completed');
  assert.equal(getterRuns, 0);
  assert.equal(runs, 1);
});

test('a call object whose proxy traps throw is denied, not rejected', async () => {
  let runs = 0;
  const { gate } = harness({ tools: [fakeTool({ handler: async () => { runs += 1; return null; } })] });
  for (const traps of [{ ownKeys() { throw new Error('trap'); } }, { getPrototypeOf() { throw new Error('trap'); } }]) {
    const outcome = await gate.execute(new Proxy(call(), traps) as never);
    assert.equal(outcome.status, 'denied');
    assert.equal(outcome.reason, 'invalid-call');
  }
  let reads = 0;
  const lying = new Proxy(call(), { get(target, key, receiver) { reads += 1; return Reflect.get(target, key, receiver); } });
  assert.equal((await gate.execute(lying as never)).status, 'completed');
  assert.equal(reads, 0);
  assert.equal(runs, 1);
});

test('the receipt digests exactly the result returned to the caller', async () => {
  let reads = 0;
  const { gate } = harness({ tools: [fakeTool({ handler: async () => ({ get value() { reads += 1; return reads; } }) })] });
  const outcome = await gate.execute(call());
  assert.equal(outcome.status, 'completed');
  const returned = (outcome as { result: { value: number } }).result;
  const descriptor = Object.getOwnPropertyDescriptor(returned, 'value');
  assert.ok(descriptor && Object.hasOwn(descriptor, 'value'), 'the returned result is plain data');
  const digest = createHash('sha256').update(JSON.stringify({ value: returned.value })).digest('hex');
  assert.equal(outcome.receipt.resultSha256, digest);
  assert.equal(reads, 1, 'the live result is read once');
});

test('long property names count toward the string budget', async () => {
  let runs = 0;
  const { gate } = harness({ tools: [fakeTool({ validateArgs: (value: unknown): value is ReadArgs => true, handler: async () => { runs += 1; return null; } })] });
  assert.equal((await gate.execute(call({ args: { ['x'.repeat(1_048_577)]: 1 } }))).reason, 'arguments-too-large');
  assert.equal(runs, 0);
});

test('a grant that expires while quota is consumed stops the attempt', async () => {
  let clock = NOW;
  let runs = 0;
  const { gate } = harness({
    tools: [fakeTool({ handler: async () => { runs += 1; return null; } })],
    overrides: { now: () => clock, consumeQuota: async () => { clock = Date.parse('2026-12-16T07:00:00Z'); return true; } },
  });
  const outcome = await gate.execute(call());
  assert.equal(outcome.reason, 'grant-expired');
  assert.equal(outcome.receipt.attempts, 0);
  assert.equal(runs, 0);
});

test('a cancellation raised just before dispatch never starts the handler', async () => {
  let runs = 0;
  const controller = new AbortController();
  const { gate } = harness({
    tools: [fakeTool({ idempotent: false, handler: async () => { runs += 1; return null; } })],
    overrides: { onEvent: (event) => { if (event.type === 'tool.attempt.started') controller.abort(); } },
  });
  const outcome = await gate.execute(call(), { signal: controller.signal });
  assert.equal(outcome.status, 'cancelled');
  assert.equal(runs, 0);
});

test('trusted-store calls are bounded and cancellable', async () => {
  const hung = harness({ overrides: { storeTimeoutMs: 20, resolveGrant: () => new Promise(() => {}) } });
  assert.equal((await hung.gate.execute(call())).reason, 'grant-lookup-failed');
  const hungLedger = harness({ overrides: { storeTimeoutMs: 20, claimCall: () => new Promise(() => {}) } });
  assert.equal((await hungLedger.gate.execute(call())).reason, 'claim-failed');

  let runs = 0;
  const controller = new AbortController();
  const cancelDuringQuota = harness({
    tools: [fakeTool({ handler: async () => { runs += 1; return null; } })],
    // Quota resolves first and the abort lands just after, so only the post-quota recheck can stop the attempt.
    overrides: { consumeQuota: () => ({ then(resolve: (value: boolean) => void) { resolve(true); queueMicrotask(() => controller.abort()); } }) as unknown as Promise<boolean> },
  });
  const outcome = await cancelDuringQuota.gate.execute(call(), { signal: controller.signal });
  assert.equal(outcome.status, 'cancelled');
  assert.equal(outcome.receipt.attempts, 0);
  assert.equal(runs, 0);
  assert.throws(() => harness({ overrides: { storeTimeoutMs: 0 } }), /storeTimeoutMs/);
  const hungQuota = harness({ overrides: { storeTimeoutMs: 20, consumeQuota: () => new Promise(() => {}) } });
  const quotaFailure = await hungQuota.gate.execute(call());
  assert.equal(quotaFailure.reason, 'quota-lookup-failed');
  assert.equal(quotaFailure.receipt.reconciliationRequired, true);
});

test('pre-tool hooks can only deny, cannot change arguments, and fail closed', async () => {
  let received: unknown;
  const tools = [fakeTool({ handler: async (args) => { received = args; return null; } })];
  const denied = harness({ tools, overrides: { preToolUse: [() => ({ decision: 'deny', reason: 'path blocked' })] } });
  assert.equal((await denied.gate.execute(call())).reason, 'hook-denied');
  assert.equal(received, undefined);

  const throwing = harness({ tools, overrides: { preToolUse: [() => { throw new Error('hook bug'); }] } });
  assert.equal((await throwing.gate.execute(call())).reason, 'pre-hook-error');

  const mutating = harness({ tools, overrides: { preToolUse: [(input) => { (input.args as ReadArgs).path = '/etc/passwd'; return null; }] } });
  assert.equal((await mutating.gate.execute(call({ args: { path: 'README.md' } }))).status, 'completed');
  assert.deepEqual(received, { path: 'README.md' });
});

test('post-tool hooks redact results before they reach the caller or receipt', async () => {
  const tools = [fakeTool({ handler: async () => ({ token: SECRET, ok: true }) })];
  const { gate, events } = harness({
    tools,
    overrides: { postToolUse: [({ result }) => ({ result: { ...(result as object), token: '[redacted]' } })] },
  });
  const outcome = await gate.execute(call());
  assert.deepEqual(outcome.result, { token: '[redacted]', ok: true });
  assert.ok(!JSON.stringify(outcome).includes(SECRET));
  assert.ok(!JSON.stringify(events).includes(SECRET));

  const failing = harness({ tools, overrides: { postToolUse: [() => { throw new Error('redactor bug'); }] } });
  const withheld = await failing.gate.execute(call());
  assert.equal(withheld.status, 'completed');
  assert.equal(withheld.receipt.resultWithheld, true);
  assert.equal(withheld.receipt.resultSha256, null);
  assert.equal(Object.hasOwn(withheld, 'result'), false);
});

test('event sink failures do not change outcomes; gate overhead is measured offline', async () => {
  const { gate } = harness({ overrides: { onEvent: () => { throw new Error('sink down'); } } });
  assert.equal((await gate.execute(call())).status, 'completed');

  const measured = harness();
  const iterations = 500;
  const started = process.hrtime.bigint();
  for (let index = 0; index < iterations; index += 1) await measured.gate.execute(call());
  const meanMicroseconds = Number(process.hrtime.bigint() - started) / iterations / 1_000;
  console.log(`governed tool gate: ${iterations} offline calls, mean ${meanMicroseconds.toFixed(1)} µs per call (fake handler, no network)`);
  assert.ok(Number.isFinite(meanMicroseconds));
});

test('cancellation at every store boundary only flags uncertain writes for reconciliation', async () => {
  // Owner and grant are read at admission, before quota and at the final dispatch fence.
  const plan = ['claim', 'owner', 'grant', 'owner', 'grant', 'quota', 'owner', 'grant', 'handler'];
  for (const [stop, stage] of plan.entries()) {
    const parent = new AbortController();
    const trace: string[] = [];
    let interrupted: AbortSignal | undefined;
    let signalledImmediately = false;
    const step = async <T>(name: string, signal: AbortSignal | undefined, result: T): Promise<T> => {
      trace.push(name);
      if (trace.length === stop + 1) {
        interrupted = signal;
        parent.abort(SECRET);
        signalledImmediately = signal?.aborted === true;
        // The store may commit even after cancellation. Its late value must not restart the call.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return result;
    };
    const { gate, events } = harness({
      tools: [fakeTool({ maxAttempts: 3, handler: (_, ctx) => step('handler', ctx.signal, SECRET) })],
      overrides: {
        claimCall: (_, signal) => step('claim', signal, true),
        resolveSessionPrincipal: (_, signal) => step('owner', signal, 'github:32674233'),
        resolveGrant: (_, signal) => step('grant', signal, grantFor()),
        consumeQuota: (_, signal) => step('quota', signal, true),
      },
    });
    const outcome = await gate.execute(call(), { signal: parent.signal });
    const label = 'stop at ' + trace.join(' / ');
    assert.deepEqual(trace, plan.slice(0, stop + 1), label);
    assert.equal(outcome.status, 'cancelled', label);
    assert.equal(outcome.receipt.attempts, stage === 'handler' ? 1 : 0, label);
    assert.equal(outcome.receipt.reconciliationRequired, ['claim', 'quota', 'handler'].includes(stage), label);
    assert.equal(signalledImmediately, true, label);
    assert.notEqual(interrupted, parent.signal, label);
    assert.notEqual(interrupted?.reason, SECRET, label);
    assert.equal(outcome.receipt.resultSha256, null, label);
    assert.equal(events.filter((event) => event.type === 'tool.cancelled').length, 1, label);
    assert.ok(!JSON.stringify([events, outcome]).includes(SECRET), label);
  }
});

test('cancelling before a store write starts leaves no uncertain reservation', async () => {
  let started = false;
  const parent = new AbortController();
  const { gate } = harness({ overrides: { claimCall: async () => { started = true; return true; } } });
  const pending = gate.execute(call(), { signal: parent.signal });
  parent.abort();
  const outcome = await pending;
  assert.equal(outcome.status, 'cancelled');
  assert.equal(started, false);
  assert.equal(outcome.receipt.reconciliationRequired, false);
});

test('a terminal event follows cooperative cleanup even when cleanup rejects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const order: string[] = [];
  const parent = new AbortController();
  const { gate } = harness({
    tools: [fakeTool({
      maxAttempts: 3,
      handler: async (_, context) => {
        order.push('dispatch');
        const stopping = new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }));
        parent.abort();
        await stopping;
        await new Promise<void>((resolve) => setImmediate(resolve));
        order.push('cleaned');
        throw new Error(SECRET);
      },
    })],
    overrides: { onEvent: (event) => { if (event.type === 'tool.cancelled') order.push('receipt'); } },
  });
  const outcome = await gate.execute(call(), { signal: parent.signal });
  assert.deepEqual(order, ['dispatch', 'cleaned', 'receipt']);
  assert.equal(outcome.status, 'cancelled');
  assert.equal(outcome.receipt.reconciliationRequired, true);
  assert.equal(outcome.receipt.attempts, 1);
});

test('an interrupted ledger write has a bounded cleanup window and cannot release a late result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let child: AbortSignal | undefined;
  let finish!: (value: boolean) => void;
  let runs = 0;
  const { gate, events } = harness({
    tools: [fakeTool({ handler: async () => ++runs })],
    overrides: {
      storeTimeoutMs: 10,
      claimCall: (_, signal) => new Promise<boolean>((resolve) => { child = signal; finish = resolve; }),
    },
  });
  const pending = gate.execute(call());
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(10);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(child?.aborted, true);
  assert.equal(events.length, 0);
  t.mock.timers.tick(50);
  const outcome = await pending;
  assert.equal(outcome.reason, 'claim-failed');
  assert.equal(outcome.receipt.reconciliationRequired, true);
  finish(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(runs, 0);
  assert.deepEqual(events.map((event) => event.type), ['tool.denied']);
});

test('a lost or malformed store acknowledgement is distinct from an explicit refusal', async () => {
  for (const key of ['claimCall', 'consumeQuota'] as const) {
    for (const reply of ['lost', 'malformed', 'refused'] as const) {
      const { gate } = harness({ overrides: { [key]: async () => {
        if (reply === 'lost') throw new Error(SECRET);
        if (reply === 'malformed') return null as unknown as boolean;
        return false;
      } } });
      const outcome = await gate.execute(call());
      assert.equal(outcome.status, 'denied');
      assert.equal(outcome.receipt.attempts, 0);
      assert.equal(outcome.receipt.reconciliationRequired, reply !== 'refused', key + ' ' + reply);
    }
  }
});

test('scoped hook cancellation blocks dispatch or withholds an already completed result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const phase of ['before', 'after']) {
    const parent = new AbortController();
    let cleaned = false;
    let calls = 0;
    const cancel = async (_input: unknown, signal?: AbortSignal) => {
      parent.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      cleaned = signal?.aborted === true;
      return null;
    };
    const { gate } = harness({
      tools: [fakeTool({ handler: async () => { calls++; return SECRET; } })],
      overrides: phase === 'before' ? { preToolUse: [cancel] } : { postToolUse: [cancel] },
    });
    const outcome = await gate.execute(call(), { signal: parent.signal });
    assert.equal(cleaned, true);
    assert.equal(calls, phase === 'before' ? 0 : 1);
    assert.equal(outcome.status, phase === 'before' ? 'cancelled' : 'completed');
    assert.equal(outcome.receipt.resultWithheld, phase === 'after');
    assert.equal(Object.hasOwn(outcome, 'result'), false);
  }
});

test('malformed pre-tool verdicts fail closed without invoking accessors', async () => {
  let reads = 0;
  let executions = 0;
  const getter = Object.defineProperty({}, 'decision', { get() { reads++; return 'allow'; } });
  for (const verdict of [{ decision: 'allow' }, false, { decision: 'deny', reason: 'blocked', extra: true }, getter]) {
    const { gate } = harness({
      tools: [fakeTool({ handler: async () => { executions++; return null; } })],
      overrides: { preToolUse: [() => verdict as never] },
    });
    const outcome = await gate.execute(call());
    assert.equal(outcome.status, 'denied');
    assert.equal(outcome.reason, 'pre-hook-invalid');
    assert.equal(outcome.receipt.attempts, 0);
  }
  assert.equal(executions, 0);
  assert.equal(reads, 0);
});

test('malformed post-tool verdicts withhold the completed result without replay or disclosure', async () => {
  let reads = 0;
  let executions = 0;
  const getter = Object.defineProperty({}, 'result', { enumerable: true, get() { reads++; return SECRET; } });
  for (const verdict of [{ decision: 'allow' }, false, { result: SECRET, extra: true }, getter]) {
    const { gate, events } = harness({
      tools: [fakeTool({ handler: async () => { executions++; return SECRET; } })],
      overrides: { postToolUse: [() => verdict as never] },
    });
    const request = call();
    const outcome = await gate.execute(request);
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reason, 'post-hook-invalid');
    assert.equal(outcome.receipt.resultWithheld, true);
    assert.equal(outcome.receipt.resultSha256, null);
    assert.equal(outcome.receipt.attempts, 1);
    assert.equal(Object.hasOwn(outcome, 'result'), false);
    assert.equal(events.at(-1)?.reason, 'post-hook-invalid');
    assert.equal((await gate.execute(request)).reason, 'duplicate-call');
  }
  assert.equal(executions, 4);
  assert.equal(reads, 0);
});

test('revocation during handler or redaction withholds results after an already completed action', async () => {
  for (const revokeDuring of ['handler', 'post-hook'] as const) {
    let revoked = false;
    let executions = 0;
    const { gate, events } = harness({
      grant: () => grantFor({ revoked }),
      tools: [fakeTool({ idempotent: false, handler: async () => {
        executions++;
        if (revokeDuring === 'handler') revoked = true;
        return SECRET;
      } })],
      overrides: { postToolUse: [() => {
        if (revokeDuring === 'post-hook') revoked = true;
        return null;
      }] },
    });
    const request = call();
    const outcome = await gate.execute(request);
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reason, 'result-grant-revoked');
    assert.equal(outcome.receipt.resultWithheld, true);
    assert.equal(outcome.receipt.resultSha256, null);
    assert.equal(outcome.receipt.attempts, 1);
    assert.equal(Object.hasOwn(outcome, 'result'), false);
    assert.equal(events.at(-1)?.reason, 'result-grant-revoked');
    assert.equal((await gate.execute(request)).reason, 'duplicate-call');
    assert.equal(executions, 1);
  }
});

test('unavailable, expired, replaced or foreign result authority never releases completed data', async () => {
  const cases = [
    ['principal-mismatch', 'owner'],
    ['grant-expired', 'expiry'],
    ['grant-changed', 'replacement'],
    ['grant-lookup-failed', 'unavailable'],
  ] as const;
  for (const [reason, scenario] of cases) {
    let completed = false;
    const { gate } = harness({
      tools: [fakeTool({ handler: async () => { completed = true; return SECRET; } })],
      overrides: {
        resolveSessionPrincipal: async () => completed && scenario === 'owner' ? 'github:1' : 'github:32674233',
        resolveGrant: async () => {
          if (!completed) return grantFor();
          if (scenario === 'unavailable') throw new Error('synthetic store failure');
          if (scenario === 'expiry') return grantFor({ expiresAt: '2026-12-16T05:00:00Z' });
          if (scenario === 'replacement') return grantFor({ grantId: 'new-grant' });
          return grantFor();
        },
      },
    });
    const outcome = await gate.execute(call());
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.reason, `result-${reason}`);
    assert.equal(outcome.receipt.resultWithheld, true);
    assert.equal(outcome.receipt.resultSha256, null);
    assert.equal(outcome.receipt.grantId, 'grant-1');
    assert.equal(Object.hasOwn(outcome, 'result'), false);
  }
});
