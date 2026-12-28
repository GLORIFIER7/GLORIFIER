import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { AutopilotMissionIdempotencyConflictError } from './autopilot-admission.ts';
import { registerAutopilotCloseoutRoutes } from './autopilot-closeout-route.ts';
import {
  backfillAutopilotMissionReceipts,
  cancelAutopilotMission,
  getAutopilotMissionReport,
  isReservedReceiptReference,
  reconcileAutopilotMission,
  recordAutopilotMissionReceipt,
  reviewAutopilotMission,
  type AutopilotReceiptLedger,
} from './autopilot-mission-closeout.ts';
import {
  admitAutopilotMission,
  claimAutopilotMissionStep,
  claimNextAutopilotMission,
  completeAutopilotMissionStep,
  createAutopilotMission,
  recordAutopilotMissionPlan,
  recoverAutopilotMissionsWithSafeRetry,
  renewAutopilotMissionLease,
  type AutopilotActionEffect,
  type AutopilotExecutionTrace,
  type AutopilotMission,
  type AutopilotMissionStore,
} from './autopilot-mission-control.ts';
import { createAutopilotObservationMission } from './autopilot-observation-intake.ts';
import { registerAgent } from './governance/agent-control-plane.ts';
import { canonicalize, type ProvenanceEvent } from './governance/provenance.ts';

const T0 = '2026-12-28T08:00:00.000Z';
const T1 = '2026-12-28T08:01:00.000Z';
const T2 = '2026-12-28T08:02:00.000Z';
const WORKER = 'autopilot-worker:test';
const OWNER = 'founder-uid';
const REVIEWER = 'second-admin-uid';

class MemoryStore implements AutopilotMissionStore {
  readonly records = new Map<string, AutopilotMission>();
  /** Runs once just before a save, to stand in for a competing writer. */
  beforeSave?: () => Promise<unknown> | unknown;
  async initialize() {}
  async create(mission: AutopilotMission) {
    const existing = await this.findByIdempotencyKey(mission.requester, mission.idempotencyKey);
    if (existing) return existing;
    this.records.set(mission.id, structuredClone(mission));
    return structuredClone(mission);
  }
  async get(id: string) { const item = this.records.get(id); return item ? structuredClone(item) : null; }
  async list(requester: string | undefined, limit: number, allowAll = false) {
    return [...this.records.values()].filter(item => allowAll || item.requester === requester).slice(0, limit).map(item => structuredClone(item));
  }
  async listReceiptPage(limit: number, afterId: string | null) {
    return [...this.records.keys()].sort((a, b) => a === b ? 0 : a < b ? -1 : 1)
      .filter(id => afterId === null || id > afterId).slice(0, limit).map(id => structuredClone(this.records.get(id)!));
  }
  async listReconciliationRequired(limit: number) {
    return [...this.records.values()].filter(item => item.status === 'reconciliation-required').slice(0, limit).map(item => structuredClone(item));
  }
  async findByIdempotencyKey(requester: string, key: string) {
    const item = [...this.records.values()].find(entry => entry.requester === requester && entry.idempotencyKey === key);
    return item ? structuredClone(item) : null;
  }
  async save(mission: AutopilotMission, expectedVersion: number) {
    const hook = this.beforeSave;
    this.beforeSave = undefined;
    await hook?.();
    const current = this.records.get(mission.id);
    if (!current || current.version !== expectedVersion) return null;
    // Postgres stores JSON, so undefined fields disappear there as well.
    const next = JSON.parse(JSON.stringify({ ...mission, version: expectedVersion + 1 })) as AutopilotMission;
    this.records.set(next.id, next);
    return structuredClone(next);
  }
  async claimNext(workerId: string, leaseMs: number, now: string) {
    const next = [...this.records.values()].find(item => item.status === 'queued');
    if (!next) return null;
    const claimed: AutopilotMission = {
      ...next,
      status: next.steps.length > 0 ? 'executing' : 'planning',
      leaseOwner: workerId,
      leaseExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(),
      version: next.version + 1,
      updatedAt: now,
    };
    this.records.set(claimed.id, claimed);
    return structuredClone(claimed);
  }
  async renewLease(id: string, workerId: string, leaseMs: number, now: string) {
    const current = this.records.get(id);
    if (!current || current.leaseOwner !== workerId) return null;
    const next = { ...current, leaseExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(), version: current.version + 1 };
    this.records.set(id, next);
    return structuredClone(next);
  }
  async recoverExpired(now: string) {
    let count = 0;
    for (const current of this.records.values()) {
      if (!['planning', 'executing'].includes(current.status) || !current.leaseExpiresAt || Date.parse(current.leaseExpiresAt) > Date.parse(now)) continue;
      this.records.set(current.id, {
        ...current, status: 'reconciliation-required', leaseOwner: undefined, leaseExpiresAt: undefined, version: current.version + 1,
        steps: current.steps.map(step => step.status === 'running' ? { ...step, status: 'reconciliation-required' as const } : step),
      });
      count += 1;
    }
    return count;
  }
}

