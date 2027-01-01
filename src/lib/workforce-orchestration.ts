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
  /** Older assignments did not record the principal kind. */
  delegatorKind?: WorkforcePrincipal['kind'];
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

/** Reject ASCII controls and unpaired UTF-16 surrogates without rejecting valid astral characters. */
const isSafeIdentifierCharacter = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return code >= 0x20 && code !== 0x7f && (code < 0xd800 || code > 0xdfff);
};

const isExactId = (value: unknown, max = MAX_ID_CHARS): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim() &&
  Array.from(value).every(isSafeIdentifierCharacter);

const validDependencies = (ids: string[], assignmentId: string): boolean =>
  Array.isArray(ids) && ids.length <= MAX_WORKFORCE_DEPENDENCIES &&
  [...ids].every(id => isExactId(id) && id !== assignmentId) && new Set(ids).size === ids.length;

const hasTenantScope = (agent: AgentIdentity, scope: string): boolean =>
  Array.isArray(agent.allowedDataScopes) && agent.allowedDataScopes.includes(scope);

const holds = (agent: AgentIdentity, capability: string): boolean =>
  Array.isArray(agent.capabilities) && agent.capabilities.includes(capability);

const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const isCalendarTimestamp = (match: RegExpExecArray): boolean => {
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  // setUTCFullYear keeps years 0-99 as written; Date.UTC would map them to 1900-1999.
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  return calendar.getUTCFullYear() === year && calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === day &&
    hour <= 23 && minute <= 59 && second <= 59;
};

/** Strict ISO-8601 timestamp: impossible calendar dates are rejected rather than normalized by Date.parse. */
const isTimestamp = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 35) return false;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  // The normalized UTC year must also be representable by this wire format.
  const utcYear = new Date(value).getUTCFullYear();
  return utcYear >= 0 && utcYear <= 9999 && isCalendarTimestamp(match);
};

// Date.parse truncates the last six digits accepted by ISO_TIMESTAMP. Keep
// them when comparing leases, scheduling and deciding whether a heartbeat is in the future.
const NS_PER_MS = 1_000_000n;
const instant = (value: string): bigint => {
  const remainder = /\.\d{3}(\d+)/.exec(value)?.[1] ?? '';
  return BigInt(Date.parse(value)) * NS_PER_MS + BigInt(remainder.padEnd(6, '0'));
};

const timestamp = (value: bigint): string => {
  // Modulo, including for instants before the Unix epoch.
  const remainder = ((value % NS_PER_MS) + NS_PER_MS) % NS_PER_MS;
  const iso = new Date(Number((value - remainder) / NS_PER_MS)).toISOString();
  return remainder ? `${iso.slice(0, -1)}${String(remainder).padStart(6, '0')}Z` : iso;
};

const requireNow = (now: string): bigint => {
  if (!isTimestamp(now)) throw new Error('now must be an ISO-8601 timestamp');
  return instant(now);
};

