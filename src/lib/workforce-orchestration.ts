/**
 * Workforce orchestration contracts (issue #1033).
 *
 * Native GLORIFIER implementations of the useful workforce patterns reviewed in
 * paperclipai/paperclip (see docs/architecture/paperclip-capability-adoption.md):
 * goal ancestry, role delegation, claim admission, effect fencing, due-work
 * scheduling and an evidence-backed workforce projection.
 *
 * These are pure, deterministic checks over the existing authorities:
 * - the agent control plane (identity, lifecycle, capabilities, data scopes);
 * - the Autopilot mission ledger (status, leases, versions, verification).
 * They never grant a permission, never call a provider and never persist state.
 * Organizational rank, titles and roles are descriptive only.
 */
import { getAgent, type AgentIdentity, type AgentLifecycle } from './governance/agent-control-plane';
import type { AutopilotMission } from './autopilot-mission-control';

export const MAX_WORKFORCE_GOAL_DEPTH = 8;
export const MAX_WORKFORCE_CAPABILITIES = 32;
export const MAX_WORKFORCE_DEPENDENCIES = 16;
const MAX_ID_CHARS = 128;
const MAX_ROLE_CHARS = 64;

export type WorkforcePrincipal = { kind: 'human' | 'agent'; id: string };
export type AgentLookup = (agentId: string) => AgentIdentity | null;

export interface WorkforceGoal {
  goalId: string;
  tenantId: string;
  title: string;
  parentGoalId?: string;
  /** The human who is accountable for the goal. Never an agent. */
  accountablePrincipalId: string;
}

export interface WorkforceDelegationRequest {
  assignmentId: string;
  tenantId: string;
  goalId: string;
  role: string;
  assigneeAgentId: string;
  delegator: WorkforcePrincipal;
  capabilities: string[];
  escalationOwner: WorkforcePrincipal;
  missionId?: string;
  dependsOn?: string[];
  dueAt?: string;
  /** Accepted for display only. Rank is never consulted for authorization. */
  rank?: unknown;
}

export interface WorkforceAssignment {
  assignmentId: string;
  tenantId: string;
  goalId: string;
  goalAncestry: string[];
  role: string;
  assigneeAgentId: string;
  delegatorId: string;
  capabilities: string[];
  escalationOwnerId: string;
  accountablePrincipalId: string;
  missionId?: string;
  dependsOn: string[];
  dueAt?: string;
  /** An assignment is a work record, not an authorization grant. */
  grantsPermissions: false;
  createdAt: string;
}

const tenantScope = (tenantId: string) => `tenant:${tenantId}`;

function isExactId(value: unknown, max = MAX_ID_CHARS): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim();
}

const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Strict ISO-8601 timestamp: impossible calendar dates are rejected rather than normalized by Date.parse. */
function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  // setUTCFullYear keeps years 0-99 as written; Date.UTC would map them to 1900-1999.
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  return calendar.getUTCFullYear() === year && calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === day &&
    hour <= 23 && minute <= 59 && second <= 59;
}

function requireNow(now: string): number {
  if (!isTimestamp(now)) throw new Error('now must be an ISO-8601 timestamp');
  return Date.parse(now);
}

export function resolveGoalAncestry(
  goals: readonly WorkforceGoal[],
  goalId: string,
  tenantId: string,
  lookupAgent: AgentLookup = getAgent,
): { ok: true; ancestry: string[]; accountablePrincipalId: string } | { ok: false; reason: string } {
  const byId = new Map(goals.map(goal => [goal.goalId, goal]));
  const chain: WorkforceGoal[] = [];
  const seen = new Set<string>();
  let current = byId.get(goalId);
  if (!current) return { ok: false, reason: 'goal_not_found' };
  while (current) {
    if (seen.has(current.goalId)) return { ok: false, reason: 'goal_cycle' };
    if (current.tenantId !== tenantId) return { ok: false, reason: 'goal_tenant_mismatch' };
    if (!isExactId(current.accountablePrincipalId)) return { ok: false, reason: 'goal_accountable_principal_missing' };
    // Accountability belongs to a human; a registered agent identity cannot hold it.
    if (lookupAgent(current.accountablePrincipalId) !== null) return { ok: false, reason: 'goal_accountable_principal_not_human' };
    seen.add(current.goalId);
    chain.push(current);
    if (chain.length > MAX_WORKFORCE_GOAL_DEPTH) return { ok: false, reason: 'goal_depth_exceeded' };
    if (current.parentGoalId === undefined) break;
    const parent = byId.get(current.parentGoalId);
    if (!parent) return { ok: false, reason: 'goal_not_found' };
    current = parent;
  }
  return { ok: true, ancestry: chain.map(goal => goal.goalId).reverse(), accountablePrincipalId: chain[0].accountablePrincipalId };
}

