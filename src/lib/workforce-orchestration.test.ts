import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pauseAgent,
  registerAgent,
  revokeAgent,
  type AgentLifecycle,
} from './governance/agent-control-plane.ts';
import {
  WORKFORCE_SCHEDULING_DEFAULTS,
  admitWorkforceClaim,
  checkWorkforceEffect,
  planWorkforceDelegation,
  planWorkforceWake,
  projectWorkforce,
  resolveGoalAncestry,
  type WorkforceAssignment,
  type WorkforceDelegationRequest,
  type WorkforceGoal,
  type WorkforceMissionSnapshot,
} from './workforce-orchestration.ts';

const NOW = '2026-12-16T08:00:00.000Z';

type DelegationResult = ReturnType<typeof planWorkforceDelegation>;
const reasonsOf = (result: DelegationResult): string[] => ('reasons' in result ? result.reasons : []);
function assignmentOf(result: DelegationResult): WorkforceAssignment {
  assert.ok('assignment' in result, `delegation was rejected: ${reasonsOf(result).join(', ')}`);
  return result.assignment;
}

function agent(agentId: string, options: { capabilities?: string[]; scopes?: string[]; lifecycle?: AgentLifecycle } = {}) {
  return registerAgent({
    agentId,
    role: 'workforce-test',
    capabilities: options.capabilities ?? ['read.repository', 'analyze.code'],
    allowedTools: [],
    allowedDataScopes: options.scopes ?? ['tenant:acme'],
    riskLevel: 'low',
    lifecycle: options.lifecycle ?? 'active',
    humanApprovalRequired: false,
  });
}

const goals: WorkforceGoal[] = [
  { goalId: 'g-root', tenantId: 'acme', title: 'Grow revenue', accountablePrincipalId: 'human:founder' },
  { goalId: 'g-child', tenantId: 'acme', title: 'Ship pricing page', parentGoalId: 'g-root', accountablePrincipalId: 'human:founder' },
  { goalId: 'g-other', tenantId: 'globex', title: 'Other tenant goal', accountablePrincipalId: 'human:globex-owner' },
];

function request(overrides: Partial<WorkforceDelegationRequest> = {}): WorkforceDelegationRequest {
  return {
    assignmentId: 'asg-1',
    tenantId: 'acme',
    goalId: 'g-child',
    role: 'engineer',
    assigneeAgentId: 'wf-engineer',
    delegator: { kind: 'agent', id: 'wf-ceo' },
    capabilities: ['read.repository'],
    escalationOwner: { kind: 'human', id: 'human:founder' },
    ...overrides,
  };
}

agent('wf-engineer');
agent('wf-ceo', { capabilities: ['read.repository'] });
agent('wf-other-tenant', { scopes: ['tenant:globex'] });

test('goal ancestry is root-first, tenant-bound and rejects cycles, unknown goals and missing accountability', () => {
  assert.deepEqual(resolveGoalAncestry(goals, 'g-child', 'acme'), { ok: true, ancestry: ['g-root', 'g-child'], accountablePrincipalId: 'human:founder' });
  assert.deepEqual(resolveGoalAncestry(goals, 'missing', 'acme'), { ok: false, reason: 'goal_not_found' });
  assert.deepEqual(resolveGoalAncestry(goals, 'g-other', 'acme'), { ok: false, reason: 'goal_tenant_mismatch' });
  const cyclic: WorkforceGoal[] = [
    { goalId: 'a', tenantId: 'acme', title: 'A', parentGoalId: 'b', accountablePrincipalId: 'human:founder' },
    { goalId: 'b', tenantId: 'acme', title: 'B', parentGoalId: 'a', accountablePrincipalId: 'human:founder' },
  ];
  assert.deepEqual(resolveGoalAncestry(cyclic, 'a', 'acme'), { ok: false, reason: 'goal_cycle' });
  const crossTenantParent: WorkforceGoal[] = [
    { goalId: 'x', tenantId: 'acme', title: 'X', parentGoalId: 'g-other', accountablePrincipalId: 'human:founder' },
    goals[2],
  ];
  assert.deepEqual(resolveGoalAncestry(crossTenantParent, 'x', 'acme'), { ok: false, reason: 'goal_tenant_mismatch' });
  const deep: WorkforceGoal[] = Array.from({ length: 10 }, (_, index) => ({
    goalId: `d${index}`, tenantId: 'acme', title: `D${index}`, accountablePrincipalId: 'human:founder',
    ...(index > 0 ? { parentGoalId: `d${index - 1}` } : {}),
  }));
  assert.deepEqual(resolveGoalAncestry(deep, 'd9', 'acme'), { ok: false, reason: 'goal_depth_exceeded' });
  const unowned: WorkforceGoal[] = [{ goalId: 'u', tenantId: 'acme', title: 'U', accountablePrincipalId: ' ' }];
  assert.deepEqual(resolveGoalAncestry(unowned, 'u', 'acme'), { ok: false, reason: 'goal_accountable_principal_missing' });
  const agentOwned: WorkforceGoal[] = [{ goalId: 'ag', tenantId: 'acme', title: 'AG', accountablePrincipalId: 'wf-ceo' }];
  assert.deepEqual(resolveGoalAncestry(agentOwned, 'ag', 'acme'), { ok: false, reason: 'goal_accountable_principal_not_human' });
  assert.ok(reasonsOf(planWorkforceDelegation(request({ goalId: 'ag' }), { goals: agentOwned, now: NOW })).includes('goal_accountable_principal_not_human'));
});