class MemoryLedger implements AutopilotReceiptLedger {
  readonly events = new Map<string, ProvenanceEvent>();
  appends = 0;
  unavailable = false;
  async find(missionId: string) { return this.events.get(missionId) ?? null; }
  async append(missionId: string, actorId: string, payload: Record<string, unknown>) {
    if (this.unavailable) throw new Error('ledger unavailable');
    const existing = this.events.get(missionId);
    if (existing) return existing;
    this.appends += 1;
    const base = {
      id: `pev-${this.appends}`, sequence: this.appends, type: 'evidence' as const, actorId,
      payload: JSON.parse(JSON.stringify(payload)), sourceRef: undefined, externalRef: `autopilot-mission:${missionId}:receipt`,
      previousHash: null, createdAt: T2,
    };
    const event = { ...base, eventHash: createHash('sha256').update(canonicalize(base)).digest('hex') };
    this.events.set(missionId, event);
    return event;
  }
}

const trace = (steps: Array<{ id: string; capability: string }>): AutopilotExecutionTrace => ({
  schemaVersion: 1,
  plannedAt: T0,
  aiCeo: { provider: 'local', model: 'fixture' },
  specialists: [{ roleId: 'security', provider: 'local', model: 'fixture', findingSha256: 'a'.repeat(64) }],
  stepAuthorizations: steps.map(step => ({
    stepId: step.id, capability: step.capability, capabilityPolicyId: 'policy', risk: 'low', capabilityDecision: 'allow',
    geasPolicyVersion: 'GEAS-3.1', geasDecision: 'allow', geasReasons: ['policy requirements satisfied'], evaluatedAt: T0,
  })),
});

async function runningMission(store: MemoryStore, effect: AutopilotActionEffect, capability = 'github.get_repository') {
  const mission = await createAutopilotMission(store, {
    requester: OWNER, idempotencyKey: `key-${store.records.size}`, objective: 'Check the repository.', now: T0, actorType: 'human',
  });
  const claimed = await claimNextAutopilotMission(store, WORKER, 300_000, T0);
  const steps = [
    { id: 'one', capability, objective: 'First step.', effect, dependsOn: [] },
    { id: 'two', capability, objective: 'Second step.', effect, dependsOn: ['one'] },
  ];
  await recordAutopilotMissionPlan(store, mission.id, claimed!.version, WORKER, steps, T0, trace(steps));
  await claimAutopilotMissionStep(store, mission.id, 'one', WORKER, undefined, T0);
  return mission.id;
}

const verification = {
  status: 'verified' as const, verifierId: 'github-rest-source-readback-v1',
  sourceUrl: 'https://api.github.com/repos/GLORIFIER7/GLORIFIER', verifiedAt: T0,
  sourceSha256: 'b'.repeat(64), executionSha256: 'b'.repeat(64),
};

