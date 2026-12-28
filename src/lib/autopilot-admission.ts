import { evaluateGeasPolicy, getGeasPolicy } from './governance/geas-policy-engine';
import type { AutopilotMission } from './autopilot-mission-control';

export type AutopilotMissionActorType = 'human' | 'agent' | 'system';

/** The policy decision that let a mission into the queue. It never authorizes execution. */
export type AutopilotMissionAdmission = {
  schemaVersion: 1;
  policyVersion: string;
  decision: 'allow';
  reasons: string[];
  actorType: AutopilotMissionActorType;
  admittedBy: string;
  evaluatedAt: string;
  executionAuthorized: false;
};

export class AutopilotMissionAdmissionDeniedError extends Error {
  constructor(readonly decision: string, readonly reasons: string[]) {
    super(`Mission admission was not allowed by policy: ${decision}.`);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'AutopilotMissionAdmissionDeniedError';
  }
}

/** A key names one request for good. Reusing it for another objective must never lose that objective. */
export class AutopilotMissionIdempotencyConflictError extends Error {
  constructor(readonly existing: AutopilotMission) {
    super('This idempotency key already belongs to a mission with a different objective or title. Use a new key.');
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'AutopilotMissionIdempotencyConflictError';
  }
}

/**
 * Evaluate queueing a mission. Admission starts nothing, so it is a low-risk action; every
 * planned step is still authorized on its own before it runs. Anything but `allow` refuses.
 */
export function evaluateAutopilotMissionAdmission(input: {
  actorType: AutopilotMissionActorType;
  admittedBy: string;
  evaluatedAt: string;
}): AutopilotMissionAdmission {
  const result = evaluateGeasPolicy({
    actorType: input.actorType,
    action: 'autopilot.mission.admit',
    risk: 'low',
    hasEvidence: false,
    evidenceVerified: false,
    externallyIrreversible: false,
  });
  if (result.decision !== 'allow') throw new AutopilotMissionAdmissionDeniedError(result.decision, result.reasons);
  return {
    schemaVersion: 1,
    policyVersion: getGeasPolicy().version,
    decision: 'allow',
    reasons: result.reasons.slice(0, 10).map(reason => String(reason).slice(0, 300)),
    actorType: input.actorType,
    admittedBy: input.admittedBy,
    evaluatedAt: input.evaluatedAt,
    executionAuthorized: false,
  };
}

/** True for a new mission, false for a faithful replay; throws when the key was reused for other work. */
export function assertSameMissionRequest(
  stored: AutopilotMission,
  requested: AutopilotMission,
): boolean {
  if (stored.id === requested.id) return true;
  if (stored.objective !== requested.objective || stored.title !== requested.title) {
    throw new AutopilotMissionIdempotencyConflictError(stored);
  }
  return false;
}
