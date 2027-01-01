import { policyData } from './geas-policy-engine';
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

const copyScopeEntry = (input: string[], index: number): string => {
  const item = Object.getOwnPropertyDescriptor(input, index)?.value;
  if (typeof item !== 'string' || !item || item !== item.trim()) throw new Error('invalid agent policy entry');
  return item;
};

const copyScopeList = (input: string[]): string[] => {
  if (!Array.isArray(input)) throw new Error('invalid agent policy list');
  const result: string[] = [];
  for (let i = 0; i < input.length; i++) result.push(copyScopeEntry(input, i));
  return result;
};

type AgentRegistration = Omit<AgentIdentity, 'registeredAt' | 'updatedAt'>;

const requireRegistrationIdentity = (input: AgentRegistration): void => {
  if (typeof input.agentId !== 'string' || !input.agentId.trim()) throw new Error('agentId is required');
  // Identity must be exact: a padded id would be stored under a key that lookups by the plain id never find.
  if (input.agentId !== input.agentId.trim()) throw new Error('agentId must not have leading or trailing whitespace');
  if (typeof input.role !== 'string' || !input.role.trim()) throw new Error('role is required');
};

const requireRegistrationPolicy = (input: AgentRegistration): void => {
  // Unknown risk and lifecycle values must not be ignored or stored.
  if (!AGENT_RISK_LEVELS.has(input.riskLevel)) throw new Error('Unrecognised agent risk level');
  if (!AGENT_LIFECYCLES.has(input.lifecycle)) throw new Error('Unrecognised agent lifecycle');
  if (typeof input.humanApprovalRequired !== 'boolean') throw new Error('humanApprovalRequired must be a boolean');
};

export function registerAgent(request: AgentRegistration): AgentIdentity {
  const input = policyData(request);
  if (!input) throw new Error('invalid agent registration');
  requireRegistrationIdentity(input);
  requireRegistrationPolicy(input);
  const now = new Date().toISOString();
  const existing = agents.get(input.agentId);
  // Revocation is terminal. Re-registering the same identity must not silently restore its authority;
  // a replacement agent needs a new identity and a fresh owner review.
  if (existing?.lifecycle === 'revoked') throw new Error('agent is revoked; register a new agent identity instead');
  const value: AgentIdentity = {
    ...input,
    capabilities: copyScopeList(input.capabilities),
    allowedTools: copyScopeList(input.allowedTools),
    allowedDataScopes: copyScopeList(input.allowedDataScopes),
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
type AgentAction = {
  capability: string; tool?: string; dataScope?: string; risk?: AgentActionRisk;
  externallyIrreversible?: boolean; humanAuthorized?: boolean;
};

const optionalBoolean = (value: unknown): boolean => value === undefined || typeof value === 'boolean';

const validAction = (action: AgentAction | null): action is AgentAction => Boolean(
  action && typeof action.capability === 'string' &&
  optionalBoolean(action.humanAuthorized) && optionalBoolean(action.externallyIrreversible),
);

const scopeDenial = (agent: AgentIdentity, action: AgentAction) => {
  if (!agent.capabilities.includes(action.capability)) return 'capability_denied' as const;
  if (action.tool !== undefined && !agent.allowedTools.includes(action.tool)) return 'tool_denied' as const;
  if (action.dataScope !== undefined && !agent.allowedDataScopes.includes(action.dataScope)) return 'data_scope_denied' as const;
  return null;
};

const highImpact = (risk: AgentActionRisk | undefined) => risk === 'high' || risk === 'critical';

const requiresAgentApproval = (
  agent: AgentIdentity, action: AgentAction, policy: NonNullable<ReturnType<typeof getCapabilityPolicy>>,
): boolean => agent.humanApprovalRequired || policy.requiresHumanApproval || !policy.reversible ||
  action.externallyIrreversible === true || [agent.riskLevel, policy.risk, action.risk].some(highImpact);

export function authorizeAgentAction(agentId: string, request: AgentAction) {
  const agent = agents.get(agentId);
  if (!agent) return { allowed: false, reason: 'agent_not_registered' as const };
  if (agent.lifecycle !== 'active') return { allowed: false, reason: `agent_${agent.lifecycle}` };
  const action = policyData(request);
  if (!validAction(action)) return { allowed: false, reason: 'invalid_action' as const };
  const denied = scopeDenial(agent, action);
  if (denied) return { allowed: false, reason: denied };

  // Capabilities must resolve to the central policy; client-supplied risk cannot lower that policy.
  const policy = getCapabilityPolicy(action.capability);
  if (!policy) return { allowed: false, reason: 'capability_policy_missing' as const };
  if (action.risk !== undefined && !AGENT_RISK_LEVELS.has(action.risk)) {
    return { allowed: false, reason: 'invalid_action_risk' as const };
  }
  if (requiresAgentApproval(agent, action, policy) && action.humanAuthorized !== true) {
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

/** Owner-only HTTP boundary. Default missing fields without converting
 * malformed input into permissions or silently replacing the registry. */
export function registerAgentRequest(body: unknown) {
  const data = policyData(body as Parameters<typeof registerAgent>[0]);
  if (!data) throw new Error('invalid agent registration');
  const { agentId, role, capabilities = [], allowedTools = [], allowedDataScopes = [],
    riskLevel = 'medium', lifecycle = 'registered', humanApprovalRequired = true } = data;
  return registerAgent({agentId, role, capabilities, allowedTools, allowedDataScopes,
    riskLevel, lifecycle, humanApprovalRequired});
}

export function authorizeAgentRequest(agentId: string, body: unknown, verifiedOwner: boolean) {
  const data = policyData(body as Parameters<typeof authorizeAgentAction>[1]);
  if (!data) return {allowed: false, reason: 'invalid_action' as const};
  const {capability, tool, dataScope, risk = 'medium', externallyIrreversible, humanAuthorized} = data;
  if (humanAuthorized !== undefined && typeof humanAuthorized !== 'boolean') {
    return {allowed: false, reason: 'invalid_action' as const};
  }
  return authorizeAgentAction(agentId, {capability, tool, dataScope, risk, externallyIrreversible,
    humanAuthorized: verifiedOwner === true && humanAuthorized === true});
}