async function completedMission(store: MemoryStore) {
  const id = await runningMission(store, 'read-only');
  let current = await store.get(id);
  await completeAutopilotMissionStep(store, id, 'one', current!.version, WORKER, ['fixture://one'], T1, verification);
  await claimAutopilotMissionStep(store, id, 'two', WORKER, undefined, T1);
  current = await store.get(id);
  const done = await completeAutopilotMissionStep(store, id, 'two', current!.version, WORKER, ['fixture://two'], T1, verification);
  assert.equal(done.status, 'completed');
  return done;
}

const stageOf = (report: Awaited<ReturnType<typeof getAutopilotMissionReport>>, name: string) =>
  report.stages.find(entry => entry.stage === name)!.state;

test('a new mission records the policy decision that admitted it, and admission authorizes no execution', async () => {
  const store = new MemoryStore();
  const { mission, created } = await admitAutopilotMission(store, {
    requester: OWNER, idempotencyKey: 'admission', objective: 'Check the repository.', now: T0, actorType: 'human',
  });
  assert.equal(created, true);
  assert.equal(mission.admission?.decision, 'allow');
  assert.equal(mission.admission?.policyVersion, 'GEAS-3.1');
  assert.equal(mission.admission?.actorType, 'human');
  assert.equal(mission.admission?.executionAuthorized, false);
  // An unknown kind of requester is refused before anything is stored.
  await assert.rejects(admitAutopilotMission(store, {
    requester: OWNER, idempotencyKey: 'other', objective: 'Check.', now: T0, actorType: 'visitor' as never,
  }), /not allowed by policy/);
  assert.equal(store.records.size, 1);
});

test('a key reused for a different objective is refused instead of silently returning the old mission', async () => {
  const store = new MemoryStore();
  const input = { requester: OWNER, idempotencyKey: 'same-key', objective: 'Check the release.', now: T0 };
  const first = await admitAutopilotMission(store, input);
  const replay = await admitAutopilotMission(store, { ...input, now: T1 });
  assert.equal(replay.created, false);
  assert.equal(replay.mission.id, first.mission.id);
  await assert.rejects(admitAutopilotMission(store, { ...input, objective: 'Check the invoices.' }), (error: unknown) =>
    error instanceof AutopilotMissionIdempotencyConflictError && error.existing.id === first.mission.id);
});

test('the owner can cancel a queued mission, and cancelling twice changes nothing more', async () => {
  const store = new MemoryStore();
  const ledger = new MemoryLedger();
  const mission = await createAutopilotMission(store, { requester: OWNER, idempotencyKey: 'queued', objective: 'Check.', now: T0 });
  const first = await cancelAutopilotMission(store, { missionId: mission.id, actorId: OWNER, reason: 'No longer needed.', now: T1 });
  assert.equal(first.settled, true);
  assert.equal(first.mission.status, 'cancelled');
  assert.equal(first.mission.closeout?.closedAt, T1);
  const second = await cancelAutopilotMission(store, { missionId: mission.id, actorId: OWNER, reason: 'Again.', now: T2 });
  assert.equal(second.changed, false);
  assert.equal(second.mission.closeout?.cancellation?.reason, 'No longer needed.');
  assert.equal(await claimNextAutopilotMission(store, WORKER, 300_000, T2), null);

  await recordAutopilotMissionReceipt(second.mission, OWNER, ledger);
  const report = await getAutopilotMissionReport(store, mission.id, ledger);
  assert.equal(report.final, true);
  assert.equal(report.endToEndComplete, false);
  assert.equal(stageOf(report, 'durable-receipt'), 'complete');
  assert.equal(stageOf(report, 'tool-execution'), 'missing');
  assert.equal(stageOf(report, 'final-outcome'), 'failed');
});

test('a mission whose planning was interrupted can be cancelled; recovery alone leaves it stuck', async () => {
  const store = new MemoryStore();
  const mission = await createAutopilotMission(store, { requester: OWNER, idempotencyKey: 'planning', objective: 'Check.', now: T0 });
  await claimNextAutopilotMission(store, WORKER, 30_000, T0);
  const result = await recoverAutopilotMissionsWithSafeRetry(store, T1, async () => null, async () => null);
  assert.deepEqual(result, { quarantined: 1, requeued: 0 });
  assert.equal((await store.get(mission.id))?.status, 'reconciliation-required');
  const cancelled = await cancelAutopilotMission(store, { missionId: mission.id, actorId: OWNER, reason: 'Stuck.', now: T2 });
  assert.equal(cancelled.settled, true);
});

