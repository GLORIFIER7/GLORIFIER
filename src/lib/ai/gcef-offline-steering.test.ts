import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createOfflineSteering, offlineSteeringGrantTarget, type OfflineEvidenceView } from './gcef-offline-steering.ts';
import type { GovernedToolGateDependencies, GovernedToolGrant } from './agent-harness-tool-gate.ts';

const binding = { principal: 'owner', sessionId: 'session1', missionId: 'mission1', viewId: 'v1' };
const top = 'scroll to top';
const bottom = 'scroll to bottom';
const mark = 'mark for review';

function fixture(overrides: Partial<GovernedToolGateDependencies> = {}) {
  const claims = new Set<string>();
  const steps: unknown[] = [];
  const state = { revision: 0, approved: false, revoked: false };
  const view: OfflineEvidenceView = {
    revision: () => state.revision,
    async apply(revision, step, signal) {
      assert.equal(signal.aborted, false);
      assert.equal(revision, state.revision);
      steps.push(step);
      return { revision: ++state.revision, observed: step.action === 'fill' ? 'marked' : step.direction };
    },
  };
  const stores: Omit<GovernedToolGateDependencies, 'catalog'> = {
    now: () => 1_000,
    async resolveSessionPrincipal() { return 'owner'; },
    async resolveGrant(call): Promise<GovernedToolGrant> {
      return { principal: 'owner', missionId: 'mission1', target: call.target, tool: call.tool,
        grantId: 'fixture-grant', expiresAt: '1970-01-01T00:00:10.000Z', evidence: 'VERIFIED',
        revoked: state.revoked, zeroCost: true, humanApproved: state.approved };
    },
    async claimCall(id) {
      if (claims.has(id)) return false;
      claims.add(id);
      return true;
    },
    async consumeQuota() { return true; },
    ...overrides,
  };
  return { steps, state, view, claims, stores, open: () => createOfflineSteering(binding, stores, view) };
}

test('offline steering binds each fixed action to an observed view and emits private receipts', async () => {
  const f = fixture();
  const session = f.open();
  const first = await session.propose('c1', bottom, 0);
  assert.ok(typeof first === 'object' && first.status === 'completed');
  assert.equal(await session.propose('c2', top, 0), 'stale-view');
  assert.deepEqual(f.steps, [{ action: 'scroll', direction: 'bottom' }]);
  const second = await session.propose('c3', top, 1);
  assert.ok(typeof second === 'object' && second.status === 'completed');
  assert.equal(second.target, offlineSteeringGrantTarget('v1', 1, 'c3'));
  assert.equal(second.costMicrousd, 0);
  assert.match(second.receiptSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(f.steps[1], { action: 'scroll', direction: 'top' });
  const denied = await session.propose('c4', mark, 2);
  assert.ok(typeof denied === 'object' && denied.reason === 'human-approval-required');
  f.state.approved = true;
  const marked = await session.propose('c5', mark, 2);
  assert.ok(typeof marked === 'object' && marked.status === 'completed');
  assert.deepEqual(f.steps[2], { action: 'fill', value: 'Needs review' });
  assert.doesNotMatch(JSON.stringify(marked), /Needs review/);
});

test('unsupported text, invalid revisions and invalid view identifiers never reach dispatch', async () => {
  const f = fixture();
  const session = f.open();
  for (const input of ['click', 'scroll to top\nsubmit', 'send', 'read-note', 'screenshot', '__proto__']) {
    assert.equal(await session.propose('bad', input, 0), 'unsupported');
  }
  for (const stale of [-1, Number.NaN, 0.25, 1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(await session.propose('bad', top, stale), 'stale-view');
  }
  assert.throws(() => createOfflineSteering({ ...binding, viewId: '../other' }, f.stores, f.view));
  assert.equal(f.claims.size, 0);
  assert.equal(f.steps.length, 0);
});

test('no grant, wrong owner, or exhausted quota prevents an action', async () => {
  for (const stores of [{ resolveGrant: async () => null }, { resolveSessionPrincipal: async () => 'other' },
    { consumeQuota: async () => false }]) {
    const f = fixture(stores);
    const result = await f.open().propose('denied', top, 0);
    assert.ok(typeof result === 'object' && result.status === 'denied');
    assert.equal(f.steps.length, 0);
  }
});

test('grant revoked while quota is reserved cannot reach the view', async () => {
  const f = fixture({ consumeQuota: async () => { f.state.revoked = true; return true; } });
  const result = await f.open().propose('revoked', top, 0);
  assert.ok(typeof result === 'object' && result.reason === 'grant-revoked');
  assert.equal(f.steps.length, 0);
});

test('focus changed during authorization invalidates a previously fresh observation', async () => {
  const f = fixture({ consumeQuota: async () => { f.state.revision++; return true; } });
  const session = f.open();
  const result = await session.propose('old', top, 0);
  assert.ok(typeof result === 'object' && result.status === 'failed' && result.reconciliationRequired);
  assert.equal(await session.propose('later', top, 1), 'stopped');
  assert.equal(f.steps.length, 0);
});

test('one owner stop preempts a pending authorization and prevents queued work', async () => {
  const f = fixture();
  const session = f.open();
  const pending = session.propose('first', top, 0);
  const competing = session.propose('queued', bottom, 0);
  session.stop();
  session.stop();
  assert.equal(await competing, 'busy');
  const result = await pending;
  assert.ok(typeof result === 'object' && result.status === 'cancelled');
  assert.equal(await session.propose('again', top, 0), 'stopped');
  assert.equal(f.steps.length, 0);
});

test('mid-action stop suppresses late success, flags reconciliation and forbids retries', async () => {
  const f = fixture();
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  let aborted = false;
  f.view.apply = async (_, step, signal) => {
    f.steps.push(step);
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
      started();
    });
    return { revision: ++f.state.revision, observed: 'top' };
  };
  const session = f.open();
  const pending = session.propose('first', top, 0);
  await entered;
  session.stop();
  const result = await pending;
  assert.ok(typeof result === 'object' && result.status === 'cancelled' && result.reconciliationRequired);
  assert.equal(result.resultSha256, null);
  assert.ok(aborted);
  assert.equal(await session.propose('later', bottom, 1), 'stopped');
  assert.equal(f.steps.length, 1);
});