/** A principal claiming to be human must not be a registered agent identity. */
function isHumanPrincipal(principal: WorkforcePrincipal, lookupAgent: AgentLookup): boolean {
  return principal?.kind === 'human' && isExactId(principal.id) && lookupAgent(principal.id) === null;
}

export function planWorkforceDelegation(
  request: WorkforceDelegationRequest,
  options: { goals: readonly WorkforceGoal[]; now: string; lookupAgent?: AgentLookup },
): { ok: true; assignment: WorkforceAssignment } | { ok: false; reasons: string[] } {
  const lookupAgent = options.lookupAgent ?? getAgent;
  const createdAt = new Date(requireNow(options.now)).toISOString();
  const reasons: string[] = [];

  if (!isExactId(request.assignmentId)) reasons.push('invalid_assignment_id');
  if (!isExactId(request.tenantId)) reasons.push('invalid_tenant_id');
  if (!isExactId(request.role, MAX_ROLE_CHARS)) reasons.push('invalid_role');
  if (request.missionId !== undefined && !isExactId(request.missionId)) reasons.push('invalid_mission_id');
  if (request.dueAt !== undefined && !isTimestamp(request.dueAt)) reasons.push('invalid_due_at');

  const dependsOn = request.dependsOn ?? [];
  if (!Array.isArray(dependsOn) || dependsOn.length > MAX_WORKFORCE_DEPENDENCIES ||
      dependsOn.some(id => !isExactId(id) || id === request.assignmentId) ||
      new Set(dependsOn).size !== dependsOn.length) {
    reasons.push('invalid_dependencies');
  }

  const capabilities = Array.isArray(request.capabilities) ? request.capabilities : [];
  if (capabilities.length === 0) reasons.push('capabilities_required');
  if (capabilities.length > MAX_WORKFORCE_CAPABILITIES || capabilities.some(capability => !isExactId(capability))) {
    reasons.push('invalid_capabilities');
  }
  if (new Set(capabilities).size !== capabilities.length) reasons.push('duplicate_capabilities');

  const goal = resolveGoalAncestry(options.goals, request.goalId, request.tenantId, lookupAgent);
  if ('reason' in goal) reasons.push(goal.reason);

  if (!isHumanPrincipal(request.escalationOwner, lookupAgent)) reasons.push('escalation_owner_must_be_human');

  const assignee = isExactId(request.assigneeAgentId) ? lookupAgent(request.assigneeAgentId) : null;
  if (!assignee) {
    reasons.push('assignee_not_registered');
  } else {
    if (assignee.lifecycle !== 'active') reasons.push(`assignee_${assignee.lifecycle}`);
    if (!assignee.allowedDataScopes.includes(tenantScope(request.tenantId))) reasons.push('assignee_tenant_scope_denied');
    for (const capability of capabilities) {
      if (!assignee.capabilities.includes(capability)) reasons.push(`capability_not_held_by_assignee:${capability}`);
    }
  }

  const delegator = request.delegator;
  if (!delegator || !isExactId(delegator.id) || (delegator.kind !== 'human' && delegator.kind !== 'agent')) {
    reasons.push('invalid_delegator');
  } else if (delegator.kind === 'human') {
    if (lookupAgent(delegator.id) !== null) reasons.push('delegator_identity_conflict');
  } else {
    const delegatingAgent = lookupAgent(delegator.id);
    if (!delegatingAgent) {
      reasons.push('delegator_not_registered');
    } else {
      if (delegatingAgent.lifecycle !== 'active') reasons.push(`delegator_${delegatingAgent.lifecycle}`);
      if (!delegatingAgent.allowedDataScopes.includes(tenantScope(request.tenantId))) reasons.push('delegator_tenant_scope_denied');
      // Delegation can only narrow authority: an agent cannot hand out what it does not itself hold.
      for (const capability of capabilities) {
        if (!delegatingAgent.capabilities.includes(capability)) reasons.push(`delegator_lacks_capability:${capability}`);
      }
    }
  }

  if (reasons.length > 0 || !('ancestry' in goal) || !delegator) return { ok: false, reasons: [...new Set(reasons)] };
  const assignment: WorkforceAssignment = {
    assignmentId: request.assignmentId,
    tenantId: request.tenantId,
    goalId: request.goalId,
    goalAncestry: Object.freeze([...goal.ancestry]) as string[],
    role: request.role,
    assigneeAgentId: request.assigneeAgentId,
    delegatorId: delegator.id,
    capabilities: Object.freeze([...capabilities]) as string[],
    escalationOwnerId: request.escalationOwner.id,
    accountablePrincipalId: goal.accountablePrincipalId,
    ...(request.missionId !== undefined ? { missionId: request.missionId } : {}),
    dependsOn: Object.freeze([...dependsOn]) as string[],
    ...(request.dueAt !== undefined ? { dueAt: new Date(Date.parse(request.dueAt)).toISOString() } : {}),
    grantsPermissions: false,
    createdAt,
  };
  return { ok: true, assignment: Object.freeze(assignment) };
}