test('delegation records goal, role, escalation owner and accountable human without granting permissions', () => {
  const planned = planWorkforceDelegation(request({ dueAt: '2026-12-16T09:00:00.000Z', dependsOn: ['asg-0'] }), { goals, now: NOW });
  const delegated = assignmentOf(planned);
  assert.deepEqual(delegated.goalAncestry, ['g-root', 'g-child']);
  assert.equal(delegated.accountablePrincipalId, 'human:founder');
  assert.equal(delegated.escalationOwnerId, 'human:founder');
  assert.equal(delegated.grantsPermissions, false);
  assert.deepEqual(delegated.capabilities, ['read.repository']);
  assert.ok(Object.isFrozen(delegated));
});

test('organizational rank and delegation never elevate permissions', () => {
  // A "CEO" title/rank does not let an agent delegate a capability it does not hold itself.
  const elevated = planWorkforceDelegation(request({ capabilities: ['analyze.code'], rank: 'ceo' }), { goals, now: NOW });
  assert.equal(elevated.ok, false);
  assert.ok(reasonsOf(elevated).includes('delegator_lacks_capability:analyze.code'));
  // Even a human delegator cannot hand an agent a capability its registry entry does not hold.
  const notHeld = planWorkforceDelegation(request({ delegator: { kind: 'human', id: 'human:founder' }, capabilities: ['deploy.production'] }), { goals, now: NOW });
  assert.ok(reasonsOf(notHeld).includes('capability_not_held_by_assignee:deploy.production'));
  // An agent cannot pose as the human escalation owner or as a human delegator.
  const agentAsHuman = planWorkforceDelegation(request({ escalationOwner: { kind: 'human', id: 'wf-ceo' } }), { goals, now: NOW });
  assert.ok(reasonsOf(agentAsHuman).includes('escalation_owner_must_be_human'));
  const agentEscalation = planWorkforceDelegation(request({ escalationOwner: { kind: 'agent', id: 'wf-ceo' } }), { goals, now: NOW });
  assert.ok(reasonsOf(agentEscalation).includes('escalation_owner_must_be_human'));
  const humanImpostor = planWorkforceDelegation(request({ delegator: { kind: 'human', id: 'wf-ceo' } }), { goals, now: NOW });
  assert.ok(reasonsOf(humanImpostor).includes('delegator_identity_conflict'));
});

