import { strict as assert } from 'node:assert';
import { IncompleteProviderResponseError, ProviderCompletionRejectedError } from './ai/completion.ts';
import { test } from 'node:test';
import {
  AutopilotMissionValidationError,
  createAutopilotMission,
  claimNextAutopilotMission,
  recordAutopilotMissionPlan,
  claimAutopilotMissionStep,
  completeAutopilotMissionStep,
  recoverAutopilotMissions,
  recoverAutopilotMissionsWithSafeRetry,
  AUTOPILOT_ANALYSIS_REQUESTER,
  autopilotAnalysisIdempotencyKey,
  renewAutopilotMissionLease,
  recordAutopilotMissionFailure,
  getAutopilotMission,
  listAutopilotMissions,
  getAutopilotMissionControlStatus,
  getAutopilotMissionStore,
  initializeAutopilotMissionControl,
  type AutopilotMission,
  type AutopilotMissionStore,
} from './autopilot-mission-control.ts';
import { getPostgresPool } from './db/postgres.ts';
import { registerAgent } from './governance/agent-control-plane.ts';
// Registers the close-out tests with this file's existing CI script.
import './autopilot-mission-closeout.test.ts';

class MemoryMissionStore implements AutopilotMissionStore {
  readonly records = new Map<string, AutopilotMission>();

  async initialize() {}
  async create(mission: AutopilotMission) {
    const existing = [...this.records.values()].find(
      (item) => item.requester === mission.requester && item.idempotencyKey === mission.idempotencyKey,
    );
    if (existing) return structuredClone(existing);
    this.records.set(mission.id, structuredClone(mission));
    return structuredClone(mission);
  }
  async get(id: string) {
    const value = this.records.get(id);
    return value ? structuredClone(value) : null;
  }
  async list(requester: string | undefined, limit: number, allowAll = false) {
    return [...this.records.values()]
      .filter((item) => allowAll || item.requester === requester)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((item) => structuredClone(item));
  }
  async listReconciliationRequired(limit: number) {
    return [...this.records.values()]
      .filter(item => item.status === 'reconciliation-required')
      .slice(0, limit).map(item => structuredClone(item));
  }
  async save(mission: AutopilotMission, expectedVersion: number) {
    const current = this.records.get(mission.id);
    if (!current || current.version !== expectedVersion) return null;
    const next = { ...structuredClone(mission), version: expectedVersion + 1 };
    this.records.set(next.id, next);
    return structuredClone(next);
  }
  async claimNext(workerId: string, leaseMs: number, now: string, missionIds?: readonly string[]) {
    const next = [...this.records.values()]
      .filter((item) => item.status === 'queued' && (!item.nextRunAt || Date.parse(item.nextRunAt) <= Date.parse(now)))
      .filter((item) => !missionIds || missionIds.includes(item.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (!next) return null;
    const claimed = {
      ...next,
      status: next.steps.length > 0 ? 'executing' as const : 'planning' as const,
      leaseOwner: workerId,
      leaseExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(),
      updatedAt: now,
      version: next.version + 1,
    };
    this.records.set(claimed.id, claimed);
    return structuredClone(claimed);
  }
  async renewLease(id: string, workerId: string, leaseMs: number, now: string) {
    const current = this.records.get(id);
    if (!current || current.leaseOwner !== workerId || !current.leaseExpiresAt || Date.parse(current.leaseExpiresAt) <= Date.parse(now) || !['planning', 'executing'].includes(current.status)) return null;
    const next = { ...current, leaseExpiresAt: new Date(Date.parse(now) + leaseMs).toISOString(), updatedAt: now, version: current.version + 1 };
    this.records.set(id, next);
    return structuredClone(next);
  }
  async recoverExpired(now: string) {
    let recovered = 0;
    for (const current of this.records.values()) {
      if (!['planning', 'executing'].includes(current.status)) continue;
      if (!current.leaseExpiresAt || Date.parse(current.leaseExpiresAt) > Date.parse(now)) continue;
      const next = {
        ...current,
        status: 'reconciliation-required' as const,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: now,
        version: current.version + 1,
        steps: current.steps.map((step) => step.status === 'running'
          ? { ...step, status: 'reconciliation-required' as const }
          : step),
        lastError: 'Expired execution lease; external side effects must be reconciled before any retry.',
      };
      this.records.set(next.id, next);
      recovered += 1;
    }
    return recovered;
  }
}

test('Autopilot mission creation is idempotent and requester-scoped', async () => {
  const store = new MemoryMissionStore();
  const first = await createAutopilotMission(store, {
    requester: 'owner-1',
    idempotencyKey: 'request-001',
    objective: 'Continuously maintain the approved engineering backlog.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const duplicate = await createAutopilotMission(store, {
    requester: 'owner-1',
    idempotencyKey: 'request-001',
    objective: 'Continuously maintain the approved engineering backlog.',
    now: '2026-11-13T08:01:00.000Z',
  });
  const otherRequester = await createAutopilotMission(store, {
    requester: 'owner-2',
    idempotencyKey: 'request-001',
    objective: 'A different principal has an independent idempotency scope.',
    now: '2026-11-13T08:02:00.000Z',
  });

  assert.equal(first.id, duplicate.id);
  assert.notEqual(first.id, otherRequester.id);
  assert.equal((await listAutopilotMissions(store, 'owner-1')).length, 1);
  assert.equal((await listAutopilotMissions(store, 'owner-2')).length, 1);
  assert.deepEqual(await listAutopilotMissions(store, undefined), []);
});

test('Autopilot mission creation rejects invalid identity, idempotency and objective input', async () => {
  const store = new MemoryMissionStore();
  await assert.rejects(() => createAutopilotMission(store, {
    requester: ' ',
    idempotencyKey: 'request-002',
    objective: 'Valid objective',
  }), /requester must be a non-empty string/);
  await assert.rejects(() => createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: ' ',
    objective: 'Valid objective',
  }), /idempotencyKey must be a non-empty string/);
  await assert.rejects(() => createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'request-003',
    objective: '   ',
  }), /objective must be a non-empty string/);
});

test('Autopilot mission claims use bounded leases and a durable planning transition', async () => {
  const store = new MemoryMissionStore();
  const created = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'claim-001',
    objective: 'Audit the engineering fleet.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 120_000, '2026-11-13T08:05:00.000Z');
  assert.equal(claimed?.id, created.id);
  assert.equal(claimed?.status, 'planning');
  assert.equal(claimed?.leaseOwner, 'worker-1');
  assert.equal(claimed?.leaseExpiresAt, '2026-11-13T08:07:00.000Z');
  assert.equal(await claimNextAutopilotMission(store, 'worker-2', 120_000, '2026-11-13T08:05:01.000Z'), null);
  await assert.rejects(
    () => claimNextAutopilotMission(store, 'worker-1', 1, '2026-11-13T08:05:00.000Z'),
    /leaseMs must be between/,
  );
});

test('a claim limited to specific missions leaves every other mission queued and unchanged', async () => {
  const store = new MemoryMissionStore();
  const [older, newer] = await Promise.all(['older', 'newer'].map((name, minute) => createAutopilotMission(store, {
    requester: 'owner', idempotencyKey: `limited-${name}`, objective: `Audit the ${name} backlog.`,
    now: `2026-11-13T08:0${minute}:00.000Z`,
  })));
  const claim = (missionIds: string[], minute = '05') =>
    claimNextAutopilotMission(store, 'worker-1', 120_000, `2026-11-13T08:${minute}:00.000Z`, missionIds);

  assert.equal(await claim([]), null, 'an empty list claims nothing, not everything');
  assert.equal(await claim(['mission-unknown']), null);
  assert.equal((await claim([newer.id]))?.id, newer.id, 'an older mission outside the list does not block it');
  assert.equal(await claim([newer.id]), null);
  assert.deepEqual(await getAutopilotMission(store, older.id, 'owner'), older);
  for (const id of ['', ' ', 'x'.repeat(257)]) assert.equal(await getAutopilotMission(store, id, 'owner'), null, 'no mission has such an id');
  assert.equal((await claim([newer.id, older.id], '06'))?.id, older.id);
});