/**
 * Re-check, at claim time, that the agent may still hold this work. Lifecycle,
 * tenant scope and capabilities are read from the control plane now, so a pause,
 * revocation or narrowing after assignment takes effect immediately.
 */
export function admitWorkforceClaim(
  assignment: WorkforceAssignment,
  agentId: string,
  options: {
    /** Assignments whose work is completed with verified evidence. Required when the assignment has dependencies. */
    verifiedAssignmentIds?: ReadonlySet<string>;
    lookupAgent?: AgentLookup;
  } = {},
): { admitted: boolean; reason: string } {
  const lookupAgent = options.lookupAgent ?? getAgent;
  if (agentId !== assignment.assigneeAgentId) return { admitted: false, reason: 'not_assignee' };
  const agent = lookupAgent(agentId);
  if (!agent) return { admitted: false, reason: 'agent_not_registered' };
  if (agent.lifecycle !== 'active') return { admitted: false, reason: `agent_${agent.lifecycle}` };
  if (!agent.allowedDataScopes.includes(tenantScope(assignment.tenantId))) return { admitted: false, reason: 'tenant_scope_revoked' };
  const missing = assignment.capabilities.find(capability => !agent.capabilities.includes(capability));
  if (missing) return { admitted: false, reason: `capability_revoked:${missing}` };
  // Prerequisites must be verified, not merely reported complete; unknown state fails closed.
  const verified = options.verifiedAssignmentIds;
  if (assignment.dependsOn.some(dependency => !verified?.has(dependency))) {
    return { admitted: false, reason: 'dependencies_not_verified' };
  }
  return { admitted: true, reason: 'admitted' };
}

export interface WorkforceLeaseState {
  leaseOwner?: string;
  leaseExpiresAt?: string;
  version: number;
}

/**
 * Fencing check before an effect is applied: the worker must hold an unexpired
 * lease on the exact version it observed, and the effect key must not already
 * be recorded. A stale lease or a replay cannot produce a duplicate effect.
 *
 * This is a pure predicate over one consistent snapshot. It is only a fence when
 * the caller evaluates it inside the ledger's own compare-and-set (for example the
 * mission store's version-checked save, or one database transaction) that also
 * records the effect key; on its own it does not serialize concurrent callers.
 */
export function checkWorkforceEffect(
  lease: WorkforceLeaseState,
  attempt: { workerId: string; observedVersion: number; effectKey: string },
  appliedEffectKeys: ReadonlySet<string>,
  now: string,
): { accepted: boolean; reason: string } {
  const currentTime = requireNow(now);
  if (!isExactId(attempt.effectKey, 256)) return { accepted: false, reason: 'invalid_effect_key' };
  if (!lease.leaseOwner || lease.leaseOwner !== attempt.workerId) return { accepted: false, reason: 'lease_not_held' };
  if (!isTimestamp(lease.leaseExpiresAt) || Date.parse(lease.leaseExpiresAt) <= currentTime) {
    return { accepted: false, reason: 'lease_expired' };
  }
  if (!Number.isSafeInteger(lease.version) || attempt.observedVersion !== lease.version) {
    return { accepted: false, reason: 'stale_version' };
  }
  if (appliedEffectKeys.has(attempt.effectKey)) return { accepted: false, reason: 'duplicate_effect' };
  return { accepted: true, reason: 'accepted' };
}