test('delegation is tenant-isolated and validates its own shape', () => {
  const crossTenantAgent = planWorkforceDelegation(request({ assigneeAgentId: 'wf-other-tenant' }), { goals, now: NOW });
  assert.ok(reasonsOf(crossTenantAgent).includes('assignee_tenant_scope_denied'));
  const crossTenantGoal = planWorkforceDelegation(request({ goalId: 'g-other' }), { goals, now: NOW });
  assert.ok(reasonsOf(crossTenantGoal).includes('goal_tenant_mismatch'));
  const bad = planWorkforceDelegation(request({
    assignmentId: ' asg ', role: '', capabilities: [], dependsOn: ['asg-1'], dueAt: 'tomorrow',
  }), { goals, now: NOW });
  // Date.parse would silently turn February 30 into March 2.
  assert.ok(reasonsOf(planWorkforceDelegation(request({ dueAt: '2026-02-30T09:00:00.000Z' }), { goals, now: NOW })).includes('invalid_due_at'));
  // Years 0001-0099 are valid ISO years and must not be remapped to the 1900s.
  assert.equal(reasonsOf(planWorkforceDelegation(request({ dueAt: '0050-01-01T00:00:00.000Z' }), { goals, now: NOW })).includes('invalid_due_at'), false);
  assert.ok(reasonsOf(planWorkforceDelegation(request({ assigneeAgentId: 'wf-not-registered' }), { goals, now: NOW })).includes('assignee_not_registered'));
  assert.equal(bad.ok, false);
  for (const reason of ['invalid_assignment_id', 'invalid_role', 'capabilities_required', 'invalid_due_at']) {
    assert.ok(reasonsOf(bad).includes(reason), reason);
  }
  const selfDependency = planWorkforceDelegation(request({ dependsOn: ['asg-1'] }), { goals, now: NOW });
  assert.ok(reasonsOf(selfDependency).includes('invalid_dependencies'));
  const duplicateCapabilities = planWorkforceDelegation(request({ capabilities: ['read.repository', 'read.repository'] }), { goals, now: NOW });
  assert.ok(reasonsOf(duplicateCapabilities).includes('duplicate_capabilities'));
});

test('paused and revoked agents can neither receive nor claim work, and revocation applies after assignment', () => {
  agent('wf-paused', { lifecycle: 'paused' });
  const toPaused = planWorkforceDelegation(request({ assigneeAgentId: 'wf-paused' }), { goals, now: NOW });
  assert.ok(reasonsOf(toPaused).includes('assignee_paused'));

  agent('wf-claimer');
  const planned = planWorkforceDelegation(request({ assignmentId: 'asg-claim', assigneeAgentId: 'wf-claimer' }), { goals, now: NOW });
  const claimable = assignmentOf(planned);
  assert.deepEqual(admitWorkforceClaim(claimable, 'wf-claimer'), { admitted: true, reason: 'admitted' });
  assert.deepEqual(admitWorkforceClaim(claimable, 'wf-engineer'), { admitted: false, reason: 'not_assignee' });
  pauseAgent('wf-claimer');
  assert.deepEqual(admitWorkforceClaim(claimable, 'wf-claimer'), { admitted: false, reason: 'agent_paused' });
  revokeAgent('wf-claimer');
  assert.deepEqual(admitWorkforceClaim(claimable, 'wf-claimer'), { admitted: false, reason: 'agent_revoked' });
  assert.deepEqual(admitWorkforceClaim(claimable, 'wf-unknown'), { admitted: false, reason: 'not_assignee' });

  // An assignee that has left the control plane cannot claim.
  const orphan = assignmentOf(planWorkforceDelegation(request({ assignmentId: 'asg-orphan', assigneeAgentId: 'wf-engineer' }), { goals, now: NOW }));
  assert.deepEqual(admitWorkforceClaim(orphan, 'wf-engineer', { lookupAgent: () => null }), { admitted: false, reason: 'agent_not_registered' });
});

test('claims wait until every prerequisite assignment has verified evidence', () => {
  const dependent = assignmentOf(planWorkforceDelegation(request({ assignmentId: 'asg-dependent', dependsOn: ['asg-a', 'asg-b'] }), { goals, now: NOW }));
  assert.deepEqual(admitWorkforceClaim(dependent, 'wf-engineer'), { admitted: false, reason: 'dependencies_not_verified' });
  assert.deepEqual(admitWorkforceClaim(dependent, 'wf-engineer', { verifiedAssignmentIds: new Set(['asg-a']) }), { admitted: false, reason: 'dependencies_not_verified' });
  assert.deepEqual(admitWorkforceClaim(dependent, 'wf-engineer', { verifiedAssignmentIds: new Set(['asg-a', 'asg-b']) }), { admitted: true, reason: 'admitted' });
});

