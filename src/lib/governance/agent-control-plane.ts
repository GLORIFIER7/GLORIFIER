import { getCapabilityPolicy } from '../capability-authorization';

export type AgentLifecycle = 'registered' | 'active' | 'paused' | 'quarantined' | 'revoked';
export type AgentActionRisk = 'low' | 'medium' | 'high' | 'critical';
export interface AgentIdentity {
  agentId: string; role: string; capabilities: string[]; allowedTools: string[];
  allowedDataScopes: string[]; riskLevel: AgentActionRisk; lifecycle: AgentLifecycle;
  humanApprovalRequired: boolean; registeredAt: string; updatedAt: string;
}
const agents = new Map<string, AgentIdentity>();

function cloneAgent(agent: AgentIdentity): AgentIdentity {
  return {
    ...agent,
    capabilities: [...agent.capabilities],
    allowedTools: [...agent.allowedTools],
    allowedDataScopes: [...agent.allowedDataScopes],
  };
}
const AGENT_RISK_LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'critical']);
const AGENT_LIFECYCLES: ReadonlySet<string> = new Set(['registered', 'active', 'paused', 'quarantined', 'revoked']);

export function registerAgent(input: Omit<AgentIdentity, 'registeredAt' | 'updatedAt'>): AgentIdentity {
  // An unknown risk level would otherwise be ignored when the effective risk is computed,
  // and an unknown lifecycle would be stored as-is. Reject both before anything is stored.
  if (typeof input.agentId !== 'string' || !input.agentId.trim()) throw new Error('agentId is required');
  // Identity must be exact: a padded id would be stored under a key that lookups by the plain id never find.
  if (input.agentId !== input.agentId.trim()) throw new Error('agentId must not have leading or trailing whitespace');
  if (typeof input.role !== 'string' || !input.role.trim()) throw new Error('role is required');
  if (!AGENT_RISK_LEVELS.has(input.riskLevel)) throw new Error('Unrecognised agent risk level');
  if (!AGENT_LIFECYCLES.has(input.lifecycle)) throw new Error('Unrecognised agent lifecycle');
  if (typeof input.humanApprovalRequired !== 'boolean') throw new Error('humanApprovalRequired must be a boolean');
  const now = new Date().toISOString();
  const existing = agents.get(input.agentId);
  // Revocation is terminal. Re-registering the same identity must not silently restore its authority;
  // a replacement agent needs a new identity and a fresh owner review.
  if (existing?.lifecycle === 'revoked') throw new Error('agent is revoked; register a new agent identity instead');
  const value: AgentIdentity = {
    ...input,
    capabilities: [...input.capabilities],
    allowedTools: [...input.allowedTools],
    allowedDataScopes: [...input.allowedDataScopes],
    registeredAt: existing?.registeredAt || now,
    updatedAt: now,
  };
  agents.set(input.agentId, value);
  return cloneAgent(value);
}
export function getAgent(agentId: string): AgentIdentity | null {
  const agent = agents.get(agentId);
  return agent ? cloneAgent(agent) : null;
}
export function listControlledAgents(): AgentIdentity[] {
  return Array.from(agents.values(), cloneAgent);
}
export function authorizeAgentAction(agentId: string, action: {
  capability: string; tool?: string; dataScope?: string; risk?: AgentActionRisk;
  externallyIrreversible?: boolean; humanAuthorized?: boolean;
}) {
  const agent = agents.get(agentId);
  if (!agent) return { allowed: false, reason: 'agent_not_registered' as const };
  if (agent.lifecycle !== 'active') return { allowed: false, reason: `agent_${agent.lifecycle}` };
  if (!agent.capabilities.includes(action.capability)) return { allowed: false, reason: 'capability_denied' as const };
  if (action.tool && !agent.allowedTools.includes(action.tool)) return { allowed: false, reason: 'tool_denied' as const };
  if (action.dataScope && !agent.allowedDataScopes.includes(action.dataScope)) return { allowed: false, reason: 'data_scope_denied' as const };

  // Capabilities must resolve to the central policy; client-supplied risk cannot lower that policy.
  const policy = getCapabilityPolicy(action.capability);
  if (!policy) return { allowed: false, reason: 'capability_policy_missing' as const };

  const riskRank: Record<AgentActionRisk, number> = { low: 0, medium: 1, high: 2, critical: 3 };
  if (action.risk !== undefined && !Object.prototype.hasOwnProperty.call(riskRank, action.risk)) {
    return { allowed: false, reason: 'invalid_action_risk' as const };
  }
  const risks: AgentActionRisk[] = [agent.riskLevel, policy.risk];
  if (action.risk !== undefined) risks.push(action.risk);
  const effectiveRisk = risks.reduce((highest, current) =>
    riskRank[current] > riskRank[highest] ? current : highest, 'low' as AgentActionRisk);

  const approvalRequired = agent.humanApprovalRequired
    || policy.requiresHumanApproval
    || !policy.reversible
    || action.externallyIrreversible === true
    || riskRank[effectiveRisk] >= riskRank.high;
  if (approvalRequired && action.humanAuthorized !== true) {
    return { allowed: false, reason: 'human_authorization_required' as const };
  }
  return { allowed: true as const, reason: 'authorized' as const };
}
function transitionAgent(agentId: string, lifecycle: AgentLifecycle, allowedFrom?: ReadonlySet<AgentLifecycle>) {
  const agent = agents.get(agentId); if (!agent) return null;
  if (agent.lifecycle === 'revoked') {
    if (lifecycle === 'revoked') return cloneAgent(agent);
    throw new Error('agent is revoked; revocation is terminal');
  }
  if (agent.lifecycle === lifecycle) return cloneAgent(agent);
  if (allowedFrom && !allowedFrom.has(agent.lifecycle)) {
    throw new Error(`cannot move agent from ${agent.lifecycle} to ${lifecycle}; allowed from: ${[...allowedFrom].join(', ')}`);
  }
  const next = { ...agent, lifecycle, updatedAt: new Date().toISOString() };
  agents.set(agentId, next);
  return cloneAgent(next);
}
export function quarantineAgent(agentId: string) {
  return transitionAgent(agentId, 'quarantined');
}
/**
 * Pause stops new claims and actions; lifecycle is re-checked at every authorization.
 * Only an active agent can be paused, so pause and resume can never lift a quarantine
 * or activate an agent that the owner has not yet activated.
 */
export function pauseAgent(agentId: string) {
  return transitionAgent(agentId, 'paused', new Set<AgentLifecycle>(['active']));
}
/** Resume restores only a paused agent. Quarantined agents need owner re-registration; revoked agents never return. */
export function resumeAgent(agentId: string) {
  return transitionAgent(agentId, 'active', new Set<AgentLifecycle>(['paused']));
}
/** Revocation is terminal and idempotent. */
export function revokeAgent(agentId: string) {
  return transitionAgent(agentId, 'revoked');
}
