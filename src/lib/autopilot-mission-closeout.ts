import { createHash } from 'node:crypto';
import { redactCredentials } from './credential-redaction';
import { listControlledAgents } from './governance/agent-control-plane';
import {
  appendProvenanceEventOnce,
  canonicalize,
  findProvenanceEvent,
  isProvenanceEventIntact,
  type ProvenanceEvent,
} from './governance/provenance';
import {
  AUTOPILOT_ANALYSIS_REQUESTER,
  AutopilotMissionValidationError,
  type AutopilotMission,
  type AutopilotMissionReconciliation,
  type AutopilotMissionReview,
  type AutopilotMissionStep,
  type AutopilotMissionStore,
} from './autopilot-mission-control';

/**
 * Closes the last part of a mission's life: owner cancellation, owner reconciliation of steps
 * whose effect is unknown, a durable receipt, an independent review and one staged final report.
 * Nothing here runs, retries or replays a step, and nothing claims an effect it did not observe.
 */

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const MAX_SAVE_ATTEMPTS = 5;
const RECEIPT_KIND = 'autopilot-mission-receipt';

export class AutopilotMissionNotFoundError extends Error {
  constructor() {
    super('Mission not found.');
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'AutopilotMissionNotFoundError';
  }
}

/** The mission's present state does not permit the requested close-out step. */
export class AutopilotMissionStateError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'AutopilotMissionStateError';
  }
}

export interface AutopilotReceiptLedger {
  find(missionId: string): Promise<ProvenanceEvent | null>;
  append(missionId: string, actorId: string, payload: Record<string, unknown>): Promise<ProvenanceEvent>;
}

const RECEIPT_REF_PREFIX = 'autopilot-mission:';
const receiptRef = (missionId: string): string => `${RECEIPT_REF_PREFIX}${missionId}:receipt`;

/** A hand-written provenance event with such a reference would take the place of a real receipt. */
export const isReservedReceiptReference = (reference: string): boolean =>
  reference.trim().toLowerCase().startsWith(RECEIPT_REF_PREFIX);

export const provenanceReceiptLedger: AutopilotReceiptLedger = {
  find: missionId => findProvenanceEvent('evidence', receiptRef(missionId)),
  append: async (missionId, actorId, payload) =>
    (await appendProvenanceEventOnce('evidence', actorId, payload, receiptRef(missionId))).event,
};

/** Identities and ids are compared later, so they are kept exactly as they are. */
function identifier(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new AutopilotMissionValidationError(`${field} must be a non-empty string.`);
  if (value.trim().length > maximum) throw new AutopilotMissionValidationError(`${field} must not exceed ${maximum} characters.`);
  return value.trim();
}

/** Free text that people write may hold a pasted credential. */
const text = (value: unknown, field: string, maximum: number): string =>
  redactCredentials(identifier(value, field, maximum));

export const isTerminalAutopilotMission = (mission: Pick<AutopilotMission, 'status'>): boolean =>
  TERMINAL_STATUSES.has(mission.status);

/** Digital Me keeps its own missions, grants and signed receipts in the same table. */
const isManagedByDigitalMe = (mission: AutopilotMission): boolean => /^github:\d+$/.test(mission.requester);

/**
 * Re-read and re-decide on every attempt: a lease renewal or a finishing step can win the
 * version race, and the decision must hold for the state that is actually replaced.
 */
async function updateMission(
  store: AutopilotMissionStore,
  missionId: string,
  now: string,
  decide: (mission: AutopilotMission) => Partial<AutopilotMission> | null,
): Promise<{ mission: AutopilotMission; changed: boolean }> {
  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt += 1) {
    const current = await store.get(missionId);
    if (!current) throw new AutopilotMissionNotFoundError();
    if (isManagedByDigitalMe(current)) {
      throw new AutopilotMissionStateError('This mission belongs to Digital Me and is closed by its own signed receipt flow.');
    }
    const patch = decide(current);
    if (!patch) return { mission: current, changed: false };
    const saved = await store.save({ ...current, ...patch, updatedAt: now }, current.version);
    if (saved) return { mission: saved, changed: true };
  }
  throw new AutopilotMissionStateError('The mission kept changing while it was being closed; try again.');
}

const unresolvedSteps = (mission: AutopilotMission): AutopilotMissionStep[] =>
  mission.steps.filter(step => step.status === 'reconciliation-required');

/**
 * Stop a mission for the owner. Clearing the lease makes the worker's next lease check fail, so no
 * further step starts. A write that was already running may have taken effect, so the mission then
 * waits for reconciliation instead of being reported as cancelled.
 */