test('the Postgres store applies the claim limit inside the locked selection', async (t) => {
  const previous = process.env.DATABASE_URL;
  // The pool is stubbed before any query; no network or real credentials.
  process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
  const claims: Array<{ sql: string; values: unknown[] }> = [];
  t.mock.method(getPostgresPool(), 'query', async (sql: string, values: unknown[] = []) => {
    if (sql.includes('WITH candidate AS')) claims.push({ sql, values });
    return { rows: [], rowCount: 0 };
  });
  try {
    assert.equal(await initializeAutopilotMissionControl(), true);
    const store = getAutopilotMissionStore()!;
    const now = '2026-11-13T08:05:00.000Z';
    assert.equal(await claimNextAutopilotMission(store, 'worker-1', 120_000, now, ['mission-1', 'mission-2']), null);
    assert.equal(await claimNextAutopilotMission(store, 'worker-1', 120_000, now), null);
    assert.equal(await claimNextAutopilotMission(store, 'worker-1', 120_000, now, []), null);
    assert.deepEqual(claims.map(({ values }) => values), [
      ['worker-1', 120_000, now, ['mission-1', 'mission-2']],
      ['worker-1', 120_000, now, null],
    ], 'an empty list never reaches the database');
    assert.match(claims[0].sql,
      /WHERE status = 'queued'[\s\S]*AND \(\$4::text\[\] IS NULL OR id = ANY\(\$4::text\[\]\)\)\s+ORDER BY [^\n]+\s+FOR UPDATE SKIP LOCKED\s+LIMIT 1/);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    await initializeAutopilotMissionControl(new MemoryMissionStore());
  }
});

test('Autopilot planning requires unique, bounded steps and enters execution only after persistence', async () => {
  const store = new MemoryMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'plan-001',
    objective: 'Repair a failing CI workflow safely.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'planner-1', 300_000, '2026-11-13T08:01:00.000Z');
  assert.ok(claimed);
  const plan = [
    { id: 'inspect', capability: 'engineering', objective: 'Inspect the failed workflow.', effect: 'read-only' as const },
    { id: 'repair', capability: 'engineering', objective: 'Prepare a branch-based repair.', effect: 'reversible' as const },
  ];
  await assert.rejects(
    () => recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'intruder-worker', plan, '2026-11-13T08:02:00.000Z'),
    /worker does not hold an active mission lease/,
  );
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'planner-1', plan, '2026-11-13T08:02:00.000Z');
  assert.equal(planned.status, 'executing');
  assert.equal(planned.steps.length, 2);
  await assert.rejects(
    () => recordAutopilotMissionPlan(store, claimed!.id, planned.version, 'planner-1', [
      { id: 'same', capability: 'engineering', objective: 'First step.', effect: 'read-only' },
      { id: 'same', capability: 'engineering', objective: 'Duplicate step.', effect: 'read-only' },
    ], '2026-11-13T08:03:00.000Z'),
    /step identifiers must be unique/,
  );
});

test('Autopilot blocks irreversible steps unless an explicit human approval is recorded', async () => {
  const store = new MemoryMissionStore();
  const created = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'approval-001',
    objective: 'Deploy a production release.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'deploy', capability: 'deploy.production', objective: 'Deploy approved production release.', effect: 'irreversible' },
  ], '2026-11-13T08:02:00.000Z');
  const denied = await claimAutopilotMissionStep(store, planned.id, 'deploy', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
  assert.equal(denied.claimed, false);
  assert.equal(denied.reason, 'human-approval-required');
  assert.equal((await getAutopilotMission(store, created.id, 'owner'))?.steps[0].status, 'pending');
  const allowed = await claimAutopilotMissionStep(store, planned.id, 'deploy', 'worker-1', { approvedBy: 'owner-1', approvedAt: '2026-11-13T08:03:00.000Z' }, '2026-11-13T08:03:00.000Z');
  assert.equal(allowed.claimed, true);
  assert.equal(allowed.mission.steps[0].status, 'running');
});

test('Autopilot denies self-approval and future-dated approval of an irreversible step', async () => {
  const store = new MemoryMissionStore();
  const created = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'approval-self-001',
    objective: 'Deploy a production release.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'deploy', capability: 'deploy.production', objective: 'Deploy approved production release.', effect: 'irreversible' },
  ], '2026-11-13T08:02:00.000Z');
  const self = await claimAutopilotMissionStep(store, planned.id, 'deploy', 'worker-1', { approvedBy: ' Worker-1 ', approvedAt: '2026-11-13T08:03:00.000Z' }, '2026-11-13T08:03:00.000Z');
  assert.equal(self.claimed, false);
  assert.equal(self.reason, 'self-approval-denied');
  const aiCeo = await claimAutopilotMissionStep(store, planned.id, 'deploy', 'worker-1', { approvedBy: 'AI-CEO', approvedAt: '2026-11-13T08:03:00.000Z' }, '2026-11-13T08:03:00.000Z');
  assert.equal(aiCeo.reason, 'self-approval-denied');
  registerAgent({
    agentId: 'approver-agent-1', role: 'specialist', capabilities: [], allowedTools: [], allowedDataScopes: [],
    riskLevel: 'low', lifecycle: 'active', humanApprovalRequired: true,
  });
  const agentApprover = await claimAutopilotMissionStep(store, planned.id, 'deploy', 'worker-1', { approvedBy: 'approver-agent-1', approvedAt: '2026-11-13T08:03:00.000Z' }, '2026-11-13T08:03:00.000Z');
  assert.equal(agentApprover.reason, 'self-approval-denied');
  const agentApproverCase = await claimAutopilotMissionStep(store, planned.id, 'deploy', 'worker-1', { approvedBy: 'APPROVER-AGENT-1', approvedAt: '2026-11-13T08:03:00.000Z' }, '2026-11-13T08:03:00.000Z');
  assert.equal(agentApproverCase.reason, 'self-approval-denied');
  const future = await claimAutopilotMissionStep(store, planned.id, 'deploy', 'worker-1', { approvedBy: 'owner-1', approvedAt: '2026-11-13T09:00:00.000Z' }, '2026-11-13T08:03:00.000Z');
  assert.equal(future.claimed, false);
  assert.equal(future.reason, 'human-approval-required');
  const stored = await getAutopilotMission(store, created.id, 'owner');
  assert.equal(stored?.steps[0].status, 'pending');
  assert.equal(stored?.steps[0].attemptCount ?? 0, 0);
});

test('Autopilot only completes steps with evidence and closes a mission after every step is verified', async () => {
  const store = new MemoryMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'evidence-001',
    objective: 'Verify and document an engineering repair.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'inspect', capability: 'engineering', objective: 'Inspect the repository.', effect: 'read-only' },
  ], '2026-11-13T08:02:00.000Z');
  const started = await claimAutopilotMissionStep(store, planned.id, 'inspect', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
  await assert.rejects(
    () => completeAutopilotMissionStep(store, started.mission.id, 'inspect', started.mission.version, 'worker-1', [], '2026-11-13T08:03:00.000Z'),
    /at least one evidence reference/,
  );
  await assert.rejects(
    () => completeAutopilotMissionStep(
      store,
      started.mission.id,
      'inspect',
      started.mission.version,
      'intruder-worker',
      ['github://GLORIFIER7/GLORIFIER/commit/forged'],
      '2026-11-13T08:03:00.000Z',
    ),
    /worker does not hold an active mission lease/,
  );
  const completed = await completeAutopilotMissionStep(
    store,
    started.mission.id,
    'inspect',
    started.mission.version,
    'worker-1',
    ['github://GLORIFIER7/GLORIFIER/commit/abc123'],
    '2026-11-13T08:04:00.000Z',
  );
  assert.equal(completed.steps[0].status, 'completed');
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.evidenceRefs, ['github://GLORIFIER7/GLORIFIER/commit/abc123']);
});

