export type ConnectionApprovalQuery = (
  sql: string,
  values?: unknown[],
) => Promise<{ rows: Array<Record<string, unknown>> }>;

export interface PersistConnectionApprovalInput {
  approvalId: string;
  eventId: string;
  connectionId: string;
  requestedBy: string;
  action: string;
  scope: string[];
  relatedTaskId?: string;
}

/**
 * Commit the pending approval and its audit event in one PostgreSQL statement.
 * A failure in either insert rolls back both records.
 */
export async function persistConnectionApprovalAtomically(
  query: ConnectionApprovalQuery,
  input: PersistConnectionApprovalInput,
): Promise<Record<string, unknown>> {
  const result = await query(
    `WITH inserted_approval AS (
       INSERT INTO connection_approvals
         (id,connection_id,requested_by,scope,action,related_task_id)
       VALUES($1,$2,$3,$4::jsonb,$5,$7)
       RETURNING *
     ), inserted_event AS (
       INSERT INTO connection_events(id,connection_id,event_type,actor,details)
       SELECT
         $6,
         approval.connection_id,
         'approval_requested',
         $3,
         jsonb_build_object(
           'approvalId', approval.id,
           'action', $5::text,
           'scope', $4::jsonb,
           'taskId', $7::text
         )
       FROM inserted_approval AS approval
       RETURNING id
     )
     SELECT approval.*
     FROM inserted_approval AS approval
     INNER JOIN inserted_event AS event ON TRUE`,
    [
      input.approvalId,
      input.connectionId,
      input.requestedBy,
      JSON.stringify(input.scope),
      input.action,
      input.eventId,
      input.relatedTaskId ?? null,
    ],
  );

  if (!result.rows[0]) {
    throw new Error('Connection approval and its audit event were not persisted.');
  }
  return result.rows[0];
}

/** Authorization of a registered connection is independent of a task's approval. */
export function isConnectionAuthorizationCurrent(
  connection: { status: unknown; expiresAt?: unknown } | null | undefined,
  now = Date.now(),
): boolean {
  if (!connection || connection.status !== 'authorized' || !Number.isFinite(now)) return false;
  if (connection.expiresAt === null) return true; // Explicit non-expiring registry authorization.
  if (typeof connection.expiresAt !== 'string' || !connection.expiresAt.trim()) return false;
  const expiry = Date.parse(connection.expiresAt);
  return Number.isFinite(expiry) && expiry > now;
}

/** Unrecognized risk values and missing approval flags fail closed. */
export function connectionRequiresHumanApproval(
  connection: { requiresHumanApproval?: unknown; risk?: unknown },
): boolean {
  return connection.requiresHumanApproval !== false || (connection.risk !== 'low' && connection.risk !== 'medium');
}

/** The approval request created for a task contains exactly that task's capability. */
export function matchesAgentTaskApprovalScope(scope: unknown, capability: unknown): boolean {
  return typeof capability === 'string' && capability.trim().length > 0
    && Array.isArray(scope) && scope.length === 1 && scope[0] === capability;
}

export type ConnectionApprovalDecision = 'approved' | 'rejected';

/**
 * Record the owner's decision and its audit event in one PostgreSQL statement. Only one caller can
 * win. For a task still waiting after an interruption, `resume` can reclaim an approval after a
 * minute or read back the same owner's rejection without creating another audit event.
 */
export async function decideConnectionApprovalAtomically(
  query: ConnectionApprovalQuery,
  input: { approvalId: string; eventId: string; decision: ConnectionApprovalDecision; decidedBy: string; resume?: boolean },
): Promise<Record<string, unknown> | null> {
  const result = await query(
    `WITH decided AS (
       UPDATE connection_approvals
       SET status = $2, decided_by = $3, decided_at = NOW()
       WHERE id = $1
         AND (status = 'pending'
              OR ($5::boolean AND $2 = 'approved' AND status = 'approved'
                  AND decided_by = $3 AND action = 'agent-task' AND related_task_id IS NOT NULL
                  AND decided_at < NOW() - INTERVAL '1 minute'))
       RETURNING *
     ), inserted_event AS (
       INSERT INTO connection_events(id,connection_id,event_type,actor,details)
       SELECT $4, decided.connection_id, 'approval_' || $2, $3,
         jsonb_build_object('approvalId', decided.id, 'action', decided.action, 'taskId', decided.related_task_id)
       FROM decided
       RETURNING id
     )
     SELECT decided.* FROM decided INNER JOIN inserted_event ON TRUE`,
    [input.approvalId, input.decision, input.decidedBy, input.eventId, input.resume === true],
  );
  if (result.rows[0]) return result.rows[0];
  if (input.resume !== true || input.decision !== 'rejected') return null;

  // The decision may have committed just before the waiting task update failed.
  // Return the original rejection so the route can finish that update without dispatching.
  const prior = await query(
    `SELECT * FROM connection_approvals
     WHERE id = $1 AND decided_by = $2 AND status = 'rejected'
       AND action = 'agent-task' AND related_task_id IS NOT NULL`,
    [input.approvalId, input.decidedBy],
  );
  return prior.rows[0] ?? null;
}

/** Cache successful schema initialization and allow a failed attempt to retry. */
export function createMemoizedAsyncInitializer(initializer: () => Promise<unknown>): () => Promise<void> {
  let initialization: Promise<void> | null = null;
  return () => {
    if (initialization) return initialization;
    initialization = Promise.resolve()
      .then(initializer)
      .then(() => undefined)
      .catch((error) => {
        initialization = null;
        throw error;
      });
    return initialization;
  };
}