export interface WorkforceDueItem {
  assignmentId: string;
  dueAt: string;
  state: 'pending' | 'paused' | 'cancelled' | 'completed';
  consecutiveFailures: number;
  lastFailureAt?: string;
}

export interface WorkforceSchedulingPolicy {
  baseBackoffMs: number;
  maxBackoffMs: number;
  maxAttempts: number;
  maxBatch: number;
}

/** Absolute backoff ceiling: no policy may wait longer than one hour between retries. */
export const WORKFORCE_MAX_BACKOFF_CEILING_MS = 60 * 60_000;

export const WORKFORCE_SCHEDULING_DEFAULTS: Readonly<WorkforceSchedulingPolicy> = Object.freeze({
  baseBackoffMs: 30_000,
  maxBackoffMs: WORKFORCE_MAX_BACKOFF_CEILING_MS,
  maxAttempts: 5,
  maxBatch: 16,
});

/**
 * Event/due-work scheduling. Returns only work that is due now and the next
 * time anything becomes due. With no pending work the next wake is null: no
 * session is woken (and no inference spent) merely to stay warm.
 */
export function planWorkforceWake(
  items: readonly WorkforceDueItem[],
  now: string,
  policy: WorkforceSchedulingPolicy = WORKFORCE_SCHEDULING_DEFAULTS,
): { dueNow: string[]; nextWakeAt: string | null; escalate: string[]; invalid: string[] } {
  const currentTime = requireNow(now);
  if (!Number.isFinite(policy.baseBackoffMs) || policy.baseBackoffMs < 0 ||
      !Number.isFinite(policy.maxBackoffMs) || policy.maxBackoffMs < policy.baseBackoffMs ||
      policy.maxBackoffMs > WORKFORCE_MAX_BACKOFF_CEILING_MS ||
      !Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1 ||
      !Number.isSafeInteger(policy.maxBatch) || policy.maxBatch < 1) {
    throw new Error('invalid workforce scheduling policy');
  }
  const due: Array<{ id: string; at: number }> = [];
  const escalate: string[] = [];
  const invalid: string[] = [];
  let nextWake: number | null = null;

  for (const item of items) {
    if (item.state !== 'pending') continue;
    const failures = item.consecutiveFailures;
    if (!isTimestamp(item.dueAt) || !Number.isSafeInteger(failures) || failures < 0 ||
        (failures > 0 && !isTimestamp(item.lastFailureAt))) {
      invalid.push(item.assignmentId);
      continue;
    }
    if (failures >= policy.maxAttempts) {
      escalate.push(item.assignmentId);
      continue;
    }
    let effective = Date.parse(item.dueAt);
    if (failures > 0) {
      const backoff = Math.min(policy.baseBackoffMs * 2 ** (failures - 1), policy.maxBackoffMs);
      effective = Math.max(effective, Date.parse(item.lastFailureAt as string) + backoff);
    }
    if (effective <= currentTime) {
      due.push({ id: item.assignmentId, at: effective });
    } else if (nextWake === null || effective < nextWake) {
      nextWake = effective;
    }
  }

  due.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const dueNow = due.slice(0, policy.maxBatch).map(entry => entry.id);
  if (due.length > policy.maxBatch) nextWake = currentTime;
  return { dueNow, nextWakeAt: nextWake === null ? null : new Date(nextWake).toISOString(), escalate, invalid };
}

export type WorkforceMissionSnapshot = Pick<AutopilotMission, 'status' | 'verificationState'> &
  Partial<Pick<AutopilotMission, 'leaseOwner' | 'leaseExpiresAt' | 'lastError'>> & {
    /** Tenant that owns the mission. A snapshot from another tenant is never projected. */
    tenantId: string;
  };

export interface WorkforceObservation {
  lastHeartbeatAt?: string;
  reportedSpendUsd?: number;
}

export type WorkforceWorkState =
  | 'not-started' | 'queued' | 'running' | 'lease-expired' | 'blocked' | 'failed' | 'cancelled'
  | 'reconciliation-required' | 'completed-unverified' | 'verified' | 'unknown';

