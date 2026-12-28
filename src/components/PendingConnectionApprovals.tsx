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
};

type ListProps = {
  approvals: PendingApproval[];
  busy: string | null;
  onDecide: (approval: PendingApproval, decision: 'approved' | 'rejected') => void;
};

export const PendingApprovalList: React.FC<ListProps> = ({ approvals, busy, onDecide }) => (
  <ul className="grid gap-3">
    {approvals.map((approval) => {
      const name = approval.connectionName || approval.connectionId;
      const approveLabel = approval.relatedTaskId ? 'Approve and run' : 'Approve';
      return (
        <li key={approval.id} className="rounded-sm border border-amber-500/30 bg-slate-900/50 p-4">
          <div className="font-semibold">{name}</div>
          <p className="mt-1 text-xs text-slate-400">
            {approval.requestedBy} asks for: {approval.scope.join(', ') || approval.action}.{' '}
            {approval.relatedTaskId ? 'Approving runs the waiting task once.' : 'Approving records your decision and runs nothing.'}
          </p>
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={busy === approval.id} onClick={() => onDecide(approval, 'approved')} aria-label={`${approveLabel} the request for ${name}`} className="min-h-11 rounded-sm border border-emerald-500/30 px-3 text-xs text-emerald-300 disabled:opacity-50">
              {approveLabel}
            </button>
            <button type="button" disabled={busy === approval.id} onClick={() => onDecide(approval, 'rejected')} aria-label={`Reject the request for ${name}`} className="min-h-11 rounded-sm border border-slate-700 px-3 text-xs text-slate-300 disabled:opacity-50">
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
    try {
      const response = await fetch('/api/connections/approvals', { cache: 'no-store' });
      // Only the owner decides; for everyone else the list is simply not part of the screen.
      if (response.status === 401 || response.status === 403) return setApprovals([]);
      if (!response.ok) throw new Error(listReadProblem(response.status, 'the approval requests'));
      setApprovals((await response.json()).approvals || []);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to load the approval requests');
    }
  }, []);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const decide = async (approval: PendingApproval, decision: 'approved' | 'rejected') => {
    setBusy(approval.id);
    setMessage('');
    try {
      const response = await fetch(`/api/connections/approvals/${encodeURIComponent(approval.id)}/decision`, {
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