test('claim admission re-checks capabilities and tenant scope that were narrowed after assignment', () => {
  agent('wf-narrowed');
  const planned = planWorkforceDelegation(request({ assignmentId: 'asg-narrow', assigneeAgentId: 'wf-narrowed' }), { goals, now: NOW });
  const claimable = assignmentOf(planned);
  agent('wf-narrowed', { capabilities: ['analyze.code'] });
  assert.deepEqual(admitWorkforceClaim(claimable, 'wf-narrowed'), { admitted: false, reason: 'capability_revoked:read.repository' });
  agent('wf-narrowed', { scopes: ['tenant:globex'] });
  assert.deepEqual(admitWorkforceClaim(claimable, 'wf-narrowed'), { admitted: false, reason: 'tenant_scope_revoked' });
});

test('stale leases, stale versions and replayed effects cannot apply a duplicate effect', () => {
  const lease = { leaseOwner: 'worker-a', leaseExpiresAt: '2026-12-16T08:05:00.000Z', version: 7 };
  const applied = new Set(['effect-1']);
  assert.deepEqual(checkWorkforceEffect(lease, { workerId: 'worker-a', observedVersion: 7, effectKey: 'effect-2' }, applied, NOW), { accepted: true, reason: 'accepted' });
  assert.deepEqual(checkWorkforceEffect(lease, { workerId: 'worker-a', observedVersion: 7, effectKey: 'effect-1' }, applied, NOW), { accepted: false, reason: 'duplicate_effect' });
  assert.deepEqual(checkWorkforceEffect(lease, { workerId: 'worker-b', observedVersion: 7, effectKey: 'effect-2' }, applied, NOW), { accepted: false, reason: 'lease_not_held' });
  assert.deepEqual(checkWorkforceEffect(lease, { workerId: 'worker-a', observedVersion: 6, effectKey: 'effect-2' }, applied, NOW), { accepted: false, reason: 'stale_version' });
  assert.deepEqual(checkWorkforceEffect(lease, { workerId: 'worker-a', observedVersion: 7, effectKey: 'effect-2' }, applied, '2026-12-16T08:05:00.000Z'), { accepted: false, reason: 'lease_expired' });
  assert.deepEqual(checkWorkforceEffect({ version: 7 }, { workerId: 'worker-a', observedVersion: 7, effectKey: 'effect-2' }, applied, NOW), { accepted: false, reason: 'lease_not_held' });
  assert.deepEqual(checkWorkforceEffect(lease, { workerId: 'worker-a', observedVersion: 7, effectKey: ' ' }, applied, NOW), { accepted: false, reason: 'invalid_effect_key' });

  // Two workers racing on the same snapshot: only the first effect is accepted once its version advances.
  const winner = checkWorkforceEffect(lease, { workerId: 'worker-a', observedVersion: 7, effectKey: 'race' }, applied, NOW);
  assert.equal(winner.accepted, true);
  applied.add('race');
  const advanced = { ...lease, version: 8 };
  assert.equal(checkWorkforceEffect(advanced, { workerId: 'worker-a', observedVersion: 7, effectKey: 'race' }, applied, NOW).accepted, false);
});

