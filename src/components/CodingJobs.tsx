import React, { useCallback, useEffect, useState } from 'react';
import {
  CODING_DRAFTS_URL, CODING_KINDS, CODING_RUN_LISTS, codingIssueUrl, parseCodingDrafts, parseCodingRuns,
  type CodingDraft, type CodingKind, type CodingRun,
} from '../lib/coding-jobs';

const button = 'inline-flex min-h-11 items-center rounded-sm border border-slate-700 px-3 text-xs text-slate-200 hover:bg-slate-900 disabled:opacity-50';
const field = 'mt-1 block w-full rounded-sm border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100';

const Row: React.FC<{ title: string; url: string; note: string }> = ({ title, url, note }) => (
  <li className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
    <a className="min-w-0 break-words text-emerald-300 underline" href={url} target="_blank" rel="noopener noreferrer">{title}</a>
    <span className="text-slate-300">{note}</span>
  </li>
);

/** The jobs so far and the drafts they led to. Both are null until the first answer, and stay null when GitHub gave no readable one. */
export const CodingRunList: React.FC<{ runs: CodingRun[] | null; drafts: CodingDraft[] | null; failed: boolean }> = ({ runs, drafts, failed }) => {
  if (failed) return <p className="text-xs text-amber-200" role="alert">GitHub did not give the list of jobs just now. Try again in a while.</p>;
  if (runs === null || drafts === null) return <p className="text-xs text-slate-400" role="status">Reading the list from GitHub…</p>;
  if (runs.length + drafts.length === 0) return <p className="text-xs text-slate-400">No coding job yet.</p>;
  return (
    <ul className="divide-y divide-slate-800">
      {drafts.slice(0, 5).map(draft => <Row key={draft.url} title={`Draft ${draft.number}: ${draft.title}`} url={draft.url} note={draft.state} />)}
      {runs.slice(0, 8).map(run => <Row key={run.url} title={run.title} url={run.url} note={`${run.state}, ${new Date(run.startedAt).toLocaleString()}`} />)}
    </ul>
  );
};

const COPY_WORDS = { copied: 'Copied.', blocked: 'Copying is blocked here. Select the command by hand.' };
/** What became of a press on Copy. It stays on the page while empty, so that a screen reader notices the words. */
export const CopyResult: React.FC<{ state: keyof typeof COPY_WORDS | null }> = ({ state }) => (
  <span className="ml-2 text-slate-300" role="status">{state && COPY_WORDS[state]}</span>
);

export const CodingJobs: React.FC = () => {
  const [kind, setKind] = useState<CodingKind>('fix');
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [copied, setCopied] = useState<keyof typeof COPY_WORDS | null>(null);
  const [runs, setRuns] = useState<CodingRun[] | null>(null);
  const [drafts, setDrafts] = useState<CodingDraft[] | null>(null);
  const [failed, setFailed] = useState(false);
  const url = codingIssueUrl({ kind, title, details });
  const { command } = CODING_KINDS.find(entry => entry.id === kind)!;

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const [pulls, ...lists] = await Promise.all([CODING_DRAFTS_URL, ...CODING_RUN_LISTS].map(async url => {
        const response = await fetch(url, { signal, cache: 'no-store', redirect: 'error', headers: { Accept: 'application/vnd.github+json' } });
        return response.ok ? response.json() : null;
      }));
      if (signal?.aborted) return;
      const jobs = parseCodingRuns(lists), opened = parseCodingDrafts(pulls);
      if (jobs) setRuns(jobs);
      if (opened) setDrafts(opened);
      setFailed(jobs === null || opened === null);
    } catch {
      if (!signal?.aborted) setFailed(true);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied('copied');
    } catch {
      setCopied('blocked');
    }
  }

  return (
    <section className="space-y-4 rounded-lg border border-slate-800 bg-slate-900/40 p-4" aria-labelledby="coding-jobs-title">
      <div>
        <h3 id="coding-jobs-title" className="text-lg font-semibold">Ask for a code change</h3>
        <p className="mt-1 max-w-3xl text-xs text-slate-300">
          The coding agent reads this repository, changes it in a sealed copy, runs the tests and brings you a draft.
          It uses a small open model at no cost, so give it one small job at a time. A job can take an hour or more.
        </p>
      </div>
      <fieldset className="flex flex-wrap gap-x-4 text-xs">
        <legend className="text-slate-400">What should it do?</legend>
        {CODING_KINDS.map(entry => (
          <label key={entry.id} className="inline-flex min-h-11 items-center gap-2">
            <input type="radio" name="coding-kind" checked={kind === entry.id} onChange={() => { setKind(entry.id); setCopied(null); }} />{entry.label}
          </label>
        ))}
      </fieldset>
      <label className="block text-xs text-slate-400">In one line
        <input className={field} value={title} maxLength={200} required aria-describedby={url ? undefined : 'coding-job-hint'} onChange={event => setTitle(event.target.value)} placeholder="The last page is missing when a list is not full" />
      </label>
      <label className="block text-xs text-slate-400">What you see now, and what you want instead
        <textarea className={field} rows={4} value={details} maxLength={3_500} onChange={event => setDetails(event.target.value)} />
      </label>
      <p className="text-xs text-amber-200">The repository is public, so everyone can read what you write here once you open it on GitHub.</p>
      <ol className="list-decimal space-y-2 pl-5 text-xs text-slate-200">
        <li>
          {url
            ? <a className={button} href={url} target="_blank" rel="noopener noreferrer">Open the job on GitHub</a>
            : <span id="coding-job-hint" className="text-slate-400">Write the line above, at least ten characters, and keep the text short enough for a link.</span>}
          {url && <span className="ml-2">Then press Create there.</span>}
        </li>
        <li>
          On that page, add the comment <code className="rounded-sm bg-slate-950 px-1 py-0.5">{command}</code>
          <button type="button" className={`${button} ml-2`} onClick={() => void copy()}>Copy</button>
          <CopyResult state={copied} />
        </li>
      </ol>
      <p className="text-xs text-slate-400">
        Only the owner can start a job. The reviewer approves before a draft is opened, and nothing is merged or put live by itself.
      </p>
      <div className="border-t border-slate-800 pt-3">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-semibold">Your coding jobs</h4>
          <button type="button" className={button} onClick={() => void load()}>Refresh</button>
        </div>
        <CodingRunList runs={runs} drafts={drafts} failed={failed} />
      </div>
    </section>
  );
};
