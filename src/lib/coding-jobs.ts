/**
 * Coding jobs for GLORIFIER's own coding agent, as the Workspace screen shows them. The screen
 * holds no GitHub sign-in: it writes the job into a link that the owner opens, and it reads the
 * public list of runs. Who may start a job is decided on GitHub, by the coding intake.
 */
const REPOSITORY = 'https://github.com/GLORIFIER7/GLORIFIER';
export const CODING_RUNS_URL = 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/actions/workflows/digital-me-coding-intake.yml/runs?event=issue_comment&per_page=50';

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
  success: 'Finished', failure: 'Stopped without a finished change', cancelled: 'Cancelled', timed_out: 'Stopped, it took too long',
};

/** The commands among the runs, newest first, or null when the answer is not a readable list. */
export function parseCodingRuns(value: unknown): CodingRun[] | null {
  const runs: unknown = (value as { workflow_runs?: unknown } | null)?.workflow_runs;
  if (!Array.isArray(runs)) return null;
  const jobs: CodingRun[] = [];
  for (const entry of runs) {
    const { id, display_title: title, status, conclusion, html_url: url, created_at: startedAt } = (entry ?? {}) as Record<string, unknown>;
    if (typeof id !== 'number' || typeof title !== 'string' || typeof status !== 'string' || url !== `${REPOSITORY}/actions/runs/${id}` ||
      typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt))) return null;
    // Every other comment leaves a skipped run behind.
    if (conclusion === 'skipped') continue;
    const state = status === 'completed' ? END_STATES[String(conclusion)] ?? 'Ended' : OPEN_STATES[status] ?? 'At work';
    jobs.push({ id, title, state, url, startedAt });
  }
  return jobs;
}