test('cancelling a running read-only step takes the lease from the worker, which can then record nothing', async () => {
  const store = new MemoryStore();
  const id = await runningMission(store, 'read-only');
  const before = await store.get(id);
  // A lease renewal wins the first version race; the cancellation is decided again on the new state.
  store.beforeSave = () => renewAutopilotMissionLease(store, id, WORKER, 300_000, T0);
  const { mission, settled } = await cancelAutopilotMission(store, { missionId: id, actorId: OWNER, reason: 'Stop.', now: T1 });
  assert.equal(settled, true);
  assert.equal(mission.leaseOwner, undefined);
  assert.equal(mission.steps[0].status, 'failed');
  assert.equal(mission.steps[1].status, 'pending');
  await assert.rejects(completeAutopilotMissionStep(store, id, 'one', before!.version, WORKER, ['late'], T1, verification), /changed concurrently/);
  await assert.rejects(completeAutopilotMissionStep(store, id, 'one', mission.version, WORKER, ['late'], T1, verification), /active mission lease/);
  await assert.rejects(claimAutopilotMissionStep(store, id, 'two', WORKER, undefined, T1), /not in an executable state/);
});

test('cancelling while a write runs never claims that nothing happened', async () => {
  const store = new MemoryStore();
  const ledger = new MemoryLedger();
  const id = await runningMission(store, 'reversible', 'github.create_branch');
  const cancelled = await cancelAutopilotMission(store, { missionId: id, actorId: OWNER, reason: 'Stop.', now: T1 });
  assert.equal(cancelled.settled, false);
  assert.equal(cancelled.mission.status, 'reconciliation-required');
  await assert.rejects(recordAutopilotMissionReceipt(cancelled.mission, OWNER, ledger), /Only a closed mission/);
  const open = await getAutopilotMissionReport(store, id, ledger);
  assert.equal(open.final, false);
  assert.equal(stageOf(open, 'reconciliation'), 'missing');
  // Asking again does not overwrite the first request, and recovery never replays a write.
  assert.equal((await cancelAutopilotMission(store, { missionId: id, actorId: OWNER, reason: 'Again.', now: T1 })).changed, false);
  assert.equal((await recoverAutopilotMissionsWithSafeRetry(store, T2, async () => null, async () => null)).requeued, 0);

  const decision = { stepId: 'one', outcome: 'effect-absent' as const, evidenceRef: 'github: branch list read at 08:02' };
  await assert.rejects(reconcileAutopilotMission(store, { missionId: id, actorId: OWNER, decisions: [], now: T2 }), /every step/);
  await assert.rejects(reconcileAutopilotMission(store, { missionId: id, actorId: OWNER, decisions: [{ ...decision, stepId: 'two' }], now: T2 }), /exactly these steps: one/);
  await assert.rejects(reconcileAutopilotMission(store, { missionId: id, actorId: OWNER, decisions: [{ ...decision, evidenceRef: ' ' }], now: T2 }), /evidenceRef/);
  await assert.rejects(reconcileAutopilotMission(store, { missionId: id, actorId: OWNER, decisions: [{ ...decision, outcome: 'fine' as never }], now: T2 }), /outcome/);
  const { mission } = await reconcileAutopilotMission(store, { missionId: id, actorId: OWNER, decisions: [decision], now: T2 });
  assert.equal(mission.status, 'cancelled');
  assert.equal(mission.closeout?.reconciliation?.[0].decidedBy, OWNER);
  assert.notEqual(mission.verificationState, 'verified');
});

