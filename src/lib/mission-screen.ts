export type MissionSummary = {
  id: string;
  title: string;
  status: string;
  requester: string;
  updatedAt: string;
  lastError?: string;
};

export type MissionReport = {
  missionId: string;
  final: boolean;
  status: string;
  reportSha256: string;
  endToEndComplete: boolean;
  outstanding: string[];
  stages: Array<{ stage: string; state: string; detail: string }>;
  record: { steps: Array<{ id: string; objective: string; status: string }> };
};

const STATUS_WORDS: Record<string, string> = {
  queued: 'Waiting to start',
  planning: 'Being planned',
  executing: 'Running',
  blocked: 'Stopped, needs you',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  'reconciliation-required': 'Interrupted, result unknown',
};

const STAGE_WORDS: Record<string, string> = {
  'founder-objective': 'Your request',
  'policy-evaluation': 'Policy check',
  'mission-admission': 'Accepted into the queue',
  'persistent-storage': 'Stored',
  'agent-orchestration': 'Planned by the agents',
  'tool-execution': 'Steps run',
  'result-verification': 'Results checked',
  'durable-receipt': 'Receipt',
  'independent-review': 'Independent review',
  reconciliation: 'Interrupted steps settled',
  'final-outcome': 'Outcome',
};

const STATE_WORDS: Record<string, string> = {
  complete: 'Done', missing: 'Missing', failed: 'Failed', 'not-needed': 'Not needed',
};

export const missionStatus = (status: string): string => STATUS_WORDS[status] ?? status;
export const stageName = (stage: string): string => STAGE_WORDS[stage] ?? stage;
export const stageState = (state: string): string => STATE_WORDS[state] ?? state;
export const isOpenMission = (status: string): boolean => !['completed', 'failed', 'cancelled'].includes(status);

/**
 * A key that already belongs to a mission means that an earlier answer was lost, so the next request
 * needs a new key. After any other refusal the key stays, so a retry cannot create a second mission.
 */
export const reusedKeyMessage = (code: unknown): string | null => code === 'IDEMPOTENCY_KEY_REUSED'
  ? 'Your earlier request did arrive, and its mission is in the list. Press the button again to ask for this one as well.'
  : null;

/** Steps whose effect nobody knows yet. Only the owner can say what happened. */
export const unsettledSteps = (report: MissionReport) =>
  report.record.steps.filter(step => step.status === 'reconciliation-required');

/** One sentence on where the mission stands. It never calls a mission finished while a stage is open. */
export function missionVerdict(report: MissionReport): string {
  if (!report.final) return `${missionStatus(report.status)}. This report is not final yet.`;
  if (report.endToEndComplete) return 'Finished and confirmed at every stage.';
  return `${missionStatus(report.status)}. Still open: ${report.outstanding.map(stageName).join(', ')}.`;
}