test('Autopilot recovery quarantines expired in-flight work instead of replaying side effects', async () => {
  const store = new MemoryMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'recovery-001',
    objective: 'Reconcile a potentially interrupted maintenance run.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'inspect', capability: 'engineering', objective: 'Inspect state.', effect: 'read-only' },
    { id: 'write', capability: 'engineering', objective: 'Write a reversible change.', effect: 'reversible' },
  ], '2026-11-13T08:02:00.000Z');
  const inspection = await claimAutopilotMissionStep(
    store, planned.id, 'inspect', 'worker-1', undefined, '2026-11-13T08:03:00.000Z',
  );
  assert.equal(inspection.claimed, true);
  const verifiedAt = '2026-11-13T08:03:30.000Z';
  const verifiedInspection = await completeAutopilotMissionStep(
    store,
    planned.id,
    'inspect',
    inspection.mission.version,
    'worker-1',
    ['github-verification://github-rest-source-readback-v1/' + 'a'.repeat(64)],
    verifiedAt,
    {
      status: 'verified',
      verifierId: 'github-rest-source-readback-v1',
      sourceUrl: 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/contents/README.md',
      verifiedAt,
      sourceSha256: 'a'.repeat(64),
      executionSha256: 'a'.repeat(64),
    },
  );
  assert.equal(verifiedInspection.steps[0].status, 'completed');

  const started = await claimAutopilotMissionStep(
    store, planned.id, 'write', 'worker-1', undefined, '2026-11-13T08:04:00.000Z',
  );
  assert.equal(started.mission.steps[1].status, 'running');

  const recovered = await recoverAutopilotMissions(store, '2026-11-13T08:10:00.000Z');
  assert.equal(recovered, 1);
  const mission = await getAutopilotMission(store, planned.id, 'owner');
  assert.equal(mission?.status, 'reconciliation-required');
  assert.equal(mission?.steps[1].status, 'reconciliation-required');
  assert.match(mission?.lastError || '', /must be reconciled/);
  assert.equal(await claimNextAutopilotMission(store, 'worker-2', 60_000, '2026-11-13T08:11:00.000Z'), null);
});

test('Autopilot mission updates reject stale versions instead of overwriting concurrent state', async () => {
  const store = new MemoryMissionStore();
  const mission = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'cas-001',
    objective: 'Preserve concurrent mission updates.',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 120_000);
  assert.ok(claimed);
  await assert.rejects(
    () => recordAutopilotMissionPlan(store, mission.id, mission.version, 'worker-1', [
      { id: 'step', capability: 'engineering', objective: 'A stale plan.', effect: 'read-only' },
    ]),
    /changed concurrently/,
  );
});


test('Autopilot stores GitHub source readback before marking a read-only mission verified', async () => {
  const store = new MemoryMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'independent-verification-001',
    objective: 'Verify the public repository identity.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'repo', capability: 'github.get_repository', objective: 'Read repository identity.', effect: 'read-only', toolArguments: {} },
  ], '2026-11-13T08:02:00.000Z');
  const started = await claimAutopilotMissionStep(store, planned.id, 'repo', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
  assert.equal(started.mission.steps[0].attemptCount, 1);
  const proof = {
    status: 'verified' as const,
    verifierId: 'github-rest-source-readback-v1',
    sourceUrl: 'https://api.github.com/repos/GLORIFIER7/GLORIFIER',
    verifiedAt: '2026-11-13T08:04:00.000Z',
    sourceSha256: 'a'.repeat(64),
    executionSha256: 'a'.repeat(64),
  };
  const completed = await completeAutopilotMissionStep(
    store,
    started.mission.id,
    'repo',
    started.mission.version,
    'worker-1',
    ['github-adapter://github_get_repository/' + proof.executionSha256],
    '2026-11-13T08:04:00.000Z',
    proof,
  );
  assert.equal(completed.status, 'completed');
  assert.equal(completed.verificationState, 'verified');
  assert.equal(completed.steps[0].verification?.verifierId, proof.verifierId);
});

test('Autopilot retries only known read-only steps once after lease reconciliation', async () => {
  const store = new MemoryMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'safe-recovery-001',
    objective: 'Read the current public repository metadata.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'repo', capability: 'github.get_repository', objective: 'Read repo metadata.', effect: 'read-only', toolArguments: {} },
  ], '2026-11-13T08:02:00.000Z');
  const started = await claimAutopilotMissionStep(store, planned.id, 'repo', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
  assert.equal(started.mission.steps[0].attemptCount, 1);

  const recovered = await recoverAutopilotMissionsWithSafeRetry(store, '2026-11-13T08:10:00.000Z');
  assert.deepEqual(recovered, { quarantined: 1, requeued: 1 });
  const queued = await getAutopilotMission(store, planned.id, 'owner');
  assert.equal(queued?.status, 'queued');
  assert.equal(queued?.steps[0].status, 'pending');
  assert.equal(queued?.steps[0].attemptCount, 1);

  const resumed = await claimNextAutopilotMission(store, 'worker-2', 300_000, '2026-11-13T08:11:00.000Z');
  assert.equal(resumed?.status, 'executing');
  const secondAttempt = await claimAutopilotMissionStep(store, resumed!.id, 'repo', 'worker-2', undefined, '2026-11-13T08:12:00.000Z');
  assert.equal(secondAttempt.mission.steps[0].attemptCount, 2);

  const exhausted = await recoverAutopilotMissionsWithSafeRetry(store, '2026-11-13T08:20:00.000Z');
  assert.deepEqual(exhausted, { quarantined: 1, requeued: 0 });
  const quarantined = await getAutopilotMission(store, planned.id, 'owner');
  assert.equal(quarantined?.status, 'reconciliation-required');
  assert.equal(quarantined?.steps[0].status, 'reconciliation-required');
});

test('Autopilot recovery reads only quarantined missions from a store that can select them', async () => {
  class SelectiveMissionStore extends MemoryMissionStore {
    async list(): Promise<AutopilotMission[]> {
      throw new Error('recovery must not read missions of every status');
    }
    async listReconciliationRequired(limit: number) {
      return [...this.records.values()]
        .filter((item) => item.status === 'reconciliation-required')
        .slice(0, limit)
        .map((item) => structuredClone(item));
    }
  }
  const store = new SelectiveMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'selective-recovery-001',
    objective: 'Read the current public repository metadata.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'repo', capability: 'github.get_repository', objective: 'Read repo metadata.', effect: 'read-only', toolArguments: {} },
  ], '2026-11-13T08:02:00.000Z');
  await claimAutopilotMissionStep(store, planned.id, 'repo', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');

  assert.deepEqual(
    await recoverAutopilotMissionsWithSafeRetry(store, '2026-11-13T08:10:00.000Z', async () => null),
    { quarantined: 1, requeued: 1 },
  );
});

test('Autopilot renews only an active lease owned by the worker', async () => {
  const store = new MemoryMissionStore();
  const created = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'renew-001',
    objective: 'Keep a long-running planning operation leased.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 120_000, '2026-11-13T08:01:00.000Z');
  const renewed = await renewAutopilotMissionLease(store, created.id, 'worker-1', 120_000, '2026-11-13T08:02:00.000Z');
  assert.equal(renewed?.version, claimed!.version + 1);
  assert.equal(renewed?.leaseExpiresAt, '2026-11-13T08:04:00.000Z');
  assert.equal(await renewAutopilotMissionLease(store, created.id, 'intruder', 120_000, '2026-11-13T08:02:30.000Z'), null);
  assert.equal(await renewAutopilotMissionLease(store, created.id, 'worker-1', 120_000, '2026-11-13T08:05:00.000Z'), null);
});