export async function cancelAutopilotMission(
  store: AutopilotMissionStore,
  input: { missionId: string; actorId: string; reason: string; now?: string },
): Promise<{ mission: AutopilotMission; changed: boolean; settled: boolean }> {
  const missionId = identifier(input.missionId, 'mission id', 256);
  const actorId = identifier(input.actorId, 'actor', 256);
  const reason = text(input.reason, 'reason', 1_000);
  const now = input.now ?? new Date().toISOString();
  const { mission, changed } = await updateMission(store, missionId, now, current => {
    if (current.status === 'cancelled') return null;
    if (isTerminalAutopilotMission(current)) {
      throw new AutopilotMissionStateError(`A ${current.status} mission cannot be cancelled.`);
    }
    if (current.status === 'reconciliation-required' && current.closeout?.cancellation) return null;
    const interrupted = current.steps.filter(step => step.status === 'running' || step.status === 'reconciliation-required');
    const effectUnknown = interrupted.some(step => step.effect !== 'read-only');
    const cancellation = { requestedBy: actorId, requestedAt: now, reason };
    return {
      status: effectUnknown ? 'reconciliation-required' : 'cancelled',
      ...(effectUnknown ? { verificationState: 'reconciliation-required' as const } : {}),
      steps: current.steps.map(step => !interrupted.includes(step) ? step : step.effect === 'read-only'
        ? { ...step, status: 'failed' as const, error: 'Stopped by the owner. The step was read-only, so it changed nothing.' }
        : { ...step, status: 'reconciliation-required' as const, error: 'Stopped by the owner while it ran. Its effect is unknown until it is reconciled.' }),
      closeout: {
        ...current.closeout,
        cancellation,
        ...(effectUnknown ? {} : { closedBy: actorId, closedAt: now }),
      },
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      nextRunAt: undefined,
      lastError: effectUnknown
        ? 'Cancelled by the owner while a write was running; its effect must be reconciled.'
        : 'Cancelled by the owner.',
    };
  });
  return { mission, changed, settled: mission.status === 'cancelled' };
}

export type AutopilotReconciliationDecision = {
  stepId: string;
  outcome: 'effect-confirmed' | 'effect-absent';
  evidenceRef: string;
  note?: string;
};

/**
 * Record what the owner found out about every step whose effect is unknown, then close the mission.
 * The finding is the owner's statement with a reference, so it never counts as machine verification.
 */