test('wrong or missing postconditions close the session without replay', async () => {
  for (const mode of ['wrong-position', 'stale-frame', 'lost-ack']) {
    const f = fixture();
    f.view.apply = async () => {
      if (mode === 'lost-ack') throw new Error('private diagnostics');
      if (mode === 'wrong-position') return { revision: ++f.state.revision, observed: 'bottom' };
      return { revision: f.state.revision, observed: 'top' };
    };
    const session = f.open();
    const result = await session.propose('first', top, 0);
    assert.ok(typeof result === 'object' && result.status === 'failed' && result.reconciliationRequired);
    assert.doesNotMatch(JSON.stringify(result), /private diagnostics/);
    assert.equal(await session.propose('retry', top, f.state.revision), 'stopped');
  }
});

test('gate blocks duplicate calls even with a new frame and steering preserves the eight-action ceiling', async () => {
  const f = fixture();
  const session = f.open();
  await session.propose('unique', top, 0);
  const replay = await session.propose('unique', bottom, 1);
  assert.ok(typeof replay === 'object' && replay.reason === 'duplicate-call');
  for (let i = 1; i < 8; i++) await session.propose('c' + i, top, i);
  assert.equal(await session.propose('ninth', top, 8), 'action-limit');
  assert.equal(f.steps.length, 8);
});

test('a grant resolver cannot retarget a hashed proposal to a newer frame', async () => {
  const f = fixture({
    async consumeQuota() { f.state.revision = 1; return true; },
    async resolveGrant(call) {
      (call.args as { revision: number }).revision = f.state.revision;
      return { principal: 'owner', missionId: 'mission1', target: call.target, tool: call.tool,
        grantId: 'fixture-grant', expiresAt: '1970-01-01T00:00:10.000Z', evidence: 'VERIFIED',
        revoked: false, zeroCost: true, humanApproved: false };
    },
  });
  const result = await f.open().propose('retarget', top, 0);
  assert.equal(f.steps.length, 0);
  assert.ok(typeof result === 'object' && result.status !== 'completed');
});

