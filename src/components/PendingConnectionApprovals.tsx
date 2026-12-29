import React, { useCallback, useEffect, useState } from 'react';
import { approvalOutcome, listReadProblem } from '../lib/screen-results';

export type PendingApproval = {
  id: string;
  connectionId: string;
  connectionName: string | null;
  requestedBy: string;
  action: string;
  scope: string[];
  relatedTaskId: string | null;
  createdAt: string;
  /** What another agent wrote, shown as text and never followed. */
  request?: string;
};

type WaitingA2ATask = { id: string; requesterAgentId: string; capability: string; objective: string; input?: unknown; createdAt: string };

/** A request that another agent sent over A2A, in the shape of the other approval requests. */
export const a2aApproval = (task: WaitingA2ATask): PendingApproval => ({
  id: task.id, connectionId: 'a2a', connectionName: `Request from ${task.requesterAgentId}`, requestedBy: task.requesterAgentId,
  action: 'a2a-task', scope: [task.capability], relatedTaskId: task.id, createdAt: task.createdAt,
  request: task.objective + (task.input == null ? '' : `\n\n${JSON.stringify(task.input, null, 2)}`),
});

export const decisionRoute = (approval: PendingApproval): string => approval.action === 'a2a-task'
  ? `/api/a2a/tasks/${encodeURIComponent(approval.id)}/decision`
  : `/api/connections/approvals/${encodeURIComponent(approval.id)}/decision`;

async function readList<T>(route: string, field: string, name: string): Promise<T[]> {
  const response = await fetch(route, { cache: 'no-store' });
  // Only the owner decides; for everyone else the list is simply not part of the screen.
  if (response.status === 401 || response.status === 403) return [];
  if (!response.ok) throw new Error(listReadProblem(response.status, name));
  return (await response.json())[field] || [];
}

type ListProps = {
  approvals: PendingApproval[];
  busy: string | null;
  onDecide: (approval: PendingApproval, decision: 'approved' | 'rejected') => void;
};

export const PendingApprovalList: React.FC<ListProps> = ({ approvals, busy, onDecide }) => (
  <ul className="grid gap-3">
    {approvals.map((approval) => {
      const name = approval.connectionName || approval.connectionId;
      const subject = approval.action === 'a2a-task' ? `the request from ${approval.requestedBy}` : `the request for ${name}`;
      const approveLabel = approval.relatedTaskId ? 'Approve and run' : 'Approve';
      return (
        <li key={approval.id} className="rounded-sm border border-amber-500/30 bg-slate-900/50 p-4">
          <div className="font-semibold">{name}</div>
          <p className="mt-1 text-xs text-slate-400">
            {approval.requestedBy} asks for: {approval.scope.join(', ') || approval.action}.{' '}
            {approval.relatedTaskId ? 'Approving runs the waiting task once.' : 'Approving records your decision and runs nothing.'}
          </p>
          {approval.request && <pre tabIndex={0} role="region" aria-label={`Text of ${subject}`} className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-slate-800 p-2 text-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300">{approval.request}</pre>}
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={busy === approval.id} onClick={() => onDecide(approval, 'approved')} aria-label={`${approveLabel} ${subject}`} className="min-h-11 rounded-sm border border-emerald-500/30 px-3 text-xs text-emerald-300 disabled:opacity-50">
              {approveLabel}
            </button>
            <button type="button" disabled={busy === approval.id} onClick={() => onDecide(approval, 'rejected')} aria-label={`Reject ${subject}`} className="min-h-11 rounded-sm border border-slate-700 px-3 text-xs text-slate-300 disabled:opacity-50">
              Reject
            </button>
          </div>
        </li>
      );
    })}
  </ul>
);

/** The owner's open approval requests. Shows nothing while there are none. */
export const PendingConnectionApprovals: React.FC<{ refreshKey?: number }> = ({ refreshKey = 0 }) => {
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    // One list that cannot be read must not hide the other.
    const lists = await Promise.allSettled([
      readList<PendingApproval>('/api/connections/approvals', 'approvals', 'the approval requests'),
      readList<WaitingA2ATask>('/api/a2a/approvals', 'tasks', 'the requests from other agents').then((tasks) => tasks.map(a2aApproval)),
    ]);
    setApprovals(lists.flatMap((list) => list.status === 'fulfilled' ? list.value : []));
    const failed = lists.find((list) => list.status === 'rejected');
    if (failed) setMessage(failed.reason instanceof Error ? failed.reason.message : 'Unable to load the approval requests');
  }, []);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const decide = async (approval: PendingApproval, decision: 'approved' | 'rejected') => {
    setBusy(approval.id);
    setMessage('');
    try {
      const response = await fetch(decisionRoute(approval), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }),
      });
      setMessage(approvalOutcome(decision, response.ok, await response.json().catch(() => ({}))));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The decision could not be sent');
    } finally {
      setBusy(null);
      await load();
    }
  };

  if (!approvals.length && !message) return null;
  return (
    <section aria-label="Approval requests" className="space-y-3">
      <h3 className="text-sm font-bold">Waiting for your decision</h3>
      {message && <div role="status" className="rounded-sm border border-slate-800 p-3 text-xs">{message}</div>}
      <PendingApprovalList approvals={approvals} busy={busy} onDecide={(approval, decision) => void decide(approval, decision)} />
    </section>
  );
};