test('a confirmed write completes the mission on the owner\'s word but never counts as verified', async () => {
  const store = new MemoryStore();
  const ledger = new MemoryLedger();
  const id = await runningMission(store, 'reversible', 'github.create_branch');
  const record = store.records.get(id)!;
  store.records.set(id, { ...record, steps: [record.steps[0]] });
  await store.recoverExpired('2026-12-28T09:00:00.000Z');
  const { mission } = await reconcileAutopilotMission(store, {
    missionId: id, actorId: OWNER, now: T2,
    decisions: [{ stepId: 'one', outcome: 'effect-confirmed', evidenceRef: 'github: branch exists', note: 'Seen on GitHub.' }],
  });
  assert.equal(mission.status, 'completed');
  assert.equal(mission.verificationState, 'pending-external-evidence');
  assert.equal(mission.steps[0].verification, undefined);
  const report = await getAutopilotMissionReport(store, id, ledger);
  assert.equal(stageOf(report, 'reconciliation'), 'complete');
  assert.equal(stageOf(report, 'result-verification'), 'missing');
  assert.equal(report.endToEndComplete, false);
});

test('closed missions and Digital Me missions are out of reach of cancellation', async () => {
  const store = new MemoryStore();
  const done = await completedMission(store);
  await assert.rejects(cancelAutopilotMission(store, { missionId: done.id, actorId: OWNER, reason: 'Late.' }), /completed mission cannot be cancelled/);
  const own = await createAutopilotMission(store, { requester: 'github:32674233', idempotencyKey: 'dm', objective: 'Coding.', now: T0 });
  await assert.rejects(cancelAutopilotMission(store, { missionId: own.id, actorId: OWNER, reason: 'Stop.' }), /belongs to Digital Me/);
  assert.equal((await store.get(own.id))?.status, 'queued');
  await assert.rejects(cancelAutopilotMission(store, { missionId: 'mission-none', actorId: OWNER, reason: 'Stop.' }), /not found/);
});

test('a verified mission is complete end to end only with its receipt and a review from outside the mission', async () => {
  const store = new MemoryStore();
  const ledger = new MemoryLedger();
  const done = await completedMission(store);
  const before = await getAutopilotMissionReport(store, done.id, ledger);
  assert.deepEqual(before.outstanding, ['durable-receipt', 'independent-review']);

  await recordAutopilotMissionReceipt(done, WORKER, ledger);
  await recordAutopilotMissionReceipt(done, WORKER, ledger);
  assert.equal(ledger.appends, 1);

  registerAgent({
    agentId: 'review-bot', role: 'specialist', capabilities: [], allowedTools: [], allowedDataScopes: [],
    riskLevel: 'low', lifecycle: 'active', humanApprovalRequired: true,
  });
  const review = { missionId: done.id, decision: 'accepted' as const, reportSha256: before.reportSha256, now: T2 };
  for (const reviewer of [OWNER, OWNER.toUpperCase(), 'ai-ceo', 'review-bot']) {
    await assert.rejects(reviewAutopilotMission(store, { ...review, reviewer }), /did not ask for, run, approve or close/, reviewer);
  }
  await assert.rejects(reviewAutopilotMission(store, { ...review, reviewer: REVIEWER, reportSha256: 'c'.repeat(64) }), /different report/);
  assert.equal((await reviewAutopilotMission(store, { ...review, reviewer: REVIEWER })).changed, true);
  assert.equal((await reviewAutopilotMission(store, { ...review, reviewer: REVIEWER })).changed, false);
  const replay = await reviewAutopilotMission(store, { ...review, reviewer: REVIEWER.toUpperCase() });
  assert.equal(replay.changed, false);
  assert.equal(replay.review.reviewer, REVIEWER);
  await assert.rejects(reviewAutopilotMission(store, { ...review, reviewer: REVIEWER.toUpperCase(), decision: 'rejected' }), /already decided/);
  assert.equal((await store.get(done.id))?.reviews?.length, 1);
  await assert.rejects(reviewAutopilotMission(store, { ...review, reviewer: REVIEWER, decision: 'rejected' }), /already decided/);

  const after = await getAutopilotMissionReport(store, done.id, ledger);
  assert.equal(after.reportSha256, before.reportSha256, 'a review does not change the record it reviewed');
  assert.deepEqual(after.outstanding, []);
  assert.equal(after.endToEndComplete, true);

  // A record edited after its receipt is shown as such, and the old review no longer counts.
  const stored = store.records.get(done.id)!;
  store.records.set(done.id, { ...stored, objective: 'Something else.' });
  const edited = await getAutopilotMissionReport(store, done.id, ledger);
  assert.equal(stageOf(edited, 'durable-receipt'), 'failed');
  assert.equal(stageOf(edited, 'independent-review'), 'missing');
  assert.equal(edited.endToEndComplete, false);
});