export interface WorkforceProjectionRow {
  assignmentId: string;
  goalAncestry: string[];
  role: string;
  assigneeAgentId: string;
  agentLifecycle: AgentLifecycle | 'unknown';
  escalationOwnerId: string;
  accountablePrincipalId: string;
  work: WorkforceWorkState;
  verified: boolean;
  blockedReason: string | null;
  heartbeat: { state: 'fresh' | 'stale' | 'unknown'; lastSeenAt: string | null };
  spend: { state: 'unknown' } | { state: 'reported'; usd: number; source: 'agent-reported' };
}

function projectWork(mission: WorkforceMissionSnapshot | undefined, currentTime: number): WorkforceWorkState {
  if (!mission) return 'unknown';
  switch (mission.status) {
    case 'queued': return 'queued';
    case 'planning':
    case 'executing':
      return mission.leaseOwner && isTimestamp(mission.leaseExpiresAt) && Date.parse(mission.leaseExpiresAt) > currentTime
        ? 'running' : 'lease-expired';
    case 'blocked': return 'blocked';
    case 'failed': return 'failed';
    case 'cancelled': return 'cancelled';
    case 'reconciliation-required': return 'reconciliation-required';
    case 'completed': return mission.verificationState === 'verified' ? 'verified' : 'completed-unverified';
    default: return 'unknown';
  }
}

/**
 * Read-only workforce view for one tenant, sourced from the mission ledger,
 * the control plane and recorded observations. Missing telemetry is reported
 * as unknown (never zero or healthy) and nothing is shown as complete without
 * verified mission evidence.
 */
export function projectWorkforce(input: {
  tenantId: string;
  now: string;
  assignments: readonly WorkforceAssignment[];
  missions: ReadonlyMap<string, WorkforceMissionSnapshot>;
  observations: ReadonlyMap<string, WorkforceObservation>;
  heartbeatStaleMs?: number;
  lookupAgent?: AgentLookup;
}): WorkforceProjectionRow[] {
  const currentTime = requireNow(input.now);
  const staleMs = input.heartbeatStaleMs ?? 15 * 60_000;
  const lookupAgent = input.lookupAgent ?? getAgent;

  return input.assignments
    .filter(assignment => assignment.tenantId === input.tenantId)
    .map((assignment) => {
      const agent = lookupAgent(assignment.assigneeAgentId);
      const observation = input.observations.get(assignment.assigneeAgentId);
      const candidate = assignment.missionId === undefined ? undefined : input.missions.get(assignment.missionId);
      // A mission that belongs to another tenant is treated as unknown; its status and errors are not shown.
      const mission = candidate?.tenantId === input.tenantId ? candidate : undefined;
      const work = assignment.missionId === undefined ? 'not-started' : projectWork(mission, currentTime);

      const seen = observation?.lastHeartbeatAt;
      let heartbeat: WorkforceProjectionRow['heartbeat'] = { state: 'unknown', lastSeenAt: null };
      // A heartbeat from the future is not trusted as evidence of liveness.
      if (isTimestamp(seen) && Date.parse(seen) <= currentTime) {
        heartbeat = { state: currentTime - Date.parse(seen) <= staleMs ? 'fresh' : 'stale', lastSeenAt: seen };
      }

      const usd = observation?.reportedSpendUsd;
      const spend: WorkforceProjectionRow['spend'] = typeof usd === 'number' && Number.isFinite(usd) && usd >= 0
        ? { state: 'reported', usd, source: 'agent-reported' }
        : { state: 'unknown' };

      const lifecycle = agent?.lifecycle ?? 'unknown';
      let blockedReason: string | null = null;
      if (work === 'blocked') blockedReason = mission?.lastError?.trim() || 'blocked';
      if (agent && lifecycle !== 'active' && !['verified', 'completed-unverified', 'cancelled', 'failed'].includes(work)) {
        blockedReason = `agent_${lifecycle}`;
      }

      return {
        assignmentId: assignment.assignmentId,
        goalAncestry: [...assignment.goalAncestry],
        role: assignment.role,
        assigneeAgentId: assignment.assigneeAgentId,
        agentLifecycle: lifecycle,
        escalationOwnerId: assignment.escalationOwnerId,
        accountablePrincipalId: assignment.accountablePrincipalId,
        work,
        verified: work === 'verified',
        blockedReason,
        heartbeat,
        spend,
      };
    });
}
