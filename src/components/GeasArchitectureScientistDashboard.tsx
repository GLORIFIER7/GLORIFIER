import React, { useEffect, useRef, useState } from 'react';
import { decodeGeasDashboard, type GeasDashboardSnapshot } from '../lib/governance/geas-dashboard-adapter';

export function GeasArchitectureScientistDashboard() {
  const [snapshot, setSnapshot] = useState<GeasDashboardSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const request = useRef<AbortController | null>(null);

  const load = async () => {
    if (!mounted.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const current = () => request.current === controller && !controller.signal.aborted;
    setLoading(true);
    try {
      const r = await fetch('/api/governance/geas/architecture', {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (r.status === 401) {
        if (!current()) return;
        setSnapshot(null);
        setError('Sign in again to view architecture evidence');
        return;
      }
      const data = decodeGeasDashboard(r.ok, await r.json());
      if (!current()) return;
      if (!data) throw new Error('Architecture evidence unavailable');
      setSnapshot(data);
      setError('');
    } catch {
      if (!current()) return;
      setSnapshot(null);
      setError('Architecture evidence unavailable');
    } finally {
      if (current()) setLoading(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      request.current?.abort();
      request.current = null;
    };
  }, []);

  const runScan = async () => {
    setScanning(true);
    try {
      const r = await fetch('/api/governance/geas/architecture/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Scan failed');
      await load();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Scan failed');
    } finally {
      if (mounted.current) setScanning(false);
    }
  };

  const scan = snapshot?.scan;
  const responses = scan?.sourceResponses;

  if (loading) return <div className="p-6 text-sm opacity-70">Loading GEAS architecture intelligence…</div>;

  return (
    <div className="space-y-5 p-4 md:p-6">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <div className="text-xs uppercase tracking-[0.2em] opacity-50">GEAS Enterprise Architecture Scientist</div>
          <h1 className="mt-1 text-2xl font-semibold">Architecture Intelligence</h1>
          <p className="mt-1 max-w-3xl text-sm opacity-65">Evidence-linked patterns, source responses, architecture drift and governed recommendations. Evidence links and implementation status require independent review. Read-only scanning; irreversible production changes are never executed.</p>
        </div>
        <button onClick={() => void runScan()} disabled={scanning} className="rounded-lg border px-4 py-2 text-sm disabled:opacity-50">
          {scanning ? 'Scanning…' : 'Run source scan'}
        </button>
      </div>

      {error && <div className="rounded-lg border border-red-500/30 p-3 text-sm text-red-300">{error}</div>}

      <div className="grid gap-3 md:grid-cols-4">
        <Metric label="Patterns" value={String(snapshot?.patterns?.length ?? 'Unknown')} />
        <Metric label="Controls" value={String(snapshot?.controlCount ?? 'Unknown')} />
        <Metric label="Sources responding" value={responses ? `${responses.responding}/${responses.total}` : 'Unknown'} />
        <Metric label="Drift findings" value={String(scan?.findings?.length ?? 'Unknown')} />
      </div>

      <section className="rounded-xl border p-4">
        <div className="mb-3 text-sm font-medium">Architecture drift</div>
        <div className="space-y-2">
          <p className="text-xs opacity-65">
            {scan ? `Reported scan completed ${scan.completedAt}. Findings are not verified compliance claims.`
              : 'No completed scan evidence available.'}
          </p>
          {scan && !scan.findings && <p className="text-sm opacity-70">Findings unavailable.</p>}
          {scan?.findings?.length === 0 && <p className="text-sm opacity-70">This scan reported no findings.</p>}
          {scan?.findings?.map(d => (
            <div key={d.id} className="grid gap-2 rounded-lg border p-3 md:grid-cols-[120px_1fr]">
              <div className="text-xs uppercase opacity-55">{d.status} · {d.severity}</div>
              <div>
                <div className="text-sm font-medium">{d.controlId}</div>
                <div className="mt-1 text-sm opacity-70">{d.recommendation}</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-xl border p-4">
        <div className="mb-3 text-sm font-medium">Configured pattern registry · evidence review required</div>
        <div className="space-y-2">
          {!snapshot?.patterns && <p className="text-sm opacity-70">Configured patterns unavailable.</p>}
          {snapshot?.patterns?.map(p => (
            <div key={p.id} className="rounded-lg border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-medium">{p.title}</div>
                <span className="text-xs opacity-50">{p.domain}</span>
              </div>
              <div className="mt-1 text-sm opacity-70">{p.pattern}</div>
              {p.evidenceUrl && <a className="mt-2 inline-block text-xs underline opacity-60" href={p.evidenceUrl} target="_blank" rel="noreferrer">Evidence source</a>}
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-xl border p-4">
        <div className="mb-3 text-sm font-medium">GEAS operating invariants</div>
        <ul className="grid gap-2 text-sm opacity-75 md:grid-cols-2">
          <li>• Observed facts, analysis and recommendations remain distinct.</li>
          <li>• Missing evidence remains UNKNOWN.</li>
          <li>• Human authority remains final.</li>
          <li>• Provider substitution remains possible by design.</li>
          <li>• Policy is explicit and machine-evaluable where applicable.</li>
          <li>• Irreversible external actions require approval.</li>
        </ul>
      </section>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return <div className="rounded-xl border p-4"><div className="text-xs uppercase opacity-50">{label}</div><div className="mt-2 text-xl font-semibold">{value}</div></div>;
}