test('inherited policy hooks remain mandatory for class-based stores', async () => {
  const f = fixture();
  let visits = 0;
  class Policy {
    get preToolUse() {
      return [() => {
        visits += 1;
        return { decision: 'deny' as const, reason: 'fixture denial' };
      }];
    }
  }
  const stores = Object.assign(new Policy(), f.stores);
  const session = createOfflineSteering(binding, stores, f.view);
  const result = await session.propose('blocked', top, 0);
  assert.equal(visits, 1);
  assert.equal(f.steps.length, 0);
  assert.ok(typeof result === 'object' && result.reason === 'hook-denied');
});

test('a view cannot be opened twice or reopened after human takeover', async () => {
  const f = fixture();
  const first = f.open();
  assert.throws(() => f.open(), /already bound/);
  first.stop();
  assert.throws(() => f.open(), /already bound/);
  assert.equal(f.steps.length, 0);
});

test('a rejected configuration leaves the view free for a corrected one', async () => {
  const f = fixture();
  assert.throws(() => createOfflineSteering(binding, { ...f.stores, storeTimeoutMs: 0 }, f.view), /storeTimeoutMs/);
  const incomplete = { ...f.stores, claimCall: undefined } as unknown as typeof f.stores;
  assert.throws(() => createOfflineSteering(binding, incomplete, f.view), TypeError);
  const session = f.open();
  assert.throws(() => f.open(), /already bound/);
  const result = await session.propose('first', top, 0);
  assert.ok(typeof result === 'object' && result.status === 'completed');
});

test('opening the same view while its stores are being read still yields one session', () => {
  const f = fixture();
  let sessions = 0;
  const reentrant = Object.defineProperty({ ...f.stores }, 'preToolUse', {
    get() {
      f.open();
      sessions += 1;
      return undefined;
    },
  });
  assert.throws(() => {
    createOfflineSteering(binding, reentrant, f.view);
    sessions += 1;
  }, /already bound/);
  assert.equal(sessions, 1);
});

test('a successful worker response must be the exact next revision', async () => {
  const f = fixture();
  f.view.apply = async () => ({ revision: f.state.revision += 2, observed: 'top' });
  const session = f.open();
  const result = await session.propose('jump', top, 0);
  assert.ok(typeof result === 'object' && result.status === 'failed' && result.reconciliationRequired);
  assert.equal(await session.propose('later', top, 2), 'stopped');
});

test('an old view-only grant cannot authorize even the first observation', async () => {
  const f = fixture({ resolveGrant: async (call) => ({
    principal: 'owner', missionId: 'mission1', target: 'gcef:offline:v1', tool: call.tool,
    grantId: 'fixture-grant', expiresAt: '1970-01-01T00:00:10.000Z', evidence: 'VERIFIED',
    revoked: false, zeroCost: true, humanApproved: false,
  }) });
  const result = await f.open().propose('narrow', top, 0);
  assert.ok(typeof result === 'object' && result.reason === 'grant-scope-mismatch');
  assert.equal(f.steps.length, 0);
});

test('a scoped grant for one call and observation cannot be reused for another', async () => {
  const exactTarget = offlineSteeringGrantTarget('v1', 0, 'allowed');
  const f = fixture({ resolveGrant: async (call) => ({
    principal: 'owner', missionId: 'mission1', target: exactTarget, tool: call.tool,
    grantId: 'fixture-grant', expiresAt: '1970-01-01T00:00:10.000Z', evidence: 'VERIFIED',
    revoked: false, zeroCost: true, humanApproved: false,
  }) });
  const session = f.open();
  const other = await session.propose('other', top, 0);
  assert.ok(typeof other === 'object' && other.reason === 'grant-scope-mismatch');
  const valid = await session.propose('allowed', top, 0);
  assert.ok(typeof valid === 'object' && valid.status === 'completed');
  const next = await session.propose('next', top, 1);
  assert.ok(typeof next === 'object' && next.reason === 'grant-scope-mismatch');
  assert.equal(f.steps.length, 1);
});