export async function reconcileAutopilotMission(
  store: AutopilotMissionStore,
  input: { missionId: string; actorId: string; decisions: AutopilotReconciliationDecision[]; now?: string },
): Promise<{ mission: AutopilotMission }> {
  const missionId = identifier(input.missionId, 'mission id', 256);
  const actorId = identifier(input.actorId, 'actor', 256);
  const now = input.now ?? new Date().toISOString();
  if (!Array.isArray(input.decisions) || input.decisions.length < 1 || input.decisions.length > 100) {
    throw new AutopilotMissionValidationError('decisions must list every step that needs reconciliation.');
  }
  const decisions = new Map<string, AutopilotMissionReconciliation>();
  for (const decision of input.decisions) {
    const stepId = identifier(decision?.stepId, 'stepId', 128);
    if (decision.outcome !== 'effect-confirmed' && decision.outcome !== 'effect-absent') {
      throw new AutopilotMissionValidationError('outcome must be effect-confirmed or effect-absent.');
    }
    if (decisions.has(stepId)) throw new AutopilotMissionValidationError('each step can be decided once.');
    decisions.set(stepId, {
      stepId,
      outcome: decision.outcome,
      evidenceRef: text(decision.evidenceRef, 'evidenceRef', 2_048),
      decidedBy: actorId,
      decidedAt: now,
      ...(decision.note === undefined ? {} : { note: text(decision.note, 'note', 1_000) }),
    });
  }
  const { mission } = await updateMission(store, missionId, now, current => {
    const open = unresolvedSteps(current);
    if (!['reconciliation-required', 'blocked'].includes(current.status) || open.length === 0) {
      throw new AutopilotMissionStateError('This mission has no step that needs reconciliation.');
    }
    if (open.length !== decisions.size || open.some(step => !decisions.has(step.id))) {
      throw new AutopilotMissionValidationError(
        `Decide exactly these steps: ${open.map(step => step.id).join(', ')}.`,
      );
    }
    const steps = current.steps.map(step => {
      const decision = step.status === 'reconciliation-required' ? decisions.get(step.id) : undefined;
      if (!decision) return step;
      return decision.outcome === 'effect-confirmed'
        ? { ...step, status: 'completed' as const, completedAt: now, evidenceRefs: [...new Set([...step.evidenceRefs, decision.evidenceRef])], error: undefined }
        : { ...step, status: 'failed' as const, error: 'The owner confirmed that this step had no effect.' };
    });
    const allCompleted = steps.every(step => step.status === 'completed');
    return {
      status: allCompleted ? 'completed' : current.closeout?.cancellation ? 'cancelled' : 'failed',
      verificationState: 'pending-external-evidence',
      steps,
      evidenceRefs: [...new Set([...current.evidenceRefs, ...[...decisions.values()].map(decision => decision.evidenceRef)])],
      closeout: {
        ...current.closeout,
        reconciliation: [...(current.closeout?.reconciliation ?? []), ...decisions.values()],
        closedBy: actorId,
        closedAt: now,
      },
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      nextRunAt: undefined,
      ...(allCompleted ? { lastError: undefined } : {}),
    };
  });
  return { mission };
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/** The facts a receipt and a review are bound to. Version, leases and later reviews stay outside. */
function missionRecord(mission: AutopilotMission) {
  return JSON.parse(JSON.stringify({
    schemaVersion: 1,
    missionId: mission.id,
    requester: mission.requester,
    title: mission.title,
    objective: mission.objective,
    createdAt: mission.createdAt,
    status: mission.status,
    verificationState: mission.verificationState,
    admission: mission.admission,
    executionTrace: mission.executionTrace,
    steps: mission.steps.map(step => ({
      id: step.id,
      capability: step.capability,
      objective: step.objective,
      effect: step.effect,
      dependsOn: step.dependsOn ?? [],
      status: step.status,
      attemptCount: step.attemptCount ?? 0,
      toolArgumentsSha256: step.toolArguments ? sha256(canonicalize(step.toolArguments)) : undefined,
      evidenceRefs: step.evidenceRefs ?? [],
      verification: step.verification,
      approval: step.approval,
      startedAt: step.startedAt,
      completedAt: step.completedAt,
      error: step.error,
    })),
    evidenceRefs: mission.evidenceRefs ?? [],
    closeout: mission.closeout,
    lastError: mission.lastError,
  })) as Record<string, unknown>;
}

export function getAutopilotMissionRecordDigest(mission: AutopilotMission): string {
  return sha256(canonicalize(missionRecord(mission)));
}

export type AutopilotReportStage = {
  stage:
    | 'founder-objective' | 'policy-evaluation' | 'mission-admission' | 'persistent-storage'
    | 'agent-orchestration' | 'tool-execution' | 'result-verification' | 'durable-receipt'
    | 'independent-review' | 'reconciliation' | 'final-outcome';
  state: 'complete' | 'missing' | 'failed' | 'not-needed';
  detail: string;
};

/** One report for a mission at any point in its life; it is final only once the mission is closed. */
export function buildAutopilotMissionReport(mission: AutopilotMission, receipt: ProvenanceEvent | null) {
  const final = isTerminalAutopilotMission(mission);
  const record = missionRecord(mission);
  const reportSha256 = sha256(canonicalize(record));
  const steps = mission.steps;
  const completed = steps.filter(step => step.status === 'completed').length;
  const verified = steps.filter(step => step.status === 'completed' && step.verification?.status === 'verified').length;
  const open = unresolvedSteps(mission).length;
  const reconciled = mission.closeout?.reconciliation?.length ?? 0;
  const reviews = mission.reviews ?? [];
  const review = reviews.filter(entry => entry.reportSha256 === reportSha256).at(-1);
  const receiptMatches = Boolean(receipt && isProvenanceEventIntact(receipt) &&
    receipt.payload.kind === RECEIPT_KIND && receipt.payload.missionId === mission.id &&
    receipt.payload.reportSha256 === reportSha256);
  const authorizations = mission.executionTrace?.stepAuthorizations.length ?? 0;
  const stage = (
    name: AutopilotReportStage['stage'],
    state: AutopilotReportStage['state'],
    detail: string,
  ): AutopilotReportStage => ({ stage: name, state, detail });

  const stages: AutopilotReportStage[] = [
    stage('founder-objective', 'complete', `Requested by ${mission.requester} at ${mission.createdAt}.`),
    mission.admission
      ? stage('policy-evaluation', 'complete', `${mission.admission.policyVersion} decided ${mission.admission.decision} for a ${mission.admission.actorType} requester.`)
      : stage('policy-evaluation', 'missing', 'No admission decision was recorded for this mission.'),
    mission.admission
      ? stage('mission-admission', 'complete', `Admitted by ${mission.admission.admittedBy}. Admission authorized no execution.`)
      : stage('mission-admission', 'missing', 'The mission was queued before admission decisions were recorded.'),
    stage('persistent-storage', 'complete', 'Read back from the durable mission store.'),
    mission.executionTrace && authorizations === steps.length && steps.length > 0
      ? stage('agent-orchestration', 'complete', `${mission.executionTrace.specialists.length} specialist finding(s), one AI CEO plan and ${authorizations} authorized step(s).`)
      : stage('agent-orchestration', 'missing', steps.length ? 'The plan has no complete authorization trace.' : 'No plan was recorded.'),
    steps.length > 0 && completed === steps.length
      ? stage('tool-execution', 'complete', `${completed} of ${steps.length} step(s) completed.`)
      : stage('tool-execution', final && steps.length > 0 ? 'failed' : 'missing', steps.length ? `${completed} of ${steps.length} step(s) completed.` : 'No step ran.'),
    steps.length > 0 && verified === steps.length
      ? stage('result-verification', 'complete', `${verified} of ${steps.length} step(s) matched a second read of the source.`)
      : stage('result-verification', 'missing', `${verified} of ${steps.length} step(s) were verified against the source.`),
    receiptMatches
      ? stage('durable-receipt', 'complete', `Entry ${receipt!.sequence} of the provenance chain (${receipt!.id}).`)
      : stage('durable-receipt', receipt ? 'failed' : 'missing', receipt
        ? 'The stored receipt does not match this mission record.'
        : final ? 'No receipt was recorded.' : 'A receipt is written once the mission is closed.'),
    review
      ? stage('independent-review', review.decision === 'accepted' ? 'complete' : 'failed', `${review.reviewer} ${review.decision} this exact record at ${review.reviewedAt}.`)
      : stage('independent-review', 'missing', reviews.length
        ? 'The only reviews on file are for an earlier record.'
        : 'Nobody other than the people and agents who ran the mission has reviewed it.'),
    open > 0
      ? stage('reconciliation', 'missing', `${open} step(s) have an unknown effect.`)
      : reconciled > 0
        ? stage('reconciliation', 'complete', `The owner settled ${reconciled} step(s) with a reference.`)
        : stage('reconciliation', 'not-needed', 'No step was left with an unknown effect.'),
    final
      ? stage('final-outcome', mission.status === 'completed' ? 'complete' : 'failed', `The mission is ${mission.status}; verification is ${mission.verificationState}.`)
      : stage('final-outcome', 'missing', `The mission is still ${mission.status}.`),
  ];
  const outstanding = stages.filter(entry => entry.state === 'missing' || entry.state === 'failed').map(entry => entry.stage);
  return {
    schemaVersion: 1 as const,
    missionId: mission.id,
    final,
    status: mission.status,
    verificationState: mission.verificationState,
    reportSha256,
    endToEndComplete: final && outstanding.length === 0,
    outstanding,
    stages,
    record,
    receipt: receipt ? {
      id: receipt.id,
      sequence: receipt.sequence,
      eventHash: receipt.eventHash,
      recordedAt: receipt.createdAt,
      matchesRecord: receiptMatches,
    } : null,
    reviews,
    limits: [
      'Verification is a second read from the same source system, not proof of a merge, a deployment or a business result.',
      'A reconciled step rests on the owner\'s statement and its reference.',
      'The receipt shows that this record has not changed since it was written, not that its claims are true.',
    ],
  };
}

export async function getAutopilotMissionReport(
  store: AutopilotMissionStore,
  missionId: string,
  receipts: AutopilotReceiptLedger = provenanceReceiptLedger,
) {
  const mission = await store.get(identifier(missionId, 'mission id', 256));
  if (!mission) throw new AutopilotMissionNotFoundError();
  return buildAutopilotMissionReport(mission, await receipts.find(mission.id));
}

/** Write the one receipt of a closed mission. A repeated call returns the first receipt. */
export async function recordAutopilotMissionReceipt(
  mission: AutopilotMission,
  actorId: string,
  receipts: AutopilotReceiptLedger = provenanceReceiptLedger,
): Promise<ProvenanceEvent> {
  if (!isTerminalAutopilotMission(mission)) {
    throw new AutopilotMissionStateError('Only a closed mission can get a receipt.');
  }
  return receipts.append(mission.id, actorId, {
    kind: RECEIPT_KIND,
    schemaVersion: 1,
    missionId: mission.id,
    requester: mission.requester,
    status: mission.status,
    verificationState: mission.verificationState,
    reportSha256: getAutopilotMissionRecordDigest(mission),
    policyVersion: mission.admission?.policyVersion ?? null,
    steps: mission.steps.map(step => ({ id: step.id, capability: step.capability, status: step.status })),
  });
}

/** The process can stop between closing a mission and writing its receipt; start-up fills that gap. */
export async function backfillAutopilotMissionReceipts(
  store: AutopilotMissionStore,
  receipts: AutopilotReceiptLedger = provenanceReceiptLedger,
  limit = 100,
): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid receipt page size.');
  let written = 0;
  let afterId: string | null = null;
  // Receipt writes must not move the cursor. Only the server has cross-requester
  // recovery access, and the normal newest-first list remains unchanged.
  if (!store.listReceiptPage) throw new Error('This mission store cannot page receipt recovery.');
  for (;;) {
    const page: AutopilotMission[] = await store.listReceiptPage(limit, afterId);
    if (page.length > limit) throw new Error('Receipt page exceeded the requested limit.');
    for (const mission of page) {
      // Missions closed before admission records existed keep their history as it was.
      if (!isTerminalAutopilotMission(mission) || isManagedByDigitalMe(mission) || !mission.admission) continue;
      if (await receipts.find(mission.id)) continue;
      await recordAutopilotMissionReceipt(mission, 'glorifier-autopilot-startup', receipts);
      written += 1;
    }
    if (page.length < limit) return written;
    const lastId = page[page.length - 1].id;
    if (!lastId || lastId === afterId) throw new Error('Receipt recovery cursor did not advance.');
    afterId = lastId;
  }
}