test('scheduling wakes only for due work, backs off within bounds and never wakes idle sessions', () => {
  assert.deepEqual(planWorkforceWake([], NOW), { dueNow: [], nextWakeAt: null, escalate: [], invalid: [] });
  const idle = planWorkforceWake([
    { assignmentId: 'done', dueAt: '2026-12-16T07:00:00.000Z', state: 'completed', consecutiveFailures: 0 },
    { assignmentId: 'stopped', dueAt: '2026-12-16T07:00:00.000Z', state: 'cancelled', consecutiveFailures: 0 },
    { assignmentId: 'held', dueAt: '2026-12-16T07:00:00.000Z', state: 'paused', consecutiveFailures: 0 },
  ], NOW);
  assert.deepEqual(idle, { dueNow: [], nextWakeAt: null, escalate: [], invalid: [] });

  const plan = planWorkforceWake([
    { assignmentId: 'later', dueAt: '2026-12-16T09:00:00.000Z', state: 'pending', consecutiveFailures: 0 },
    { assignmentId: 'due', dueAt: '2026-12-16T07:59:00.000Z', state: 'pending', consecutiveFailures: 0 },
    // One failure at 07:59:50 backs off 30 s, so it is due again at 08:00:20.
    { assignmentId: 'retry', dueAt: '2026-12-16T07:00:00.000Z', state: 'pending', consecutiveFailures: 1, lastFailureAt: '2026-12-16T07:59:50.000Z' },
    { assignmentId: 'exhausted', dueAt: '2026-12-16T07:00:00.000Z', state: 'pending', consecutiveFailures: WORKFORCE_SCHEDULING_DEFAULTS.maxAttempts, lastFailureAt: '2026-12-16T07:00:00.000Z' },
    { assignmentId: 'bad-date', dueAt: 'soon', state: 'pending', consecutiveFailures: 0 },
    { assignmentId: 'bad-failure', dueAt: NOW, state: 'pending', consecutiveFailures: 1 },
  ], NOW);
  assert.deepEqual(plan.dueNow, ['due']);
  assert.equal(plan.nextWakeAt, '2026-12-16T08:00:20.000Z');
  assert.deepEqual(plan.escalate, ['exhausted']);
  assert.deepEqual(plan.invalid.sort(), ['bad-date', 'bad-failure']);

  // Backoff is capped at the maximum interval.
  const capped = planWorkforceWake([
    { assignmentId: 'capped', dueAt: NOW, state: 'pending', consecutiveFailures: 4, lastFailureAt: NOW },
  ], NOW, { ...WORKFORCE_SCHEDULING_DEFAULTS, baseBackoffMs: 3_000_000, maxAttempts: 10 });
  assert.equal(capped.nextWakeAt, new Date(Date.parse(NOW) + WORKFORCE_SCHEDULING_DEFAULTS.maxBackoffMs).toISOString());

  // A full batch leaves remaining due work for an immediate follow-up wake rather than dropping it.
  const many = Array.from({ length: WORKFORCE_SCHEDULING_DEFAULTS.maxBatch + 2 }, (_, index) => ({
    assignmentId: `bulk-${String(index).padStart(2, '0')}`, dueAt: '2026-12-16T07:00:00.000Z', state: 'pending' as const, consecutiveFailures: 0,
  }));
  const batch = planWorkforceWake(many, NOW);
  assert.equal(batch.dueNow.length, WORKFORCE_SCHEDULING_DEFAULTS.maxBatch);
  assert.equal(batch.nextWakeAt, NOW);
  assert.throws(() => planWorkforceWake([], 'not-a-time'), /now/);
  for (const broken of [{ maxBatch: 0 }, { maxAttempts: Number.NaN }, { baseBackoffMs: -1 }, { maxBackoffMs: 1, baseBackoffMs: 10 }, { maxBackoffMs: 2 * 60 * 60_000 }]) {
    assert.throws(() => planWorkforceWake(many, NOW, { ...WORKFORCE_SCHEDULING_DEFAULTS, ...broken }), /invalid workforce scheduling policy/);
  }
});

function assignment(id: string, overrides: Partial<WorkforceAssignment> = {}): WorkforceAssignment {
  return {
    assignmentId: id, tenantId: 'acme', goalId: 'g-child', goalAncestry: ['g-root', 'g-child'], role: 'engineer',
    assigneeAgentId: 'wf-engineer', delegatorId: 'wf-ceo', capabilities: ['read.repository'],
    escalationOwnerId: 'human:founder', accountablePrincipalId: 'human:founder', dependsOn: [],
    grantsPermissions: false, createdAt: NOW, ...overrides,
  };
}

