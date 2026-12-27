import React, { useEffect, useState } from 'react';
import { Cpu, Play, Pause, ShieldCheck, RefreshCw } from 'lucide-react';
import { listReadProblem } from '../lib/screen-results';

type Snapshot = {
  status: string;
  mode: string;
  cadence: string;
  cyclesCompleted: number;
  providers: Array<{ id: string; name: string; kind: string; enabled: boolean; healthy: boolean }>;
  safety: { humanAuthorizationRequiredForCompute: boolean; custody: string; automaticFundMovement: boolean; guaranteedReturns: boolean };
  lastCycle: { completedAt: string; status: string; providersUsed: string[]; workQueued: number; estimatedRevenueUsd: number | null; verifiedRevenueUsd: number | null } | null;
};

export const AgentMinerDashboard: React.FC = () => {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [readProblem, setReadProblem] = useState('');
  const load = async () => {
    try {
      const r = await fetch('/api/agent-miner/status', { cache: 'no-store' });
      if (!r.ok) throw new Error(listReadProblem(r.status, 'the Agent Miner status'));
      setSnapshot(await r.json());
      setReadProblem('');
    } catch (error) {
      // An old answer says nothing about now.
      setSnapshot(null);
      setReadProblem(error instanceof Error ? error.message : 'The Agent Miner status could not be read.');
    }
  };
  useEffect(() => { void load(); const id = window.setInterval(() => void load(), 30000); return () => window.clearInterval(id); }, []);
  const run = async (path: string, body?: object) => {
    setBusy(true);
    try {
      const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data?.ok === false) throw new Error(data?.error || 'Agent Miner request was not confirmed.');
      setActionError(null);
      await load();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Agent Miner request unavailable.');
    } finally { setBusy(false); }
  };
  const s = snapshot;
  // A degraded miner keeps its timer and recovers on its own, so it can be paused too.
  const active = s?.status === 'RUNNING' || s?.status === 'DEGRADED';
  return <section className="space-y-5">
    <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
      <div><div className="flex items-center gap-2"><Cpu className="h-5 w-5 text-emerald-400"/><h2 className="text-xl font-semibold">Agent Miner</h2><span className="text-[10px] uppercase tracking-wider border border-slate-700 px-2 py-1 rounded text-slate-400">{!s ? 'STATUS NOT READ' : active ? `${s.status} (reported)` : 'NOT RUNNING'}</span></div>
      <p className="text-xs text-slate-500 mt-1">Provider-neutral orchestration status. No mining hashrate or earnings are implied; actual compute requires explicit authorization.</p></div>
      <div className="flex gap-2">
        <button disabled={busy} onClick={() => void run('/api/agent-miner/run')} className="inline-flex items-center gap-2 rounded-md border border-slate-700 px-3 py-2 text-xs hover:bg-slate-900"><RefreshCw className="h-4 w-4"/>Run cycle</button>
        <button disabled={busy || !s} onClick={() => void run('/api/agent-miner/control', { running: !active, mode: 'intelligence' })} className="inline-flex items-center gap-2 rounded-md border border-emerald-500/30 px-3 py-2 text-xs text-emerald-300 hover:bg-emerald-500/10">{active ? <Pause className="h-4 w-4"/> : <Play className="h-4 w-4"/>}{active ? 'Pause' : 'Start'}</button>
      </div>
    </div>
    {readProblem && <div role="alert" className="rounded-md border border-amber-500/30 bg-amber-950/20 p-3 text-xs text-amber-200">{readProblem}</div>}
    {actionError && <div role="alert" className="rounded-md border border-amber-500/30 bg-amber-950/20 p-3 text-xs text-amber-200">{actionError}</div>}
    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
      {[['Status', s?.status || (readProblem ? 'NOT READ' : 'Loading')], ['Mode', s?.mode || '—'], ['Cycles', s?.cyclesCompleted ?? '—'], ['Cadence', s?.cadence || '—']].map(([k,v]) => <div key={String(k)} className="rounded-md border border-slate-800 bg-slate-900/40 p-4"><div className="text-[10px] uppercase text-slate-500">{k}</div><div className="mt-1 text-lg font-semibold">{String(v)}</div></div>)}
    </div>
    <div className="rounded-md border border-slate-800 p-4">
      <div className="flex items-center gap-2 text-sm font-medium"><ShieldCheck className="h-4 w-4 text-emerald-400"/>Governance boundary</div>
      <div className="mt-2 grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px] text-slate-400">
        {s ? <>
          <span>Compute authorization: {s.safety.humanAuthorizationRequiredForCompute ? 'Required' : 'Not required'}</span>
          <span>Custody: {s.safety.custody}</span><span>Auto fund movement: {s.safety.automaticFundMovement ? 'Enabled' : 'Disabled'}</span><span>Guaranteed returns: {s.safety.guaranteedReturns ? 'Claimed' : 'None'}</span>
        </> : <span className="col-span-full">Shown once the status was read.</span>}
      </div>
    </div>
    <div className="rounded-md border border-slate-800 overflow-hidden">
      <div className="px-4 py-3 text-xs font-semibold uppercase tracking-wider text-slate-500">Federated intelligence & compute</div>
      <div className="divide-y divide-slate-800">{(s?.providers || []).map(p => <div key={p.id} className="px-4 py-3 flex items-center justify-between"><div><div className="text-sm">{p.name}</div><div className="text-[10px] text-slate-500">{p.kind}</div></div><div className="text-[10px] uppercase text-slate-500">{p.enabled ? (p.healthy ? 'healthy' : 'enabled / unverified') : 'disabled'}</div></div>)}</div>
    </div>
    <div className="text-[11px] text-slate-500">AI models contribute intelligence and orchestration; they do not create physical mining hashrate. No evidence means no verified revenue.</div>
  </section>;
};