/** Everyone who asked for, ran, approved or closed the mission. None of them can review it. */
function involvedIdentities(mission: AutopilotMission): Set<string> {
  const identities = [
    mission.requester,
    mission.admission?.admittedBy,
    mission.leaseOwner,
    mission.closeout?.closedBy,
    mission.closeout?.cancellation?.requestedBy,
    ...(mission.closeout?.reconciliation ?? []).map(entry => entry.decidedBy),
    ...mission.steps.map(step => step.approval?.approvedBy),
    AUTOPILOT_ANALYSIS_REQUESTER,
    ...listControlledAgents().map(agent => agent.agentId),
  ];
  return new Set(identities.filter((value): value is string => Boolean(value?.trim())).map(value => value.trim().toLowerCase()));
}

/** Record an independent decision on the exact record the reviewer read. */
export async function reviewAutopilotMission(
  store: AutopilotMissionStore,
  input: { missionId: string; reviewer: string; decision: 'accepted' | 'rejected'; reportSha256: string; note?: string; now?: string },
): Promise<{ mission: AutopilotMission; review: AutopilotMissionReview; changed: boolean }> {
  const missionId = identifier(input.missionId, 'mission id', 256);
  const reviewer = identifier(input.reviewer, 'reviewer', 256);
  const reviewerKey = reviewer.toLowerCase();
  if (input.decision !== 'accepted' && input.decision !== 'rejected') {
    throw new AutopilotMissionValidationError('decision must be accepted or rejected.');
  }
  if (typeof input.reportSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.reportSha256)) {
    throw new AutopilotMissionValidationError('reportSha256 must be the digest of the report that was reviewed.');
  }
  const review: AutopilotMissionReview = {
    reviewer,
    decision: input.decision,
    reportSha256: input.reportSha256,
    reviewedAt: input.now ?? new Date().toISOString(),
    ...(input.note === undefined ? {} : { note: text(input.note, 'note', 1_000) }),
  };
  let recorded = review;
  const { mission, changed } = await updateMission(store, missionId, review.reviewedAt, current => {
    if (!isTerminalAutopilotMission(current)) {
      throw new AutopilotMissionStateError('Only a closed mission can be reviewed.');
    }
    if (involvedIdentities(current).has(reviewerKey)) {
      throw new AutopilotMissionStateError('A review must come from someone who did not ask for, run, approve or close the mission.');
    }
    if (getAutopilotMissionRecordDigest(current) !== review.reportSha256) {
      throw new AutopilotMissionStateError('The review names a different report. Read the current report and review that one.');
    }
    const reviews = current.reviews ?? [];
    const previous = reviews.find(entry => entry.reviewer.trim().toLowerCase() === reviewerKey && entry.reportSha256 === review.reportSha256);
    if (previous) {
      if (previous.decision !== review.decision) {
        throw new AutopilotMissionStateError('This reviewer already decided on this report.');
      }
      recorded = previous;
      return null;
    }
    if (reviews.length >= 20) throw new AutopilotMissionStateError('This mission already has the most reviews it can hold.');
    return { reviews: [...reviews, review] };
  });
  return { mission, review: recorded, changed };
}
