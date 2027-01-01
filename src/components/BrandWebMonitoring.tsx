import React, { useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import { getSafeExternalUrl } from '../lib/safe-external-url';
import { isBrandPhrase, isBrandTermId, MAX_BRAND_PHRASE_LENGTH, MAX_MONITORED_TERMS } from '../lib/brand-monitor-contract.mjs';

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid brand record');
  return value;
}

// Each endpoint supplies part of a single display. No counts are available
// until all three have responded with usable records.
export async function loadBrandRecords(fetcher: typeof fetch = fetch) {
  const read = async (path: string): Promise<Record<string, unknown>[]> => {
    const response = await fetcher(path, {
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) throw new Error('Brand records unavailable');
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
      throw new Error('Invalid brand records');
    }
    return rows;
  };
  const [terms, observations, alerts] = await Promise.all([
    '/api/brand-monitor/terms', '/api/brand-monitor/observations', '/api/brand-monitor/alerts',
  ].map(read));
  return {
    terms: terms.flatMap(row => {
      if (!isBrandPhrase(row.term) || !isBrandTermId(row.id)) throw new Error('Invalid brand term');
      if (row.status === 'archived') return [];
      if (row.status !== 'monitored') throw new Error('Invalid brand term status');
      return [text(row.term)];
    }),
    openAlerts: alerts.filter(row => text(row.action_status) === 'pending').length,
    observations: observations.map(row => {
      const date = new Date(text(row.observedAt));
      if (!Number.isFinite(date.getTime()) || typeof row.confidence !== 'number' ||
          !Number.isFinite(row.confidence) || row.confidence < 0 || row.confidence > 1) {
        throw new Error('Invalid observation');
      }
      return {
        id: text(row.id), match: text(row.matched_text), source: text(row.source_name),
        url: getSafeExternalUrl(row.source_url), classification: text(row.classification),
        confidence: Math.round(row.confidence * 100), date: date.toLocaleString(),
      };
    }),
  };
}

export const BrandWebMonitoring: React.FC = () => {
  const [records, setRecords] = useState<Awaited<ReturnType<typeof loadBrandRecords>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [newTerm, setNewTerm] = useState('');
  const atCapacity = (records?.terms.length ?? 0) >= MAX_MONITORED_TERMS;
  const validPhrase = isBrandPhrase(newTerm);
  const invalidPhrase = newTerm.length > 0 && !validPhrase;

  async function refresh() {
    setBusy(true);
    setMessage('');
    try {
      setRecords(await loadBrandRecords());
    } catch {
      setRecords(null);
      setMessage('Monitoring records are unavailable. Try loading them again.');
    } finally {
      setBusy(false);
    }
  }

  async function add(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !records || atCapacity || !validPhrase) return;
    setBusy(true);
    setMessage('');
    try {
      const { authenticatedFetch } = await import('../lib/firebase');
      const response = await authenticatedFetch('/api/brand-monitor/terms', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ term: newTerm.trim(), termType: 'phrase' }),
      });
      if (response.status !== 201) throw new Error('Term not confirmed');
      const saved = await response.json();
      if (saved?.term !== newTerm.trim() || saved.status !== 'monitored') throw new Error('Invalid term receipt');
      setNewTerm('');
      await refresh();
    } catch {
      setRecords(null);
      setMessage('The new term could not be confirmed. Check access and reload the registry before retrying.');
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="brand-monitor-title" className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <h2 id="brand-monitor-title" className="text-lg font-semibold text-white">Brand monitoring</h2>
      <p className="text-sm text-slate-300">Review stored public observations. Check the workflow for scan times and coverage. Matches require human review.</p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={busy} onClick={refresh} className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-cyan-400 px-3 font-semibold text-slate-950 disabled:opacity-60">
          <RefreshCw aria-hidden="true" className="h-4 w-4" />
          {records ? 'Refresh records' : 'Load monitoring records'}
        </button>
        <a href="https://github.com/GLORIFIER7/GLORIFIER/actions/workflows/brand-web-monitor.yml" target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-2 text-cyan-300 underline">
          View scan workflow <ExternalLink aria-hidden="true" className="h-4 w-4" />
        </a>
      </div>
      <p role="status" className="text-sm text-amber-200">{busy ? 'Updating monitoring records…' : message}</p>
      {records && <>
        <p className="break-words text-sm text-slate-200">Monitored terms ({records.terms.length}) · {records.terms.join(', ') || 'None'}</p>
        <form onSubmit={add} className="flex flex-wrap items-end gap-2">
          <label className="grow text-sm text-slate-300">Add a phrase as the owner
            <input disabled={busy || atCapacity} value={newTerm} onChange={event => setNewTerm(event.target.value)}
              aria-invalid={invalidPhrase} aria-describedby={invalidPhrase || atCapacity ? 'brand-phrase-help' : undefined}
              className="mt-1 block min-h-11 w-full rounded-lg border border-slate-700 bg-slate-950 px-3" />
          </label>
          <button type="submit" disabled={busy || atCapacity || !validPhrase} className="min-h-11 rounded-lg bg-slate-800 px-4 text-white disabled:opacity-60">Add term</button>
          {(invalidPhrase || atCapacity) && <p id="brand-phrase-help" role="status" className="w-full text-sm text-amber-200">
            {atCapacity ? `The registry has reached the limit of ${MAX_MONITORED_TERMS} monitored terms.`
              : `Enter a phrase of up to ${MAX_BRAND_PHRASE_LENGTH} characters without double quotes, backslashes or control characters.`}
          </p>}
        </form>
        <p className="text-sm text-slate-300">Recent observations ({records.observations.length}) · Pending alerts in recent records ({records.openAlerts})</p>
        <ul className="divide-y divide-slate-800">
          {records.observations.map(item => <li key={item.id} className="break-words py-3 text-sm text-slate-300">
            <span className="text-white">{item.match}</span> · {item.date} · {item.classification} · {item.confidence}% confidence
            {item.url ? <a href={item.url} target="_blank" rel="noopener noreferrer" className="ml-2 text-cyan-300 underline">{item.source}</a> : ' · Source link unavailable'}
          </li>)}
        </ul>
      </>}
    </section>
  );
};