export function resolveGoalAncestry(
  goals: readonly WorkforceGoal[],
  goalId: string,
  tenantId: string,
  lookupAgent: AgentLookup = getAgent,
): { ok: true; ancestry: string[]; accountablePrincipalId: string } | { ok: false; reason: string } {
  if (!isExactId(tenantId)) return { ok: false, reason: 'invalid_tenant_id' };
  // A foreign ID must not shadow a local goal. Refuse duplicates only on the
  // requested path, independently of the order of the supplied snapshot.
  const byId = new Map<string, WorkforceGoal | null>();
  for (const goal of goals) {
    if (goal.tenantId === tenantId) byId.set(goal.goalId, byId.has(goal.goalId) ? null : goal);
  }
  const chain: WorkforceGoal[] = [];
  const seen = new Set<string>();
  let id = goalId;
  for (;;) {
    if (!isExactId(id)) return { ok: false, reason: 'invalid_goal_id' };
    if (seen.has(id)) return { ok: false, reason: 'goal_cycle' };
    const current = byId.get(id);
    if (current === null) return { ok: false, reason: 'ambiguous_goal' };
    if (!current) return { ok: false, reason: goals.some(goal => goal.goalId === id) ? 'goal_tenant_mismatch' : 'goal_not_found' };
    if (!isExactId(current.accountablePrincipalId)) return { ok: false, reason: 'goal_accountable_principal_missing' };
    // Accountability belongs to a human; a registered agent identity cannot hold it.
    if (lookupAgent(current.accountablePrincipalId) !== null) return { ok: false, reason: 'goal_accountable_principal_not_human' };
    seen.add(current.goalId);
    chain.push(current);
    if (chain.length > MAX_WORKFORCE_GOAL_DEPTH) return { ok: false, reason: 'goal_depth_exceeded' };
    if (current.parentGoalId === undefined) break;
    id = current.parentGoalId;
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
  const createdAt = timestamp(requireNow(options.now));
  const reasons: string[] = [];

  if (!isExactId(request.assignmentId)) reasons.push('invalid_assignment_id');
  if (!isExactId(request.tenantId)) reasons.push('invalid_tenant_id');
  if (!isExactId(request.role, MAX_ROLE_CHARS)) reasons.push('invalid_role');
  if (request.missionId !== undefined && !isExactId(request.missionId)) reasons.push('invalid_mission_id');
  if (request.dueAt !== undefined && !isTimestamp(request.dueAt)) reasons.push('invalid_due_at');

  const dependsOn = request.dependsOn ?? [];
  if (!validDependencies(dependsOn, request.assignmentId)) reasons.push('invalid_dependencies');

  const capabilities = Array.isArray(request.capabilities) ? request.capabilities.slice(0, MAX_WORKFORCE_CAPABILITIES + 1) : [];
  if (capabilities.length === 0) reasons.push('capabilities_required');
  if (capabilities.length > MAX_WORKFORCE_CAPABILITIES || [...capabilities].some(capability => !isExactId(capability))) {
    reasons.push('invalid_capabilities');
  }
  if (new Set(capabilities).size !== capabilities.length) reasons.push('duplicate_capabilities');

  const goal = resolveGoalAncestry(options.goals, request.goalId, request.tenantId, lookupAgent);
  if ('reason' in goal) reasons.push(goal.reason);

  if (!isHumanPrincipal(request.escalationOwner, lookupAgent)) reasons.push('escalation_owner_must_be_human');

  const assignee = isExactId(request.assigneeAgentId) ? lookupAgent(request.assigneeAgentId) : null;
  if (!assignee) {
    reasons.push('assignee_not_registered');
  } else if (assignee.agentId !== request.assigneeAgentId) {
    reasons.push('assignee_identity_mismatch');
  } else if (!hasTenantScope(assignee, tenantScope(request.tenantId))) {
    reasons.push('assignee_tenant_scope_denied');
  } else {
    if (assignee.lifecycle !== 'active') reasons.push(`assignee_${assignee.lifecycle}`);
    for (const capability of capabilities) {
      if (!holds(assignee, capability)) reasons.push(`capability_not_held_by_assignee:${capability}`);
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
    } else if (delegatingAgent.agentId !== delegator.id) {
      reasons.push('delegator_identity_mismatch');
    } else if (!hasTenantScope(delegatingAgent, tenantScope(request.tenantId))) {
      reasons.push('delegator_tenant_scope_denied');
    } else {
      if (delegatingAgent.lifecycle !== 'active') reasons.push(`delegator_${delegatingAgent.lifecycle}`);
      // Delegation can only narrow authority: an agent cannot hand out what it does not itself hold.
      for (const capability of capabilities) {
        if (!holds(delegatingAgent, capability)) reasons.push(`delegator_lacks_capability:${capability}`);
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
    delegatorKind: delegator.kind,
    capabilities: Object.freeze([...capabilities]) as string[],
    escalationOwnerId: request.escalationOwner.id,
    accountablePrincipalId: goal.accountablePrincipalId,
    ...(request.missionId !== undefined ? { missionId: request.missionId } : {}),
    dependsOn: Object.freeze([...dependsOn]) as string[],
    ...(request.dueAt !== undefined ? { dueAt: timestamp(instant(request.dueAt)) } : {}),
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
    /** Only assignments from this tenant completed with verified evidence. Required for dependencies. */
    verifiedAssignmentIds?: ReadonlySet<string>;
    /** For older records only. Resolve from an authenticated tenant ledger,
     * never from a caller-supplied principal label. Null refuses the claim. */
    resolveLegacyDelegatorKind?: (tenantId: string, assignmentId: string, delegatorId: string) => WorkforcePrincipal['kind'] | null;
    lookupAgent?: AgentLookup;
  } = {},
): { admitted: boolean; reason: string } {
  const lookupAgent = options.lookupAgent ?? getAgent;
  if (agentId !== assignment.assigneeAgentId) return { admitted: false, reason: 'not_assignee' };
  // A deserialized assignment lacks the planner's frozen arrays.
  const { capabilities, dependsOn, delegatorId, delegatorKind } = assignment;
  if (assignment.grantsPermissions !== false || !isExactId(agentId) || !isExactId(assignment.tenantId) ||
      !isExactId(assignment.assignmentId) || !isExactId(delegatorId) ||
      (assignment.missionId !== undefined && !isExactId(assignment.missionId)) ||
      (delegatorKind !== undefined && delegatorKind !== 'agent' && delegatorKind !== 'human') ||
      !Array.isArray(capabilities) || !capabilities.length || capabilities.length > MAX_WORKFORCE_CAPABILITIES ||
      [...capabilities].some(id => !isExactId(id)) || new Set(capabilities).size !== capabilities.length ||
      !validDependencies(dependsOn, assignment.assignmentId)) {
    return { admitted: false, reason: 'invalid_assignment' };
  }
  const agent = lookupAgent(agentId);
  if (!agent) return { admitted: false, reason: 'agent_not_registered' };
  if (agent.agentId !== agentId) return { admitted: false, reason: 'agent_identity_mismatch' };
  const scope = tenantScope(assignment.tenantId);
  if (!hasTenantScope(agent, scope)) return { admitted: false, reason: 'tenant_scope_revoked' };
  if (agent.lifecycle !== 'active') return { admitted: false, reason: `agent_${agent.lifecycle}` };
  const missing = capabilities.find(capability => !holds(agent, capability));
  if (missing) return { admitted: false, reason: `capability_revoked:${missing}` };
  const source = lookupAgent(delegatorId);
  // A missing agent may have left the registry. Its absence cannot identify
  // a human. Existing legacy agents still undergo the full current checks.
  const kind = delegatorKind ?? (options.resolveLegacyDelegatorKind
    ? options.resolveLegacyDelegatorKind(assignment.tenantId, assignment.assignmentId, delegatorId)
    : source ? 'agent' : null);
  const validSource = source
    ? kind === 'agent' && source.agentId === delegatorId && hasTenantScope(source, scope) &&
      source.lifecycle === 'active' && capabilities.every(capability => holds(source, capability))
    : source === null && kind === 'human';
  if (!validSource || !isHumanPrincipal({ kind: 'human', id: assignment.accountablePrincipalId }, lookupAgent) ||
      !isHumanPrincipal({ kind: 'human', id: assignment.escalationOwnerId }, lookupAgent)) {
    return { admitted: false, reason: 'delegation_no_longer_valid' };
  }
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
  if (!isExactId(lease.leaseOwner, 256) || lease.leaseOwner !== attempt.workerId) return { accepted: false, reason: 'lease_not_held' };
  if (!isTimestamp(lease.leaseExpiresAt) || instant(lease.leaseExpiresAt) <= currentTime) {
    return { accepted: false, reason: 'lease_expired' };
  }
  if (!Number.isSafeInteger(lease.version) || lease.version < 1 || attempt.observedVersion !== lease.version) {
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
  const due: Array<{ id: string; at: bigint }> = [];
  const escalate: string[] = [];
  const invalid: string[] = [];
  let nextWake: bigint | null = null;
  const counts = new Map<string, number>();
  for (const { assignmentId } of items) counts.set(assignmentId, (counts.get(assignmentId) ?? 0) + 1);
  for (const item of items) {
    if (item.state !== 'pending') continue;
    if (counts.get(item.assignmentId) !== 1) {
      if (counts.delete(item.assignmentId)) invalid.push(item.assignmentId);
      continue;
    }
    const failures = item.consecutiveFailures;
    if (!isExactId(item.assignmentId) || !isTimestamp(item.dueAt) || !Number.isSafeInteger(failures) || failures < 0 ||
        (failures > 0 && !isTimestamp(item.lastFailureAt))) {
      invalid.push(item.assignmentId);
      continue;
    }
    if (failures >= policy.maxAttempts) {
      escalate.push(item.assignmentId);
      continue;
    }
    let effective = instant(item.dueAt);
    if (failures > 0) {
      // Avoid 0 * Infinity for long failure histories with zero backoff.
      const backoff = policy.baseBackoffMs === 0 ? 0 : Math.min(policy.baseBackoffMs * 2 ** (failures - 1), policy.maxBackoffMs);
      const retry = instant(item.lastFailureAt as string) + BigInt(Math.ceil(backoff * 1_000_000));
      if (retry > effective) effective = retry;
      if (!isTimestamp(timestamp(effective))) {
        invalid.push(item.assignmentId);
        continue;
      }
    }
    if (effective <= currentTime) {
      due.push({ id: item.assignmentId, at: effective });
    } else if (nextWake === null || effective < nextWake) {
      nextWake = effective;
    }
  }

  due.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) || a.id.localeCompare(b.id));
  const dueNow = due.slice(0, policy.maxBatch).map(entry => entry.id);
  if (due.length > policy.maxBatch) nextWake = currentTime;
  return { dueNow, nextWakeAt: nextWake === null ? null : timestamp(nextWake), escalate, invalid };
}

export type WorkforceMissionSnapshot = Pick<AutopilotMission, 'status' | 'verificationState'> &
  Partial<Pick<AutopilotMission, 'id' | 'leaseOwner' | 'leaseExpiresAt' | 'lastError'>> & {
    /** Tenant that owns the mission. A snapshot from another tenant is never projected. */
    tenantId: string;
  };

export interface WorkforceObservation {
  /** Legacy untagged readings are usable only for a known, single-tenant agent. */
  tenantId?: string;
  agentId?: string;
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

function projectWork(mission: WorkforceMissionSnapshot | undefined, currentTime: bigint): WorkforceWorkState {
  if (!mission) return 'unknown';
  switch (mission.status) {
    case 'queued': return 'queued';
    case 'planning':
    case 'executing':
      return isExactId(mission.leaseOwner, 256) && isTimestamp(mission.leaseExpiresAt) && instant(mission.leaseExpiresAt) > currentTime
        ? 'running' : 'lease-expired';
    case 'blocked': return 'blocked';
    case 'failed': return 'failed';
    case 'cancelled': return 'cancelled';
    case 'reconciliation-required': return 'reconciliation-required';
    case 'completed': return mission.verificationState === 'verified' ? 'verified' : 'completed-unverified';
    default: return 'unknown';
  }
}

/** Observations cannot cross tenant or agent boundaries. */
const scopedObservation = (
  reading: WorkforceObservation | undefined, agent: AgentIdentity | null,
  tenantId: string, scope: string, id: string,
): WorkforceObservation | undefined => {
  if (!reading || !agent) return undefined;
  const scoped = reading.tenantId === undefined
    ? !agent.allowedDataScopes.some(other => other.startsWith('tenant:') && other !== scope)
    : reading.tenantId === tenantId;
  return scoped && (reading.agentId === undefined || reading.agentId === id) ? reading : undefined;
};

const projectHeartbeat = (
  seen: string | undefined, currentTime: bigint, staleMs: number,
): WorkforceProjectionRow['heartbeat'] => {
  if (!isTimestamp(seen)) return { state: 'unknown', lastSeenAt: null };
  const observed = instant(seen);
  // A heartbeat from the future is not trusted as evidence of liveness.
  if (observed > currentTime) return { state: 'unknown', lastSeenAt: null };
  return { state: currentTime - observed <= BigInt(staleMs) * NS_PER_MS ? 'fresh' : 'stale', lastSeenAt: seen };
};

const projectSpend = (usd: number | undefined): WorkforceProjectionRow['spend'] =>
  typeof usd === 'number' && Number.isFinite(usd) && usd >= 0
    ? { state: 'reported', usd, source: 'agent-reported' }
    : { state: 'unknown' };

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
  if (!Number.isSafeInteger(staleMs) || staleMs < 0) throw new Error('invalid heartbeat threshold');
  if (!isExactId(input.tenantId)) return [];
  const scope = tenantScope(input.tenantId);
  const lookupAgent = input.lookupAgent ?? getAgent;

  return input.assignments
    .filter(assignment => assignment.tenantId === input.tenantId)
    .map((assignment) => {
      const id = assignment.assigneeAgentId;
      const registered = isExactId(id) ? lookupAgent(id) : null;
      const agent = registered && registered.agentId === id && hasTenantScope(registered, scope) ? registered : null;
      const reading = agent ? input.observations.get(id) : undefined;
      const observation = scopedObservation(reading, agent, input.tenantId, scope, id);
      const candidate = isExactId(assignment.missionId) ? input.missions.get(assignment.missionId) : undefined;
      // A mission that belongs to another tenant is treated as unknown; its status and errors are not shown.
      const mission = candidate?.tenantId === input.tenantId &&
        (candidate.id === undefined || candidate.id === assignment.missionId) ? candidate : undefined;
      const work = assignment.missionId === undefined ? 'not-started' : projectWork(mission, currentTime);

      const heartbeat = projectHeartbeat(observation?.lastHeartbeatAt, currentTime, staleMs);
      const spend = projectSpend(observation?.reportedSpendUsd);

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