test('a hand-written event cannot take the place of a receipt', () => {
  assert.equal(isReservedReceiptReference('autopilot-mission:mission-1:receipt'), true);
  assert.equal(isReservedReceiptReference(' Autopilot-Mission:mission-1:receipt'), true);
  assert.equal(isReservedReceiptReference('order:1'), false);
});

test('an identity that looks like a credential is still recognized as the requester', async () => {
  const store = new MemoryStore();
  const requester = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_');
  const mission = await createAutopilotMission(store, { requester, idempotencyKey: 'odd-uid', objective: 'Check.', now: T0 });
  const { mission: closed } = await cancelAutopilotMission(store, {
    missionId: mission.id, actorId: requester, reason: `Pasted ${requester} by mistake.`, now: T1,
  });
  assert.equal(closed.closeout?.closedBy, requester);
  assert.doesNotMatch(closed.closeout?.cancellation?.reason ?? '', /ghp_/, 'free text is still redacted');
  const { reportSha256 } = await getAutopilotMissionReport(store, mission.id, new MemoryLedger());
  await assert.rejects(reviewAutopilotMission(store, { missionId: mission.id, reviewer: requester, decision: 'accepted', reportSha256 }), /did not ask for/);
});

test('start-up writes the receipts that a crash left out, once, and leaves older history alone', async () => {
  const store = new MemoryStore();
  const ledger = new MemoryLedger();
  await completedMission(store);
  const open = await createAutopilotMission(store, { requester: OWNER, idempotencyKey: 'open', objective: 'Check.', now: T0 });
  store.records.set('old', { ...structuredClone(open), id: 'old', idempotencyKey: 'old', status: 'completed', admission: undefined });
  assert.equal(await backfillAutopilotMissionReceipts(store, ledger), 1);
  assert.equal(await backfillAutopilotMissionReceipts(store, ledger), 0);
  assert.equal(ledger.appends, 1);
});

test('start-up reaches old receipt gaps past two full pages without replaying closed missions', async () => {
  const store = new MemoryStore();
  const ledger = new MemoryLedger();
  const template = await completedMission(store);
  store.records.clear();
  for (let i = 0; i < 208; i++) {
    const id = 'mission-' + String(i).padStart(3, '0');
    const mission = { ...template, id, updatedAt: i >= 200 ? T0 : T2 };
    store.records.set(id, mission);
    if (i < 200) await recordAutopilotMissionReceipt(mission, OWNER, ledger);
  }
  store.records.get('mission-201')!.status = 'queued';
  store.records.get('mission-202')!.requester = 'github:123';
  store.records.get('mission-203')!.admission = undefined;
  store.records.get('mission-204')!.status = 'failed';
  store.records.get('mission-205')!.status = 'cancelled';
  const before = structuredClone(store.records);
  assert.equal(await backfillAutopilotMissionReceipts(store, ledger), 5);
  assert.equal(await backfillAutopilotMissionReceipts(store, ledger, 13), 0);
  assert.equal(ledger.appends, 205);
  assert.deepEqual([...ledger.events.keys()].slice(200), ['mission-200', 'mission-204', 'mission-205', 'mission-206', 'mission-207']);
  assert.deepEqual(store.records, before);
});

