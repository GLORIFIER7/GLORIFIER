/**
 * Coding jobs for GLORIFIER's own coding agent, as the Workspace screen shows them. The screen
 * holds no GitHub sign-in: it writes the job into a link that the owner opens, and it reads the
 * public list of runs. Who may start a job is decided on GitHub, by the coding intake.
 */
const REPOSITORY = 'https://github.com/GLORIFIER7/GLORIFIER';
const API = 'https://api.github.com/repos/GLORIFIER7/GLORIFIER';
/**
 * One list for each state, because every comment on GitHub leaves a run behind and would push the jobs out of a single list.
 * A job that runs out of time is cancelled by GitHub as well. Without a sign-in GitHub answers 60 times an hour, so there are no more lists than needed.
 */
export const CODING_RUN_LISTS = ['queued', 'pending', 'in_progress', 'waiting', 'success', 'failure', 'cancelled'].map(status =>
  `${API}/actions/workflows/digital-me-coding-intake.yml/runs?event=issue_comment&per_page=20&status=${status}`);
/** The open pull requests have a list of their own, so that the ones that came and went later can't push an open draft out. */
export const CODING_DRAFT_LISTS = [`${API}/pulls?state=open&per_page=100`, `${API}/pulls?state=closed&per_page=50`];
/** The workflow puts this in front of the name of a run that does a coding job. */
const JOB_NAME = 'Coding job: ';

export type CodingKind = 'fix' | 'feature' | 'plan' | 'explain';
export const CODING_KINDS: ReadonlyArray<{ id: CodingKind; label: string; command: string }> = [
  { id: 'fix', label: 'Fix something', command: '/glorifier fix' },
  { id: 'feature', label: 'Add something', command: '/glorifier fix' },
  { id: 'plan', label: 'Write a plan', command: '/glorifier plan' },
  { id: 'explain', label: 'Answer a question', command: '/glorifier explain' },
];

/** GitHub and browsers cut longer links. */
const MAX_LINK = 7_500;

/** A link to a new issue that holds the job, or null while the job is too short or too long. */
export function codingIssueUrl({ kind, title, details }: { kind: CodingKind; title: string; details: string }): string | null {
  const name = title.replace(/\s+/g, ' ').trim();
  if (name.length < 10 || name.length > 200) return null;
  const body = [details.trim(), ...(kind === 'feature' ? ['Kind: feature'] : [])].filter(Boolean).join('\n\n');
  const url = `${REPOSITORY}/issues/new?${new URLSearchParams({ title: name, body })}`;
  return url.length > MAX_LINK ? null : url;
}

export type CodingRun = { id: number; title: string; state: string; url: string; startedAt: string };

const OPEN_STATES: Record<string, string> = {
  queued: 'Waiting for a machine', pending: 'Waiting for a machine', requested: 'Waiting for a machine',
  in_progress: 'At work', waiting: 'Ready, waits for the reviewer',
};
const END_STATES: Record<string, string> = {
  success: 'Finished', failure: 'Stopped without a finished change', cancelled: 'Cancelled, or out of time',
};

/** The coding jobs in GitHub's lists, newest first, or null when one of the lists is not readable. */
export function parseCodingRuns(lists: unknown[]): CodingRun[] | null {
  const jobs = new Map<number, CodingRun>();
  for (const list of lists) {
    const runs: unknown = (list as { workflow_runs?: unknown } | null)?.workflow_runs;
    if (!Array.isArray(runs)) return null;
    for (const entry of runs) {
      const { id, display_title: title, status, conclusion, html_url: url, created_at: startedAt } = (entry ?? {}) as Record<string, unknown>;
      if (typeof id !== 'number' || typeof title !== 'string' || typeof status !== 'string' || url !== `${REPOSITORY}/actions/runs/${id}` ||
        typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt))) return null;
      if (!title.startsWith(JOB_NAME)) continue;
      const state = status === 'completed' ? END_STATES[String(conclusion)] ?? 'Ended' : OPEN_STATES[status] ?? 'At work';
      jobs.set(id, { id, title: title.slice(JOB_NAME.length), state, url, startedAt });
    }
  }
  return [...jobs.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

export type CodingDraft = { number: number; title: string; state: string; url: string };

function draftState({ state, draft, merged_at: mergedAt }: Record<string, unknown>): string {
  if (mergedAt) return 'Merged';
  if (state !== 'open') return 'Closed without merging';
  return draft === true ? 'Draft, waits for your go-ahead' : 'In review';
}

/** The pull requests that the coding agent opened, newest first, or null when one of the lists is not readable. */
export function parseCodingDrafts(lists: unknown[]): CodingDraft[] | null {
  const drafts = new Map<number, CodingDraft>();
  for (const list of lists) {
    if (!Array.isArray(list)) return null;
    for (const entry of list) {
      const pull = (entry ?? {}) as Record<string, unknown>;
      const author = (pull.user as { login?: unknown } | null)?.login, branch = (pull.head as { ref?: unknown } | null)?.ref;
      if (author !== 'glorifier-digital-me[bot]' || typeof branch !== 'string' || !branch.startsWith('digital-me/code-')) continue;
      const { number, title, html_url: url } = pull;
      if (typeof number !== 'number' || typeof title !== 'string' || url !== `${REPOSITORY}/pull/${number}`) return null;
      drafts.set(number, { number, title, state: draftState(pull), url });
    }
  }
  return [...drafts.values()].sort((a, b) => b.number - a.number);
}

export type CodingWork = { runs: CodingRun[] | null; drafts: CodingDraft[] | null };

/** Reads the public lists from GitHub. A new reading calls off the one before it, which then gives null, so an old answer never takes the place of a newer one. */
export function createCodingReader(fetcher: typeof fetch = fetch) {
  let current: AbortController | null = null;
  async function list(url: string, signal: AbortSignal): Promise<unknown> {
    try {
      const response = await fetcher(url, { signal, cache: 'no-store', redirect: 'error', headers: { Accept: 'application/vnd.github+json' } });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }
  return {
    async read(): Promise<CodingWork | null> {
      current?.abort();
      current = new AbortController();
      const { signal } = current, all = (urls: string[]) => Promise.all(urls.map(url => list(url, signal)));
      const [runs, drafts] = await Promise.all([all(CODING_RUN_LISTS), all(CODING_DRAFT_LISTS)]);
      return signal.aborted ? null : { runs: parseCodingRuns(runs), drafts: parseCodingDrafts(drafts) };
    },
    stop: () => current?.abort(),
  };
}
