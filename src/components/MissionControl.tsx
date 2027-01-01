import React, { useCallback, useEffect, useState } from 'react';
import {
  isOpenMission, missionStatus, missionVerdict, reusedKeyMessage, stageName, stageState, unsettledSteps,
  type MissionReport, type MissionSummary,
} from '../lib/mission-screen';
import { listReadProblem } from '../lib/screen-results';

const button = 'min-h-11 rounded-sm border border-slate-700 px-3 text-xs text-slate-200 hover:bg-slate-900 disabled:opacity-50';
const field = 'mt-1 block w-full rounded-sm border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100';

class RefusedRequest extends Error {
  constructor(message: string, readonly code?: unknown) {
    super(message);
  }
}

async function request(path: string, body?: object) {
  const response = await fetch('/api/autopilot/missions' + path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { cache: 'no-store' });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new RefusedRequest(answer.error || listReadProblem(response.status, 'the missions'), answer.code);
  return answer;
}

type ReportProps = {
  report: MissionReport;
  busy: boolean;
  onCancel: (reason: string) => void;
  onReconcile: (decisions: Array<{ stepId: string; outcome: string; evidenceRef: string }>) => void;
  onReview: (decision: 'accepted' | 'rejected') => void;
};

/** The report of one mission, and the decisions that its present state allows. */
export const MissionReportView: React.FC<ReportProps> = ({ report, busy, onCancel, onReconcile, onReview }) => {
  const [reason, setReason] = useState('');
  const [findings, setFindings] = useState<Record<string, { outcome: string; evidenceRef: string } | undefined>>({});
  const open = unsettledSteps(report);
  const ready = open.every(step => findings[step.id]?.outcome && findings[step.id]?.evidenceRef.trim());
  const update = (id: string, change: Partial<{ outcome: string; evidenceRef: string }>) =>
    setFindings(current => ({ ...current, [id]: { outcome: '', evidenceRef: '', ...current[id], ...change } }));
  return (
    <div className="mt-3 space-y-3 border-t border-slate-800 pt-3">
      <p className="text-xs text-slate-300">{missionVerdict(report)}</p>
      <ul className="space-y-1 text-xs">
        {report.stages.map(entry => (
          <li key={entry.stage}><strong>{stageName(entry.stage)}:</strong> {stageState(entry.state)}. <span className="text-slate-400">{entry.detail}</span></li>
        ))}
      </ul>
      {open.length > 0 && (
        <fieldset className="space-y-3 rounded-sm border border-amber-500/30 p-3">
          <legend className="px-1 text-xs font-bold">What happened to these steps?</legend>
          {open.map(step => (
            <fieldset key={step.id} className="min-w-0 space-y-1 text-xs">
              <legend className="font-semibold">{step.objective}</legend>
              <label className="mr-4 inline-flex min-h-11 items-center gap-2"><input type="radio" aria-label={`It happened for step ${step.id}`} name={`${report.missionId}-${step.id}`} onChange={() => update(step.id, { outcome: 'effect-confirmed' })} />It happened</label>
              <label className="inline-flex min-h-11 items-center gap-2"><input type="radio" aria-label={`It did not happen for step ${step.id}`} name={`${report.missionId}-${step.id}`} onChange={() => update(step.id, { outcome: 'effect-absent' })} />It did not happen</label>
              <label className="block">Where you saw that<input aria-label={`Where you saw that for step ${step.id}`} className={field} value={findings[step.id]?.evidenceRef ?? ''} onChange={event => update(step.id, { evidenceRef: event.target.value })} /></label>
            </fieldset>
          ))}
          <button type="button" className={button} disabled={busy || !ready} onClick={() => onReconcile(open.map(step => ({ stepId: step.id, outcome: findings[step.id]!.outcome, evidenceRef: findings[step.id]!.evidenceRef })))}>Settle these steps</button>
        </fieldset>
      )}
      {!report.final && (
        <div className="text-xs">
          <label className="block">Why should this mission stop?<input className={field} value={reason} onChange={event => setReason(event.target.value)} /></label>
          <button type="button" className={`${button} mt-2`} disabled={busy || !reason.trim()} onClick={() => onCancel(reason)}>Cancel mission</button>
        </div>
      )}
      {report.final && report.outstanding.includes('independent-review') && (
        <div className="space-y-2 text-xs">
          <p className="text-slate-400">Only another administrator can review this mission, not the person who asked for it or closed it.</p>
          <button type="button" className={`${button} mr-2`} disabled={busy} onClick={() => onReview('accepted')}>Accept this report</button>
          <button type="button" className={button} disabled={busy} onClick={() => onReview('rejected')}>Reject this report</button>
        </div>
      )}
    </div>
  );
};

type ReportButtonProps = {
  available: boolean;
  selected: boolean;
  busy: boolean;
  title: string;
  onRead: () => void;
};

export const MissionReportButton: React.FC<ReportButtonProps> = ({ available, selected, busy, title, onRead }) => {
  if (!available) return null;
  const label = selected ? 'Refresh report' : 'Open report';
  return (
    <button type="button" className={`${button} mt-3`} disabled={busy} onClick={onRead}
      aria-label={`${label} for ${title}`}>{label}</button>
  );
};

type MissionListProps = {
  missions: MissionSummary[];
  closeoutAvailable: boolean;
  report: MissionReport | null;
  busy: boolean;
  onRead: (id: string) => void;
  onDecide: (path: string, body: object) => void;
};