test('a failure that repeats joins its open mission, and opens a new one only after that is closed', async () => {
  const store = new MemoryStore();
  const report = (observedAt: string) => createAutopilotObservationMission(store, {
    source: 'daemon-component', sourceEventId: 'model-network:digest', severity: 'medium',
    summary: `failed at ${observedAt}`, observedAt, recurring: true,
  });
  const first = await report(T0);
  const second = await report(T1);
  assert.equal(second.duplicate, true);
  assert.equal(second.mission.id, first.mission.id);
  await cancelAutopilotMission(store, { missionId: first.mission.id, actorId: OWNER, reason: 'Fixed.', now: T1 });
  const third = await report(T2);
  assert.equal(third.duplicate, false);
  assert.notEqual(third.mission.id, first.mission.id);
  assert.equal((await report(T2)).mission.id, third.mission.id);
  assert.equal(store.records.size, 2);
});

test('recurring daemon observations advance past 100 closed missions and reuse the open one', async () => {
  const store = new MemoryStore();
  const report = (observedAt: string) => createAutopilotObservationMission(store, {
    source: 'daemon-component', sourceEventId: 'model-network:digest', severity: 'medium',
    summary: 'Repeated failure', observedAt, recurring: true,
  });
  const { mission } = await report(T0);
  for (let round = 1; round <= 100; ++round) {
    const id = round === 1 ? mission.id : 'closed-' + round;
    const idempotencyKey = round === 1 ? mission.idempotencyKey : mission.idempotencyKey + ':' + round;
    store.records.set(id, { ...mission, id, idempotencyKey, status: 'completed' });
  }
  const next = await report(T1);
  assert.equal(next.duplicate, false);
  assert.equal(next.mission.status, 'queued');
  assert.equal(next.mission.idempotencyKey, mission.idempotencyKey + ':101');
  const repeat = await report(T2);
  assert.equal(repeat.duplicate, true);
  assert.equal(repeat.mission.id, next.mission.id);
  assert.equal(store.records.size, 101);
});

test('the routes keep reads and decisions apart and answer with the report', async t => {
  const store = new MemoryStore();
  const ledger = new MemoryLedger();
  const app = express();
  app.use(express.json());
  const allow = (role: 'owner' | 'any'): express.RequestHandler => (req, res, next) => {
    const uid = String(req.get('x-test-uid') || '');
    if (!uid || (role === 'owner' && uid === 'service')) return res.status(403).json({ ok: false });
    (req as unknown as { auth: unknown }).auth = { uid };
    return next();
  };
  registerAutopilotCloseoutRoutes(app, {
    requireOwner: allow('owner'), requireOwnerOrInternalService: allow('any'), getStore: () => store, receipts: ledger,
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const call = async (method: string, path: string, uid: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/autopilot/missions/${path}`, {
      method, headers: { 'x-test-uid': uid, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const mission = await createAutopilotMission(store, { requester: OWNER, idempotencyKey: 'http', objective: 'Check.', now: T0 });

  assert.equal((await call('GET', `${mission.id}/report`, 'service')).status, 200);
  assert.equal((await call('POST', `${mission.id}/cancel`, 'service', { reason: 'x' })).status, 403);
  assert.equal((await call('POST', `${mission.id}/cancel`, OWNER, {})).status, 400);
  assert.equal((await call('GET', 'mission-none/report', OWNER)).status, 404);
  assert.equal((await call('POST', `${mission.id}/reconcile`, OWNER, { decisions: [{ stepId: 'a', outcome: 'effect-absent', evidenceRef: 'b' }] })).status, 409);

  // The ledger is down: the mission is still closed, and the report says that its receipt is missing.
  ledger.unavailable = true;
  const cancelled = await call('POST', `${mission.id}/cancel`, OWNER, { reason: 'Not needed.' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.report.status, 'cancelled');
  assert.ok(cancelled.body.report.outstanding.includes('durable-receipt'));
  ledger.unavailable = false;
  const reviewed = await call('POST', `${mission.id}/review`, REVIEWER, { decision: 'accepted', reportSha256: cancelled.body.report.reportSha256 });
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.body.report.receipt.matchesRecord, true);
  assert.equal((await call('POST', `${mission.id}/review`, OWNER, { decision: 'accepted', reportSha256: cancelled.body.report.reportSha256 })).status, 409);
});