test('workforce projection reports unknown telemetry and spend as unknown and never fabricates completion', () => {
  const missions = new Map<string, WorkforceMissionSnapshot>([
    ['m-done-unverified', { tenantId: 'acme', status: 'completed', verificationState: 'pending-external-evidence' }],
    ['m-verified', { tenantId: 'acme', status: 'completed', verificationState: 'verified' }],
    ['m-running', { tenantId: 'acme', status: 'executing', verificationState: 'not-started', leaseOwner: 'w', leaseExpiresAt: '2026-12-16T08:05:00.000Z' }],
    ['m-expired', { tenantId: 'acme', status: 'executing', verificationState: 'not-started', leaseOwner: 'w', leaseExpiresAt: '2026-12-16T07:00:00.000Z' }],
    ['m-blocked', { tenantId: 'acme', status: 'blocked', verificationState: 'not-started', lastError: 'needs owner approval' }],
    ['m-foreign', { tenantId: 'globex', status: 'blocked', verificationState: 'verified', lastError: 'globex internal detail' }],
  ]);
  const rows = projectWorkforce({
    tenantId: 'acme',
    now: NOW,
    missions,
    observations: new Map([
      ['wf-engineer', { lastHeartbeatAt: '2026-12-16T07:59:00.000Z', reportedSpendUsd: 0 }],
      ['wf-stale', { lastHeartbeatAt: '2026-12-16T06:00:00.000Z' }],
      ['wf-future', { lastHeartbeatAt: '2026-12-16T09:00:00.000Z', reportedSpendUsd: Number.NaN }],
    ]),
    assignments: [
      assignment('a-none'),
      assignment('a-missing', { missionId: 'm-missing' }),
      assignment('a-unverified', { missionId: 'm-done-unverified' }),
      assignment('a-verified', { missionId: 'm-verified' }),
      assignment('a-running', { missionId: 'm-running', assigneeAgentId: 'wf-stale' }),
      assignment('a-expired', { missionId: 'm-expired', assigneeAgentId: 'wf-future' }),
      assignment('a-blocked', { missionId: 'm-blocked', assigneeAgentId: 'wf-never-seen' }),
      assignment('a-foreign', { tenantId: 'globex' }),
      assignment('a-linked-foreign', { missionId: 'm-foreign' }),
    ],
  });
  const byId = new Map(rows.map(row => [row.assignmentId, row]));
  assert.equal(byId.has('a-foreign'), false, 'other tenants are never projected');
  assert.equal(byId.get('a-linked-foreign')?.work, 'unknown', 'a mission from another tenant is not projected');
  assert.equal(byId.get('a-linked-foreign')?.blockedReason, null);
  assert.equal(byId.get('a-none')?.work, 'not-started');
  assert.equal(byId.get('a-missing')?.work, 'unknown');
  assert.equal(byId.get('a-unverified')?.work, 'completed-unverified');
  assert.equal(byId.get('a-unverified')?.verified, false);
  assert.equal(byId.get('a-verified')?.work, 'verified');
  assert.equal(byId.get('a-verified')?.verified, true);
  assert.equal(byId.get('a-running')?.work, 'running');
  assert.equal(byId.get('a-expired')?.work, 'lease-expired');
  assert.equal(byId.get('a-blocked')?.work, 'blocked');
  assert.equal(byId.get('a-blocked')?.blockedReason, 'needs owner approval');

  assert.deepEqual(byId.get('a-none')?.heartbeat, { state: 'fresh', lastSeenAt: '2026-12-16T07:59:00.000Z' });
  assert.deepEqual(byId.get('a-running')?.heartbeat, { state: 'stale', lastSeenAt: '2026-12-16T06:00:00.000Z' });
  assert.deepEqual(byId.get('a-expired')?.heartbeat, { state: 'unknown', lastSeenAt: null });
  assert.deepEqual(byId.get('a-blocked')?.heartbeat, { state: 'unknown', lastSeenAt: null });
  assert.equal(byId.get('a-blocked')?.agentLifecycle, 'unknown');

  assert.deepEqual(byId.get('a-none')?.spend, { state: 'reported', usd: 0, source: 'agent-reported' });
  assert.deepEqual(byId.get('a-running')?.spend, { state: 'unknown' });
  assert.deepEqual(byId.get('a-expired')?.spend, { state: 'unknown' });
  assert.equal(byId.get('a-none')?.escalationOwnerId, 'human:founder');
});

test('projection flags work held by an agent that is no longer active', () => {
  agent('wf-revoked-holder');
  revokeAgent('wf-revoked-holder');
  const [row] = projectWorkforce({
    tenantId: 'acme', now: NOW, observations: new Map(),
    missions: new Map<string, WorkforceMissionSnapshot>([['m-held', { tenantId: 'acme', status: 'executing', verificationState: 'not-started', leaseOwner: 'w', leaseExpiresAt: '2026-12-16T08:05:00.000Z' }]]),
    assignments: [assignment('a-held', { missionId: 'm-held', assigneeAgentId: 'wf-revoked-holder' })],
  });
  assert.equal(row.agentLifecycle, 'revoked');
  assert.equal(row.blockedReason, 'agent_revoked');
});