test('Autopilot does not replay planning after an incomplete provider response', async () => {
  const store = new MemoryMissionStore();
  const created = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'planning-incomplete-001',
    objective: 'Plan a bounded public repository inspection.',
    now: '2026-11-13T08:00:00.000Z',
  });
  await claimNextAutopilotMission(store, 'worker-1', 120_000, '2026-11-13T08:01:00.000Z');
  const failure = await recordAutopilotMissionFailure(store, created.id, 'worker-1', new IncompleteProviderResponseError({
    provider: 'openrouter',
    model: 'free-model',
    partialText: '{"steps":[',
    completion: { status: 'incomplete', reason: 'max_output_tokens', providerReason: 'length' },
  }), '2026-11-13T08:01:30.000Z');
  assert.equal(failure?.status, 'blocked', 'inference already ran; planning is not dispatched again');
  assert.equal(failure?.planningAttempts, 1);
  assert.equal(failure?.nextRunAt, undefined);
  assert.match(String(failure?.lastError), /incomplete response \(output token limit reached \[length\]\)/);
});

test('Autopilot does not replay planning when a council failure carries an incomplete response', async () => {
  const store = new MemoryMissionStore();
  const created = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'planning-council-incomplete-001',
    objective: 'Plan a bounded public repository inspection.',
    now: '2026-11-13T08:00:00.000Z',
  });
  await claimNextAutopilotMission(store, 'worker-1', 120_000, '2026-11-13T08:01:00.000Z');
  const council = new Error('Repository free-tier council blocked: 1 of 2 guarded provider/model calls failed (gemini:free); rejected response: provider response not proven complete.', {
    cause: new IncompleteProviderResponseError({
      provider: 'gemini',
      model: 'free',
      partialText: 'secret partial findings',
      completion: { status: 'incomplete', reason: 'max_output_tokens', providerReason: 'MAX_TOKENS' },
    }),
  });
  const failure = await recordAutopilotMissionFailure(store, created.id, 'worker-1', council, '2026-11-13T08:01:30.000Z');
  assert.equal(failure?.status, 'blocked', 'the council is not rerun');
  assert.equal(failure?.nextRunAt, undefined);
  assert.doesNotMatch(String(failure?.lastError), /secret partial findings/, 'partial text never enters the mission error');
});

test('Autopilot blocks an executing mission whose analysis was rejected as incomplete; recovery does not replay it', async () => {
  const store = new MemoryMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'execution-incomplete-001',
    objective: 'Read the current public repository metadata.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'repo', capability: 'github.get_repository', objective: 'Read repo metadata.', effect: 'read-only', toolArguments: {} },
  ], '2026-11-13T08:02:00.000Z');
  await claimAutopilotMissionStep(store, planned.id, 'repo', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
  const failure = await recordAutopilotMissionFailure(store, planned.id, 'worker-1', new ProviderCompletionRejectedError(
    'A2A analytical task t-1 did not complete: Provider response was incomplete (output token limit reached [length]); partial output preserved; not retried.',
    { status: 'incomplete', reason: 'max_output_tokens', providerReason: 'length' },
  ), '2026-11-13T08:04:00.000Z');
  assert.equal(failure?.status, 'blocked', 'inference already ran; the mission is not left recoverable');
  assert.equal(failure?.steps[0].status, 'reconciliation-required', 'the interrupted step keeps its reconciliation status');
  assert.equal(failure?.steps[0].attemptCount, 1);

  const recovered = await recoverAutopilotMissionsWithSafeRetry(store, '2026-11-13T08:10:00.000Z');
  assert.deepEqual(recovered, { quarantined: 0, requeued: 0 }, 'the read-only step is not requeued for another analysis');
  assert.equal((await getAutopilotMission(store, planned.id, 'owner'))?.status, 'blocked');
  assert.equal(await claimNextAutopilotMission(store, 'worker-2', 300_000, '2026-11-13T08:11:00.000Z'), null);
});

test('Autopilot recovery reconciles a lost-lease analysis against its durable A2A record before any replay', async () => {
  const plan = async (key: string) => {
    const store = new MemoryMissionStore();
    await createAutopilotMission(store, {
      requester: 'owner',
      idempotencyKey: key,
      objective: 'Read the current public repository metadata.',
      now: '2026-11-13T08:00:00.000Z',
    });
    const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
    const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
      { id: 'repo', capability: 'github.get_repository', objective: 'Read repo metadata.', effect: 'read-only', toolArguments: {} },
    ], '2026-11-13T08:02:00.000Z');
    const started = await claimAutopilotMissionStep(store, planned.id, 'repo', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
    return { store, missionId: planned.id, stepKey: started.mission.steps[0].idempotencyKey };
  };

  // The worker's A2A analysis was rejected, but its lease expired before it blocked the mission.
  const rejected = await plan('recovery-rejected-001');
  const lookups: Array<[string, string]> = [];
  const rejectedResult = await recoverAutopilotMissionsWithSafeRetry(rejected.store, '2026-11-13T08:10:00.000Z', async (requester, key) => {
    lookups.push([requester, key]);
    return { status: 'failed', result: { unverifiedArtifact: 'text', completionStatus: 'unknown', completionReason: 'unreported', providerFinishReason: null } };
  });
  assert.deepEqual(lookups, [[AUTOPILOT_ANALYSIS_REQUESTER, autopilotAnalysisIdempotencyKey(rejected.stepKey, 1)]]);
  assert.deepEqual(rejectedResult, { quarantined: 1, requeued: 0 });
  assert.equal((await getAutopilotMission(rejected.store, rejected.missionId, 'owner'))?.status, 'blocked');
  assert.equal(await claimNextAutopilotMission(rejected.store, 'worker-2', 300_000, '2026-11-13T08:11:00.000Z'), null);

  // A failed lookup cannot rule out a rejection, so the mission stays quarantined.
  const unverifiable = await plan('recovery-unverifiable-001');
  const unverifiableResult = await recoverAutopilotMissionsWithSafeRetry(unverifiable.store, '2026-11-13T08:10:00.000Z', async () => {
    throw new Error('a2a store unavailable');
  });
  assert.deepEqual(unverifiableResult, { quarantined: 1, requeued: 0 });
  assert.equal((await getAutopilotMission(unverifiable.store, unverifiable.missionId, 'owner'))?.status, 'reconciliation-required');

  // No record, or a completed analysis, keeps the existing bounded read-only retry.
  for (const [key, record] of [
    ['recovery-clear-001', null],
    ['recovery-complete-001', { status: 'completed', result: { artifact: 'done', completionStatus: 'complete', completionReason: 'stop', providerFinishReason: 'stop' } }],
  ] as const) {
    const clear = await plan(key);
    assert.deepEqual(await recoverAutopilotMissionsWithSafeRetry(clear.store, '2026-11-13T08:10:00.000Z', async () => record), { quarantined: 1, requeued: 1 });
    assert.equal((await getAutopilotMission(clear.store, clear.missionId, 'owner'))?.status, 'queued');
  }

  // An analysis that has not settled may still dispatch or record a rejection: no requeue
  // until it settles, and a rejection recorded later blocks the mission on the next pass.
  const inFlight = await plan('recovery-in-flight-001');
  let priorRecord: { status: string; result?: unknown } = { status: 'running' };
  const firstPass = await recoverAutopilotMissionsWithSafeRetry(inFlight.store, '2026-11-13T08:10:00.000Z', async () => priorRecord);
  assert.deepEqual(firstPass, { quarantined: 1, requeued: 0 });
  assert.equal((await getAutopilotMission(inFlight.store, inFlight.missionId, 'owner'))?.status, 'reconciliation-required');
  priorRecord = { status: 'failed', result: { partialArtifact: 'p', completionStatus: 'incomplete', completionReason: 'max_output_tokens', providerFinishReason: 'length' } };
  const secondPass = await recoverAutopilotMissionsWithSafeRetry(inFlight.store, '2026-11-13T08:20:00.000Z', async () => priorRecord);
  assert.deepEqual(secondPass, { quarantined: 0, requeued: 0 });
  assert.equal((await getAutopilotMission(inFlight.store, inFlight.missionId, 'owner'))?.status, 'blocked');
});