function missionListAnswer(answer: unknown) {
  const payload = answer as { ok?: boolean; missions?: MissionSummary[]; control?: { closeoutAvailable?: boolean } } | null;
  if (payload?.ok !== true || !Array.isArray(payload.missions)) throw new Error('The mission list was not confirmed.');
  return { missions: payload.missions, closeoutAvailable: payload.control?.closeoutAvailable === true };
}

function reportForMission(report: MissionReport | null, missionId: string, available: boolean) {
  return available && report?.missionId === missionId ? report : null;
}

function openMissionError(mission: MissionSummary) {
  return isOpenMission(mission.status) ? mission.lastError : null;
}

/** Render a report only for the selected mission after a successful list read. */
const MissionCard: React.FC<Omit<MissionListProps, 'missions'> & { mission: MissionSummary }> =
  ({ mission, closeoutAvailable, report, busy, onRead, onDecide }) => {
    const visibleReport = reportForMission(report, mission.id, closeoutAvailable);
    const lastError = openMissionError(mission);
    return (
      <article className="rounded-sm border border-slate-800 bg-slate-900/50 p-4">
        <div className="font-semibold">{mission.title}</div>
        <p className="mt-1 text-xs text-slate-400">{missionStatus(mission.status)} · {new Date(mission.updatedAt).toLocaleString()} · <span className="break-all">{mission.id}</span></p>
        {lastError && <p className="mt-1 text-xs text-amber-200">{lastError}</p>}
        <MissionReportButton available={closeoutAvailable} selected={Boolean(visibleReport)} busy={busy} title={mission.title} onRead={() => onRead(mission.id)} />
        {visibleReport && (
          <MissionReportView key={visibleReport.reportSha256} report={visibleReport} busy={busy}
            onCancel={reason => onDecide('cancel', { reason })}
            onReconcile={decisions => onDecide('reconcile', { decisions })}
            onReview={decision => onDecide('review', { decision, reportSha256: visibleReport.reportSha256 })} />
        )}
      </article>
    );
  };

/** This component is mounted only after the server confirms the mission list. */
const MissionList: React.FC<MissionListProps> = ({ missions, ...props }) => (
  <>
    {!props.closeoutAvailable && <p className="text-sm text-slate-400">Mission reports and close-out actions are unavailable on this server.</p>}
    {missions.length === 0
      ? <p className="text-sm text-slate-400">No missions yet.</p>
      : missions.map(mission => <MissionCard key={mission.id} mission={mission} {...props} />)}
  </>
);

/** Ask for a mission, follow it, stop it and read its report. The server allows this for the owner only. */
export const MissionControl: React.FC = () => {
  // The last confirmed list. Null until the server confirms one, and again once it refuses or answers wrongly.
  const [missions, setMissions] = useState<MissionSummary[] | null>(null);
  const [closeoutAvailable, setCloseoutAvailable] = useState(false);
  const [report, setReport] = useState<MissionReport | null>(null);
  const [objective, setObjective] = useState('');
  // Kept until the server accepts the request, so sending it again cannot create a second mission.
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const answer = missionListAnswer(await request(''));
      setMissions(answer.missions);
      setCloseoutAvailable(answer.closeoutAvailable);
      if (!answer.closeoutAvailable) setReport(null);
      setProblem('');
    } catch (error) {
      setMissions(null);
      setCloseoutAvailable(false);
      setReport(null);
      setProblem(error instanceof Error ? error.message : 'The missions could not be read.');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (work: () => Promise<string>) => {
    setBusy(true);
    setMessage('');
    try {
      setMessage(await work());
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The request was not confirmed.');
    } finally {
      setBusy(false);
    }
  };
  const create = () => act(async () => {
    try {
      await request('', { idempotencyKey: requestKey, objective });
    } catch (error) {
      const reused = error instanceof RefusedRequest ? reusedKeyMessage(error.code) : null;
      if (!reused) throw error;
      setRequestKey(crypto.randomUUID());
      return reused;
    }
    setObjective('');
    setRequestKey(crypto.randomUUID());
    return 'Mission accepted. It starts only after its exact ID is approved on the server.';
  });
  const read = (id: string) => act(async () => {
    setReport((await request(`/${encodeURIComponent(id)}/report`)).report);
    return '';
  });
  const decide = (path: string, body: object) => act(async () => {
    const answer = await request(`/${encodeURIComponent(report!.missionId)}/${path}`, body);
    setReport(answer.report);
    return missionVerdict(answer.report);
  });

  const refresh = () => {
    setMessage('');
    return load();
  };
  // A refresh keeps the confirmed list on the screen, because taking it away would drop what the owner has typed.
  // Nothing can be sent until the new answer is here.
  const waiting = busy || loading;
  return (
    <section aria-label="Missions" className="mt-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-bold">Missions</h2>
        <button type="button" className={button} disabled={waiting} onClick={refresh}>Refresh missions</button>
      </div>
      {[problem, message].filter(Boolean).map(line => <div key={line} role="status" className="rounded-sm border border-slate-800 p-3 text-xs">{line}</div>)}
      {missions && (
        <>
          <div className="text-xs">
            <label className="block">What should be done?<textarea className={field} rows={3} maxLength={20_000} value={objective} onChange={event => setObjective(event.target.value)} /></label>
            <button type="button" className={`${button} mt-2`} disabled={waiting || !objective.trim()} onClick={create}>Ask for this mission</button>
          </div>
          <MissionList missions={missions} closeoutAvailable={closeoutAvailable} report={report} busy={waiting} onRead={read} onDecide={decide} />
        </>
      )}
    </section>
  );
};
