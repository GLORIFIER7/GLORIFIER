import { createHash } from 'node:crypto';
import { cancelA2ATaskForRequesterProtocol, getA2ATaskForProtocol, initializeA2ARuntime, listA2ATasks, type A2ATask } from './a2a-runtime';
import { getPostgresPool } from './db/postgres';
import { appendProvenanceEventOnce, canonicalize } from './governance/provenance';

/** A stored request of another agent that runs nothing until the owner decides. */
export type WaitingA2ATask = Pick<A2ATask, 'id' | 'requesterAgentId' | 'targetAgentId' | 'capability' | 'objective' | 'input' | 'createdAt'>;

export type A2ADecision = 'approved' | 'rejected';
export type A2ADecisionResult =
  | { outcome: 'not-found' }
  | { outcome: 'not-waiting' | 'no-model' | 'already-decided' | 'refused' | 'executed'; task: A2ATask };

const isWaiting = (task: A2ATask): boolean => task.status === 'queued' && task.attempts === 0;

/** Newest first, and read from the database, so a restart does not hide a request. */
export async function listWaitingA2ATasks(limit = 50): Promise<WaitingA2ATask[]> {
  if (!process.env.DATABASE_URL) {
    return listA2ATasks(100, undefined, true).filter(isWaiting).slice(0, limit)
      .map(({ id, requesterAgentId, targetAgentId, capability, objective, input, createdAt }) =>
        ({ id, requesterAgentId, targetAgentId, capability, objective, input, createdAt }));
  }
  await initializeA2ARuntime();
  const { rows } = await getPostgresPool().query(
    `SELECT id, requester_agent_id, target_agent_id, capability, objective, input, created_at FROM a2a_tasks
     WHERE status = 'queued' AND attempts = 0 ORDER BY created_at DESC, id LIMIT $1`, [limit]);
  return rows.map(row => ({
    id: row.id, requesterAgentId: row.requester_agent_id, targetAgentId: row.target_agent_id ?? undefined,
    capability: row.capability, objective: row.objective, input: row.input ?? undefined,
    createdAt: new Date(row.created_at).toISOString(),
  }));
}

/**
 * Record the owner's decision first, once for each task, and only then act on it. The same decision
 * may be sent again, for example after a crash in between; the claim in the task store still lets
 * the task run once at most. A different second decision changes nothing. An approval while no model
 * is open is not recorded: the run would only fail and use up the request.
 */
export async function decideA2ATask(
  id: string, decision: A2ADecision, owner: string,
  model: { isOpen: () => boolean; run: (task: A2ATask) => Promise<A2ATask> },
): Promise<A2ADecisionResult> {
  const task = await getA2ATaskForProtocol(id);
  if (!task) return { outcome: 'not-found' };
  if (!isWaiting(task)) return { outcome: 'not-waiting', task };
  if (decision === 'approved' && !model.isOpen()) return { outcome: 'no-model', task };
  const { event } = await appendProvenanceEventOnce('authorization', owner, {
    a2aTaskId: task.id, decision, requesterAgentId: task.requesterAgentId, capability: task.capability,
    // The exact request that was decided on, without copying its text into the ledger.
    requestSha256: createHash('sha256').update(canonicalize({ objective: task.objective, input: task.input ?? null })).digest('hex'),
  }, `a2a-task:${task.id}:owner-decision`);
  if (event.payload.decision !== decision) return { outcome: 'already-decided', task };
  if (decision === 'approved') {
    const settled = await model.run(task);
    // The run updates the task it was given. Untouched means that another approval claimed it first.
    return { outcome: isWaiting(task) ? 'not-waiting' : 'executed', task: settled };
  }
  const canceled = await cancelA2ATaskForRequesterProtocol(task.id, task.requesterAgentId);
  if (!canceled) return { outcome: 'not-found' };
  return { outcome: canceled.task.status === 'canceled' ? 'refused' : 'not-waiting', task: canceled.task };
}