test('Autopilot recovery cancels an analysis that was queued but never claimed, then keeps the bounded retry', async () => {
  const plan = async (key: string) => {
    const store = new MemoryMissionStore();
    await createAutopilotMission(store, {
      requester: 'owner',
      idempotencyKey: key,
      objective: 'Read the current public repository metadata.',
      now: '2026-11-13T08:00:00.000Z',
    });
    const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
    const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
      { id: 'repo', capability: 'github.get_repository', objective: 'Read repo metadata.', effect: 'read-only', toolArguments: {} },
    ], '2026-11-13T08:02:00.000Z');
    await claimAutopilotMissionStep(store, planned.id, 'repo', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
    return { store, missionId: planned.id };
  };

  const abandoned = await plan('recovery-queued-001');
  const canceled: Array<[string, string]> = [];
  assert.deepEqual(await recoverAutopilotMissionsWithSafeRetry(
    abandoned.store,
    '2026-11-13T08:10:00.000Z',
    async () => ({ id: 'a2a-task-1', status: 'queued' }),
    async (requester, taskId) => {
      canceled.push([requester, taskId]);
      return { id: taskId, status: 'canceled' };
    },
  ), { quarantined: 1, requeued: 1 });
  assert.deepEqual(canceled, [[AUTOPILOT_ANALYSIS_REQUESTER, 'a2a-task-1']], 'the exact queued analysis is canceled before any retry');
  assert.equal((await getAutopilotMission(abandoned.store, abandoned.missionId, 'owner'))?.status, 'queued');

  // A cancel that loses to a claim reports the running task: no requeue.
  const claimedRace = await plan('recovery-queued-race-001');
  assert.deepEqual(await recoverAutopilotMissionsWithSafeRetry(
    claimedRace.store,
    '2026-11-13T08:10:00.000Z',
    async () => ({ id: 'a2a-task-2', status: 'queued' }),
    async (_requester, taskId) => ({ id: taskId, status: 'running' }),
  ), { quarantined: 1, requeued: 0 });
  assert.equal((await getAutopilotMission(claimedRace.store, claimedRace.missionId, 'owner'))?.status, 'reconciliation-required');
});

test('Autopilot recovery finds a rejection behind an unsettled sibling analysis', async () => {
  const store = new MemoryMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'recovery-parallel-001',
    objective: 'Read public repository metadata and the README.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(store, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'repo', capability: 'github.get_repository', objective: 'Read repo metadata.', effect: 'read-only', toolArguments: {}, dependsOn: [] },
    { id: 'readme', capability: 'github.get_repository', objective: 'Read repo metadata again.', effect: 'read-only', toolArguments: {}, dependsOn: [] },
  ], '2026-11-13T08:02:00.000Z');
  const first = await claimAutopilotMissionStep(store, planned.id, 'repo', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
  const second = await claimAutopilotMissionStep(store, planned.id, 'readme', 'worker-1', undefined, '2026-11-13T08:03:01.000Z');
  assert.equal(second.claimed, true, 'independent read-only steps run in one wave');
  const [repoKey, readmeKey] = ['repo', 'readme'].map(id => {
    const step = second.mission.steps.find(entry => entry.id === id)!;
    return autopilotAnalysisIdempotencyKey(step.idempotencyKey, step.attemptCount ?? 1);
  });
  assert.ok(first.claimed);
  const records = new Map<string, { status: string; result?: unknown }>([
    [repoKey, { status: 'running' }],
    [readmeKey, { status: 'failed', result: { completionStatus: 'incomplete', completionReason: 'max_output_tokens', providerFinishReason: 'length' } }],
  ]);
  assert.deepEqual(await recoverAutopilotMissionsWithSafeRetry(store, '2026-11-13T08:10:00.000Z', async (_requester, key) => records.get(key) ?? null), { quarantined: 1, requeued: 0 });
  assert.equal((await getAutopilotMission(store, planned.id, 'owner'))?.status, 'blocked');
});

test('Autopilot recovery records a durable rejection even for missions that may not be retried', async () => {
  const rejection = async () => ({
    status: 'failed',
    result: { completionStatus: 'incomplete', completionReason: 'max_output_tokens', providerFinishReason: 'length' },
  });

  // A second read-only attempt is past the retry limit.
  const exhaustedStore = new MemoryMissionStore();
  await createAutopilotMission(exhaustedStore, {
    requester: 'owner',
    idempotencyKey: 'recovery-second-attempt-001',
    objective: 'Read the current public repository metadata.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(exhaustedStore, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const planned = await recordAutopilotMissionPlan(exhaustedStore, claimed!.id, claimed!.version, 'worker-1', [
    { id: 'repo', capability: 'github.get_repository', objective: 'Read repo metadata.', effect: 'read-only', toolArguments: {} },
  ], '2026-11-13T08:02:00.000Z');
  await claimAutopilotMissionStep(exhaustedStore, planned.id, 'repo', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
  assert.deepEqual(await recoverAutopilotMissionsWithSafeRetry(exhaustedStore, '2026-11-13T08:10:00.000Z', async () => null), { quarantined: 1, requeued: 1 });
  await claimNextAutopilotMission(exhaustedStore, 'worker-2', 300_000, '2026-11-13T08:11:00.000Z');
  const second = await claimAutopilotMissionStep(exhaustedStore, planned.id, 'repo', 'worker-2', undefined, '2026-11-13T08:12:00.000Z');
  assert.equal(second.mission.steps[0].attemptCount, 2);
  const keys: string[] = [];
  assert.deepEqual(await recoverAutopilotMissionsWithSafeRetry(exhaustedStore, '2026-11-13T08:20:00.000Z', async (_requester, key) => {
    keys.push(key);
    return rejection();
  }), { quarantined: 1, requeued: 0 });
  assert.deepEqual(keys, [autopilotAnalysisIdempotencyKey(second.mission.steps[0].idempotencyKey, 2)]);
  const blocked = await getAutopilotMission(exhaustedStore, planned.id, 'owner');
  assert.equal(blocked?.status, 'blocked');
  assert.equal(blocked?.steps[0].status, 'reconciliation-required', 'the interrupted step keeps its status for manual reconciliation');

  // A mission with a non-read-only step is never retried automatically, but is still blocked.
  const writeStore = new MemoryMissionStore();
  await createAutopilotMission(writeStore, {
    requester: 'owner',
    idempotencyKey: 'recovery-write-step-001',
    objective: 'Inspect a public repository.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const writeClaim = await claimNextAutopilotMission(writeStore, 'worker-1', 300_000, '2026-11-13T08:01:00.000Z');
  const writePlan = await recordAutopilotMissionPlan(writeStore, writeClaim!.id, writeClaim!.version, 'worker-1', [
    { id: 'inspect', capability: 'engineering', objective: 'Inspect a public repository.', effect: 'reversible' },
  ], '2026-11-13T08:02:00.000Z');
  await claimAutopilotMissionStep(writeStore, writePlan.id, 'inspect', 'worker-1', undefined, '2026-11-13T08:03:00.000Z');
  assert.deepEqual(await recoverAutopilotMissionsWithSafeRetry(writeStore, '2026-11-13T08:10:00.000Z', rejection), { quarantined: 1, requeued: 0 });
  assert.equal((await getAutopilotMission(writeStore, writePlan.id, 'owner'))?.status, 'blocked');
});

test('Autopilot records planning failures with one bounded retry and quarantines execution failures', async () => {
  const store = new MemoryMissionStore();
  const created = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'planning-failure-001',
    objective: 'Plan a bounded public repository inspection.',
    now: '2026-11-13T08:00:00.000Z',
  });
  const firstClaim = await claimNextAutopilotMission(store, 'worker-1', 120_000, '2026-11-13T08:01:00.000Z');
  const firstFailure = await recordAutopilotMissionFailure(store, created.id, 'worker-1', new Error('provider transient failure'), '2026-11-13T08:01:30.000Z');
  assert.equal(firstFailure?.status, 'queued');
  assert.equal(firstFailure?.planningAttempts, 1);
  assert.equal(firstFailure?.leaseOwner, undefined);
  const secondClaim = await claimNextAutopilotMission(store, 'worker-2', 120_000, firstFailure!.nextRunAt!);
  assert.equal(secondClaim?.status, 'planning');
  const secondFailure = await recordAutopilotMissionFailure(store, created.id, 'worker-2', new Error('provider still unavailable'), '2026-11-13T08:04:00.000Z');
  assert.equal(secondFailure?.status, 'blocked');
  assert.equal(secondFailure?.planningAttempts, 2);
  assert.equal(secondFailure?.leaseOwner, undefined);
  assert.equal(secondFailure?.leaseExpiresAt, undefined);
  assert.equal(secondFailure?.nextRunAt, undefined);

  const executionMission = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'execution-failure-001',
    objective: 'Quarantine an interrupted read-only execution.',
    now: '2026-11-13T08:05:00.000Z',
  });
  const executionClaim = await claimNextAutopilotMission(store, 'worker-3', 120_000, '2026-11-13T08:05:30.000Z');
  assert.equal(executionClaim?.status, 'planning');
  const executionPlan = await recordAutopilotMissionPlan(store, executionMission.id, executionClaim!.version, 'worker-3', [
    { id: 'inspect', capability: 'engineering', objective: 'Inspect a public repository.', effect: 'read-only' },
  ], '2026-11-13T08:05:45.000Z');
  const runningStep = await claimAutopilotMissionStep(store, executionPlan.id, 'inspect', 'worker-3', undefined, '2026-11-13T08:06:00.000Z');
  assert.equal(runningStep.claimed, true);
  const executionFailure = await recordAutopilotMissionFailure(
    store,
    executionMission.id,
    'worker-3',
    new Error('read-only tool execution failed'),
    '2026-11-13T08:06:30.000Z',
  );
  assert.equal(executionFailure?.status, 'reconciliation-required');
  assert.equal(executionFailure?.verificationState, 'reconciliation-required');
  assert.equal(executionFailure?.steps[0].status, 'reconciliation-required');
  assert.equal(executionFailure?.leaseOwner, undefined);
  assert.equal(executionFailure?.leaseExpiresAt, undefined);
  assert.match(executionFailure?.lastError || '', /read-only tool execution failed/);
});

