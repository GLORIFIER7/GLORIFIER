import React, { useEffect, useState } from 'react';
import { RefreshCw, Server, ShieldCheck, Trash2 } from 'lucide-react';
import { LINUX_HOST_AGENT_ACTIONS } from '../lib/linux-host-agent-contract';
import {
  linuxHostEnvironment, linuxHostProblem, linuxHostReceiptLines, linuxHostState,
  type LinuxHost, type LinuxHostReceipt,
} from '../lib/linux-host-control';
import { isKnownEmpty } from '../lib/screen-results';

const INSTALL_GUIDE = 'https://github.com/GLORIFIER7/GLORIFIER/blob/main/agents/linux-host-agent/README.md';
const button = 'rounded-sm border border-slate-700 px-3 py-2 text-xs text-slate-200 hover:bg-slate-900 disabled:opacity-50';
const field = 'mt-1 block w-full rounded-sm border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100';

async function request(path: string, body?: object) {
  const response = await fetch('/api/linux/runtimes' + path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { cache: 'no-store' });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(linuxHostProblem(response.status, answer));
  return answer;
}

/** Enroll, check and revoke Linux hosts. The server decides who may: every request here is owner-only there. */
export const LinuxHostControl: React.FC = () => {
  const [hosts, setHosts] = useState<LinuxHost[]>([]);
  const [receipts, setReceipts] = useState<Record<string, LinuxHostReceipt[]>>({});
  const [loading, setLoading] = useState(true);
  const [allowed, setAllowed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [message, setMessage] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [architecture, setArchitecture] = useState('x86_64');
  const [environment, setEnvironment] = useState('');
  const [revoking, setRevoking] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      setHosts((await request('')).runtimes || []);
      setProblem('');
      setAllowed(true);
    } catch (error) {
      setAllowed(false);
      setProblem(error instanceof Error ? error.message : 'The Linux hosts could not be read.');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);

  const act = async (work: () => Promise<string>) => {
    setBusy(true);
    setMessage('');
    try {
      setMessage(await work());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The request was not confirmed.');
    } finally {
      setBusy(false);
    }
  };

  const enroll = () => act(async () => {
    const enrolled = await request('/enroll', { displayName, architecture });
    const apiOrigin = (import.meta.env.VITE_API_BASE_URL || '').trim().replace(/\/$/, '') || window.location.origin;
    setEnvironment(linuxHostEnvironment(apiOrigin, enrolled.runtimeId, enrolled.token));
    setDisplayName('');
    await load();
    return 'Host enrolled. It is not online until its agent sends a heartbeat.';
  });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(environment);
      setMessage('Copied. Paste it only on the host. The token stays on your clipboard until you copy something else.');
    } catch {
      // Also reached where the browser offers no clipboard at all.
      setMessage('Copying is blocked here. Select the lines by hand.');
    }
  };
  const readReceipts = async (id: string) => {
    const { tasks } = await request(`/${encodeURIComponent(id)}/tasks`);
    setReceipts(current => ({ ...current, [id]: tasks || [] }));
  };
  const diagnose = (id: string, action: string) => act(async () => {
    await request(`/${encodeURIComponent(id)}/tasks`, { action });
    await readReceipts(id);
    return `${action} approved. The host asks for work about every 15 seconds, so press Results after that.`;
  });
  const revoke = (id: string) => act(async () => {
    await request(`/${encodeURIComponent(id)}/revoke`, {});
    setRevoking('');
    await load();
    return 'Host revoked. Its token no longer works and its open tasks are cancelled.';
  });

  return (
    <section aria-labelledby="linux-hosts-title" className="mt-8 space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Server className="h-5 w-5 text-emerald-300" />
            <h2 id="linux-hosts-title" className="text-xl font-bold">Linux hosts</h2>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Three fixed read-only checks, no commands. A host is proven only by a fresh heartbeat and a result it returned.
          </p>
        </div>
        <button onClick={() => void load()} aria-busy={loading} className="inline-flex items-center gap-2 py-2 text-xs text-slate-400">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />{loading ? 'Reading hosts' : 'Refresh hosts'}
        </button>
      </div>

      {problem && <div role="status" className="rounded-sm border border-slate-800 p-3 text-xs">{problem}</div>}
      {message && <div role="status" className="rounded-sm border border-slate-800 p-3 text-xs">{message}</div>}

      {allowed && <form
        onSubmit={event => { event.preventDefault(); void enroll(); }}
        className="grid gap-3 rounded-sm border border-slate-800 p-4 sm:grid-cols-[1fr_auto_auto] sm:items-end"
      >
        <label className="text-xs text-slate-400">Host name
          <input required maxLength={80} value={displayName} onChange={event => setDisplayName(event.target.value)} className={field} />
        </label>
        <label className="text-xs text-slate-400">Processor
          <select value={architecture} onChange={event => setArchitecture(event.target.value)} className={field}>
            <option value="x86_64">x86_64 (Intel, AMD)</option>
            <option value="aarch64">aarch64 (ARM)</option>
          </select>
        </label>
        <button type="submit" disabled={busy} className={button}>Enroll host</button>
      </form>}

      {environment && (
        <div className="rounded-sm border border-amber-500/40 p-4 text-xs">
          <p className="text-amber-200">
            Copy these three lines into the agent's environment file now. The token is shown once, and anyone who has it can answer as this host.
          </p>
          <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all rounded-sm bg-slate-950 p-3 text-slate-200">{environment}</pre>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button onClick={() => void copy()} className={button}>Copy lines</button>
            <button onClick={() => setEnvironment('')} className={button}>I saved them, hide</button>
            <a href={INSTALL_GUIDE} target="_blank" rel="noopener noreferrer" className="text-emerald-300 underline">How to start the agent</a>
          </div>
        </div>
      )}

      {isKnownEmpty({ loading, problem, count: hosts.length }) && (
        <div className="rounded-sm border border-slate-800 p-6 text-sm text-slate-400">No Linux host is enrolled.</div>
      )}

      {hosts.map(host => (
        <article key={host.id} aria-label={host.displayName} className="rounded-sm border border-slate-800 bg-slate-900/50 p-4">
          <h3 className="font-semibold">{host.displayName}</h3>
          <p className="mt-1 text-xs text-slate-400">{linuxHostState(host, Date.now())} · {host.architecture}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {host.status === 'online' && LINUX_HOST_AGENT_ACTIONS.map(action => (
              <button key={action} disabled={busy} onClick={() => void diagnose(host.id, action)} className={button}>Run {action}</button>
            ))}
            <button
              disabled={busy}
              onClick={() => void act(async () => { await readReceipts(host.id); return ''; })}
              className={`${button} inline-flex items-center gap-1`}
            ><ShieldCheck className="h-3.5 w-3.5" />Results</button>
            {host.status !== 'revoked' && (
              <button
                disabled={busy}
                onClick={() => revoking === host.id ? void revoke(host.id) : setRevoking(host.id)}
                className={`${button} inline-flex items-center gap-1 text-red-300`}
              ><Trash2 className="h-3.5 w-3.5" />{revoking === host.id ? 'Press again to revoke' : 'Revoke'}</button>
            )}
          </div>
          {receipts[host.id] && (receipts[host.id].length === 0
            ? <p className="mt-3 text-xs text-slate-400">No check has been run on this host.</p>
            : <ul className="mt-3 space-y-2">
                {receipts[host.id].map(receipt => (
                  <li key={receipt.id} className="rounded-sm border border-slate-800 p-3 text-xs text-slate-300">
                    <strong>{receipt.action}</strong>
                    {linuxHostReceiptLines(receipt, Date.now()).map(line => <div key={line} className="mt-1 break-all">{line}</div>)}
                  </li>
                ))}
              </ul>)}
        </article>
      ))}
    </section>
  );
};