test('a recorded mission failure never stores credentials from the error text', async () => {
  const store = new MemoryMissionStore();
  const created = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'failure-redaction-001',
    objective: 'Record a provider failure without its credentials.',
    now: '2026-11-13T08:00:00.000Z',
  });
  await claimNextAutopilotMission(store, 'worker-1', 120_000, '2026-11-13T08:01:00.000Z');
  const samples = ['sample.bearer-value', 'sample-key-value', 'sample-pass-value', 'sample-tok-value',
    'sample-sec-value', 'sample quoted credential', 'sample-json-secret', 'sample.basic-value',
    'sample.digest-nonce', 'sample.signature-secret', 'sample.continued-secret', 'sample.multiline-secret-first',
    'sample.multiline-secret-last', 'sample.quoted-auth-first', 'sample.quoted-auth-last', 'sample.trailing-escape-secret'];
  const [bearer, apiKey, password, token, secret, quoted, jsonValue, basic, digest, signature, continuation,
    multilineFirst, multilineLast, authFirst, authLast, trailingEscape] = samples;
  const failure = await recordAutopilotMissionFailure(store, created.id, 'worker-1', new Error([
    '401 from provider.',
    `Authorization: Bearer ${bearer}`,
    `api_key=${apiKey}, password: ${password}; token = ${token} secret:${secret}; password="${quoted}"; {"client_secret":"${jsonValue}"}`,
    `Authorization: Basic ${basic}`,
    `Authorization: Digest nonce="${digest}", signature="${signature}"`,
    `  ${continuation}`,
    `password="${multilineFirst}
${multilineLast}"`,
    `"authorization": "Custom ${authFirst}
${authLast}"`,
    `password="prefix\n${trailingEscape}\\`,
  ].join('\n')), '2026-11-13T08:01:30.000Z');
  assert.match(failure?.lastError ?? '', /401 from provider\.\nAuthorization=\[REDACTED\]/);
  const stored = JSON.stringify([...store.records.values()]);
  for (const sample of samples) assert.ok(!stored.includes(sample), `${sample} must not be stored`);
});

test('a recorded mission failure redacts prefixed variable names and URL credentials', async () => {
  const store = new MemoryMissionStore();
  const created = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'failure-redaction-002',
    objective: 'Record a configuration failure without its credentials.',
    now: '2026-11-13T08:00:00.000Z',
  });
  await claimNextAutopilotMission(store, 'worker-1', 120_000, '2026-11-13T08:01:00.000Z');
  const failure = await recordAutopilotMissionFailure(store, created.id, 'worker-1', new Error(
    'GITHUB_TOKEN=prefixed-token rejected; connect postgres://service:url-pass@db.internal:5432/app',
  ), '2026-11-13T08:01:30.000Z');
  assert.doesNotMatch(JSON.stringify([...store.records.values()]), /prefixed-token|url-pass/);
  assert.match(failure?.lastError ?? '', /GITHUB_TOKEN=\[REDACTED\] rejected; connect postgres:\/\/\[REDACTED\]@db\.internal:5432\/app/);
});

test('Autopilot mission creation distinguishes invalid input from persistence failures', async () => {
  const invalidStore = new MemoryMissionStore();
  await assert.rejects(
    () => createAutopilotMission(invalidStore, {
      requester: 'owner',
      idempotencyKey: ' ',
      objective: 'A valid objective.',
    }),
    AutopilotMissionValidationError,
  );

  class FailingMissionStore extends MemoryMissionStore {
    async create(_mission: AutopilotMission): Promise<AutopilotMission> {
      throw new Error('database connection unavailable');
    }
  }

  const failingStore = new FailingMissionStore();
  await assert.rejects(
    () => createAutopilotMission(failingStore, {
      requester: 'owner',
      idempotencyKey: 'persistence-001',
      objective: 'A valid objective.',
    }),
    (error: unknown) => error instanceof Error && !(error instanceof AutopilotMissionValidationError),
  );
});


test('Autopilot rejects impossible calendar dates but accepts valid leap days', async () => {
  const store = new MemoryMissionStore();
  await assert.rejects(() => createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'invalid-february-30',
    objective: 'Reject impossible calendar dates.',
    now: '2026-02-30T12:00:00.000Z',
  }), /timestamp must be a valid ISO-8601 date/);
  await assert.rejects(() => createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'invalid-non-leap-february-29',
    objective: 'Reject a leap day in a non-leap year.',
    now: '2026-02-29T12:00:00.000Z',
  }), /timestamp must be a valid ISO-8601 date/);
  const leapDay = await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'valid-leap-day',
    objective: 'Accept a valid leap-day timestamp with an explicit offset.',
    now: '2024-02-29T12:00:00.000+07:00',
  });
  assert.equal(leapDay.createdAt, '2024-02-29T05:00:00.000Z');
});


test('Autopilot distinguishes same-domain GitHub readback from independent outcome verification', async () => {
  const store = new MemoryMissionStore();
  await initializeAutopilotMissionControl(store);
  const status = getAutopilotMissionControlStatus();

  assert.equal(status.independentOutcomeVerificationEnabled, false);
  assert.equal(status.githubSourceReadbackVerificationEnabled, true);
  assert.ok(status.remainingCapabilities.includes('independent-verification-from-a-separate-trust-domain'));
});


test('Autopilot status never treats paid-inference flags or a legacy PAT as free inference or App write readiness', async () => {
  const names = [
    'GLORIFIER_ENABLE_INFERENCE',
    'GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS',
    'GLORIFIER_PAID_INFERENCE_AUTHORIZED',
    'GLORIFIER_GITHUB_WRITE_TOKEN',
    'GLORIFIER_GITHUB_APP_ID',
    'GLORIFIER_GITHUB_APP_INSTALLATION_ID',
    'GLORIFIER_GITHUB_APP_PRIVATE_KEY',
    'GLORIFIER_GITHUB_APP_SLUG',
    'GLORIFIER_REPOSITORY_AI_FREE_ONLY',
    'GLORIFIER_REPOSITORY_PUBLIC_CODE_EGRESS',
    'GLORIFIER_MONTHLY_AI_BUDGET_USD',
    'GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON',
  ] as const;
  const original = new Map(names.map(name => [name, process.env[name]]));
  try {
    process.env.GLORIFIER_ENABLE_INFERENCE = 'true';
    process.env.GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS = 'true';
    process.env.GLORIFIER_PAID_INFERENCE_AUTHORIZED = 'true';
    process.env.GLORIFIER_GITHUB_WRITE_TOKEN = 'ghp_legacy_personal_token';
    process.env.GLORIFIER_REPOSITORY_AI_FREE_ONLY = 'false';
    process.env.GLORIFIER_REPOSITORY_PUBLIC_CODE_EGRESS = 'false';
    process.env.GLORIFIER_MONTHLY_AI_BUDGET_USD = '0';
    process.env.GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON = '[]';
    delete process.env.GLORIFIER_GITHUB_APP_ID;
    delete process.env.GLORIFIER_GITHUB_APP_INSTALLATION_ID;
    delete process.env.GLORIFIER_GITHUB_APP_PRIVATE_KEY;
    delete process.env.GLORIFIER_GITHUB_APP_SLUG;

    const status = getAutopilotMissionControlStatus();
    assert.equal(status.providerInferenceEnabled, false);
    assert.equal(status.writeCredentialConfigured, false);
    assert.equal(status.writeToolExecutionEnabled, false);
    assert.equal(status.autonomousPlanningEnabled, false);
  } finally {
    for (const name of names) {
      const value = original.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('Autopilot provider readiness requires exact attested endpoints and never honors paid inference flags', () => {
  const originalBaseUrl = process.env.OPENAI_BASE_URL;
  const now = '2026-11-16T15:00:00.000Z';
  try {
    delete process.env.OPENAI_BASE_URL;
    const now = '2026-11-16T15:00:00.000Z';
    const env = {
      GLORIFIER_REPOSITORY_AI_FREE_ONLY: 'true',
      GLORIFIER_REPOSITORY_PUBLIC_CODE_EGRESS: 'true',
      GLORIFIER_MONTHLY_AI_BUDGET_USD: '0',
      GLORIFIER_PAID_INFERENCE_AUTHORIZED: 'false',
      GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS: 'false',
      GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([{
        providerId: 'openai',
        mode: 'promotional-credits',
        status: 'owner-attested',
        modelId: 'gpt-free-credit-model',
        endpointUrl: 'https://api.openai.com/v1',
        evidenceUrl: 'https://platform.openai.com/settings/organization/billing',
        attestedAt: '2026-11-16T14:00:00.000Z',
        expiresAt: '2026-11-16T16:00:00.000Z',
        monthlyPaidSpendLimitUsd: 0,
        autoTopUpEnabled: false,
        payAsYouGoEnabled: false,
        paidFallbackEnabled: false,
        monthlyInvoicingEnabled: false,
        billingEnabled: false,
        remainingFreeCreditsUsd: 1,
        requestsPerMinute: 10,
        requestsPerDay: 100,
        maxTokensPerDay: 60000,
        maxInputTokens: 12000,
        maxOutputTokens: 2048,
      }]),
    };
    const configuredProviders = [{ id: 'openai', status: 'connected', models: ['gpt-free-credit-model'] }];
    assert.equal(getAutopilotMissionControlStatus({ env, configuredProviders, now }).providerInferenceEnabled, true);

    process.env.OPENAI_BASE_URL = 'https://example.invalid/v1';
    assert.equal(getAutopilotMissionControlStatus({ env, configuredProviders }).providerInferenceEnabled, false);

    delete process.env.OPENAI_BASE_URL;
    assert.equal(getAutopilotMissionControlStatus({
      env: { ...env, GLORIFIER_PAID_INFERENCE_AUTHORIZED: 'true' },
      configuredProviders,
      now,
    }).providerInferenceEnabled, false);
  } finally {
    if (originalBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = originalBaseUrl;
  }
});


test('Autopilot persists graph prerequisites and refuses to claim a dependent step early', async () => {
  const store = new MemoryMissionStore();
  const now = '2026-11-18T06:00:00.000Z';
  const mission = await createAutopilotMission(store, {
    requester: 'owner-graph',
    idempotencyKey: 'graph-dependency-001',
    objective: 'Inspect a source before preparing its dependent operation.',
    now,
  });
  const leased = await claimNextAutopilotMission(store, 'graph-worker', 60_000, now);
  assert.ok(leased);

  const planned = await recordAutopilotMissionPlan(store, mission.id, leased.version, 'graph-worker', [
    { id: 'inspect', capability: 'github.read_file', objective: 'Inspect the approved source.', effect: 'read-only', dependsOn: [] },
    { id: 'publish', capability: 'github.update_file', objective: 'Apply the reviewed update.', effect: 'reversible', dependsOn: ['inspect'] },
  ], now);

  assert.deepEqual(planned.steps[1].dependsOn, ['inspect']);
  const earlyClaim = await claimAutopilotMissionStep(store, mission.id, 'publish', 'graph-worker', undefined, now);
  assert.equal(earlyClaim.claimed, false);
  assert.equal(earlyClaim.reason, 'dependencies-not-completed');

  const inspectionClaim = await claimAutopilotMissionStep(store, mission.id, 'inspect', 'graph-worker', undefined, now);
  assert.equal(inspectionClaim.claimed, true);
  const verifiedAt = '2026-11-18T06:00:01.000Z';
  const verified = {
    status: 'verified' as const,
    verifierId: 'github-rest-source-readback-v1',
    sourceUrl: 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/contents/README.md',
    verifiedAt,
    sourceSha256: 'a'.repeat(64),
    executionSha256: 'a'.repeat(64),
  };
  const complete = await completeAutopilotMissionStep(
    store,
    mission.id,
    'inspect',
    inspectionClaim.mission.version,
    'graph-worker',
    ['github-verification://github-rest-source-readback-v1/' + 'a'.repeat(64)],
    verifiedAt,
    verified,
  );
  assert.equal(complete.steps.find((step) => step.id === 'inspect')?.status, 'completed');

  const dependentClaim = await claimAutopilotMissionStep(
    store,
    mission.id,
    'publish',
    'graph-worker',
    undefined,
    '2026-11-18T06:00:02.000Z',
  );
  assert.equal(dependentClaim.claimed, true);
});


test('Autopilot does not release dependents when a prerequisite lacks verified evidence', async () => {
  const store = new MemoryMissionStore();
  const now = '2026-11-18T06:10:00.000Z';
  const mission = await createAutopilotMission(store, {
    requester: 'owner-unverified-graph',
    idempotencyKey: 'graph-unverified-001',
    objective: 'Keep an unverified prerequisite from releasing downstream work.',
    now,
  });
  const leased = await claimNextAutopilotMission(store, 'graph-worker', 60_000, now);
  assert.ok(leased);
  await recordAutopilotMissionPlan(store, mission.id, leased.version, 'graph-worker', [
    { id: 'inspect', capability: 'github.read_file', objective: 'Inspect source.', effect: 'read-only', dependsOn: [] },
    { id: 'update', capability: 'github.update_file', objective: 'Update source.', effect: 'reversible', dependsOn: ['inspect'] },
  ], now);

  const claimed = await claimAutopilotMissionStep(store, mission.id, 'inspect', 'graph-worker', undefined, now);
  assert.equal(claimed.claimed, true);
  await completeAutopilotMissionStep(
    store,
    mission.id,
    'inspect',
    claimed.mission.version,
    'graph-worker',
    ['inspection-result://unverified'],
    '2026-11-18T06:10:01.000Z',
  );

  const dependent = await claimAutopilotMissionStep(
    store,
    mission.id,
    'update',
    'graph-worker',
    undefined,
    '2026-11-18T06:10:02.000Z',
  );
  assert.equal(dependent.claimed, false);
  assert.equal(dependent.reason, 'dependencies-not-completed');
});


test('legacy sequential mission plans with seven steps remain claimable after graph introduction', async () => {
  const store = new MemoryMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'legacy-seven-step-001',
    objective: 'Continue a pre-graph sequential mission without losing its remaining steps.',
    now: '2026-11-18T06:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-legacy', 300_000, '2026-11-18T06:01:00.000Z');
  assert.ok(claimed);

  const planned = await recordAutopilotMissionPlan(
    store,
    claimed.id,
    claimed.version,
    'worker-legacy',
    Array.from({ length: 7 }, (_, index) => ({
      id: `legacy-${index + 1}`,
      capability: 'engineering',
      objective: `Legacy sequential step ${index + 1}.`,
      effect: 'read-only' as const,
    })),
    '2026-11-18T06:02:00.000Z',
  );

  assert.equal(planned.steps.length, 7);
  assert.deepEqual(planned.steps.map(step => step.dependsOn), [
    [],
    ['legacy-1'],
    ['legacy-2'],
    ['legacy-3'],
    ['legacy-4'],
    ['legacy-5'],
    ['legacy-6'],
  ]);

  const recovered = await claimAutopilotMissionStep(
    store,
    planned.id,
    'legacy-1',
    'worker-legacy',
    undefined,
    '2026-11-18T06:03:00.000Z',
  );
  assert.equal(recovered.claimed, true);
  assert.equal(recovered.mission.steps.length, 7);
  assert.equal(recovered.mission.steps[0].status, 'running');
  assert.equal(recovered.mission.steps[6].status, 'pending');
});

test('new dependency-graph plans report the six-node cap separately from legacy mission capacity', async () => {
  const store = new MemoryMissionStore();
  await createAutopilotMission(store, {
    requester: 'owner',
    idempotencyKey: 'graph-limit-001',
    objective: 'Validate the explicit new-graph node limit.',
    now: '2026-11-18T06:00:00.000Z',
  });
  const claimed = await claimNextAutopilotMission(store, 'worker-limit', 300_000, '2026-11-18T06:01:00.000Z');
  assert.ok(claimed);

  await assert.rejects(
    () => recordAutopilotMissionPlan(
      store,
      claimed.id,
      claimed.version,
      'worker-limit',
      Array.from({ length: 7 }, (_, index) => ({
        id: `new-${index + 1}`,
        dependsOn: index === 0 ? [] : [`new-${index}`],
        capability: 'engineering',
        objective: `New graph step ${index + 1}.`,
        effect: 'read-only' as const,
      })),
      '2026-11-18T06:02:00.000Z',
    ),
    /New dependency graphs are limited to 6 steps; legacy sequential missions may contain up to 30 steps\./,
  );
});

const claimFixtureTime = '2026-11-18T06:00:00.000Z';
const claimFixtureWorker = 'concurrency-worker';

async function claimFixture(effects: AutopilotMission['steps'][number]['effect'][]) {
  class ClaimFixtureStore extends MemoryMissionStore {
    saveCalls = 0;
    override async save(mission: AutopilotMission, expectedVersion: number) {
      this.saveCalls += 1;
      return super.save(mission, expectedVersion);
    }
  }
  const store = new ClaimFixtureStore();
  const mission = await createAutopilotMission(store, {
    requester: 'claim-fixture-owner',
    idempotencyKey: 'claim-concurrency-fixture',
    objective: 'Exercise bounded persisted claims without executing any tool.',
    now: claimFixtureTime,
  });
  const leased = await claimNextAutopilotMission(store, claimFixtureWorker, 60_000, claimFixtureTime);
  assert.ok(leased);
  await recordAutopilotMissionPlan(store, mission.id, leased.version, claimFixtureWorker, effects.map((effect, index) => ({
    id: 'step-' + index,
    capability: effect === 'read-only' ? 'github.read_file' : 'github.update_file',
    objective: 'Fixture only.',
    effect,
    dependsOn: [],
  })), claimFixtureTime);
  return {
    store, mission,
    claim: (index: number, approval?: AutopilotMission['steps'][number]['approval']) =>
      claimAutopilotMissionStep(store, mission.id, 'step-' + index, claimFixtureWorker, approval, claimFixtureTime),
    async denyWithoutSave(index: number, expectedReason: string, approval?: AutopilotMission['steps'][number]['approval']) {
      const before = await store.get(mission.id);
      const saveCalls = store.saveCalls;
      const result = await claimAutopilotMissionStep(store, mission.id, 'step-' + index, claimFixtureWorker, approval, claimFixtureTime);
      assert.equal(result.claimed, false);
      assert.equal(result.reason, expectedReason);
      assert.equal(store.saveCalls, saveCalls, 'denied claim must not call save');
      assert.deepEqual(result.mission, before);
      assert.deepEqual(await store.get(mission.id), before, 'denial must not change version, attempts, or other fields');
    },
  };
}

test('persisted claims cap independent reads at two until a running claim settles', async () => {
  const { store, mission, claim, denyWithoutSave } = await claimFixture(['read-only', 'read-only', 'read-only']);
  assert.equal((await claim(0)).claimed, true);
  const second = await claim(1);
  assert.equal(second.claimed, true);
  await denyWithoutSave(2, 'read-only-capacity-reached');
  await completeAutopilotMissionStep(store, mission.id, 'step-0', second.mission.version, claimFixtureWorker, ['fixture-read'], claimFixtureTime);
  assert.equal((await claim(2)).claimed, true);
});

test('a persisted running read excludes independent mutation claims', async () => {
  const { claim, denyWithoutSave } = await claimFixture(['read-only', 'reversible']);
  assert.equal((await claim(0)).claimed, true);
  await denyWithoutSave(1, 'exclusive-step-required');
});

test('a persisted running mutation excludes independent reads and other mutations', async () => {
  const { claim, denyWithoutSave } = await claimFixture(['reversible', 'read-only', 'reversible']);
  assert.equal((await claim(0)).claimed, true);
  await denyWithoutSave(1, 'exclusive-step-required');
  await denyWithoutSave(2, 'exclusive-step-required');
});

test('competing read claims cannot exceed capacity across optimistic version conflicts', async () => {
  const { store, mission, claim, denyWithoutSave } = await claimFixture(['read-only', 'read-only', 'read-only']);
  assert.equal((await claim(0)).claimed, true);
  const outcomes = await Promise.allSettled([claim(1), claim(2)]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled' && result.value.claimed).length, 1);
  assert.equal(outcomes.filter(result => result.status === 'rejected' && /changed concurrently/.test(String(result.reason))).length, 1);
  const persisted = await store.get(mission.id);
  assert.ok(persisted);
  assert.equal(persisted.steps.filter(step => step.status === 'running').length, 2);
  const remaining = persisted.steps.findIndex(step => step.status === 'pending');
  assert.ok(remaining >= 0);
  await denyWithoutSave(remaining, 'read-only-capacity-reached');
});


test('human approval does not bypass exclusive admission for an irreversible step', async () => {
  const approval = { approvedBy: 'fixture-human', approvedAt: claimFixtureTime };
  const first = await claimFixture(['read-only', 'irreversible']);
  assert.equal((await first.claim(0)).claimed, true);
  await first.denyWithoutSave(1, 'human-approval-required');
  await first.denyWithoutSave(1, 'exclusive-step-required', approval);

  const second = await claimFixture(['irreversible', 'read-only']);
  assert.equal((await second.claim(0, approval)).claimed, true);
  await second.denyWithoutSave(1, 'exclusive-step-required');
});

test('competing read and mutation claims cannot both commit the same idle version', async () => {
  const { store, mission, claim, denyWithoutSave } = await claimFixture(['read-only', 'reversible']);
  const outcomes = await Promise.allSettled([claim(0), claim(1)]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled' && result.value.claimed).length, 1);
  assert.equal(outcomes.filter(result => result.status === 'rejected' && /changed concurrently/.test(String(result.reason))).length, 1);
  const persisted = await store.get(mission.id);
  assert.ok(persisted);
  assert.equal(persisted.steps.filter(step => step.status === 'running').length, 1);
  const remaining = persisted.steps.findIndex(step => step.status === 'pending');
  assert.ok(remaining >= 0);
  await denyWithoutSave(remaining, 'exclusive-step-required');
});
