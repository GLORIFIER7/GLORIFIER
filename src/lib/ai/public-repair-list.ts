/** The one issue that scripts/repair-queue.mjs keeps: what fails on main. */
const LIST_URL = 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/issues?labels=repair-queue&state=all&per_page=100';
const MARKER = '<!-- glorifier-repair-queue/v1 -->';
const MAX_AGE_HOURS = 24;
const MAX_LINES = 40;
const MAX_LINE_LENGTH = 300;

interface ListedIssue { body?: string | null; pull_request?: unknown; user?: { login?: string } | null }

/** One line as people read it, without its links and marks. Spaces go first, so that no pattern scans them twice. */
const plainLine = (line: string): string => line.replace(/\s+/g, ' ')
  .replace(/:? ?\[[^\][]*\]\([^()]*\)\.?/g, '')
  .replace(/[^\p{L}\p{N} .,:;/_()#+→—-]/gu, '')
  .trim().slice(0, MAX_LINE_LENGTH);

/**
 * GLORIFIER's list of failed checks, short enough to send to a model.
 *
 * It is asked for without a key, so GitHub answers only with what anyone can read. That is what allows it
 * to go to a free Google project, which may read and reuse it. It throws when there is no such list, or
 * when the list is too old to say what fails now.
 */
export async function readPublicRepairList(now = new Date(), request: typeof fetch = fetch): Promise<string> {
  const response = await request(LIST_URL, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'GLORIFIER-Standing-Jobs' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} to the request for the list of failed checks`);
  const issues: unknown = await response.json();
  // Anyone can write an issue that looks like the list. Only the one of the workflow counts.
  const body = Array.isArray(issues) ? (issues as ListedIssue[]).find((issue) => !issue.pull_request
    && issue.user?.login === 'github-actions[bot]' && issue.body?.startsWith(MARKER))?.body : undefined;
  const [checked, date, time] = /^Checked (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC on .+$/m.exec(body ?? '') ?? [];
  const from = body?.indexOf('## To fix') ?? -1;
  const to = body?.indexOf('\n## What is live') ?? -1;
  if (!body || !checked || from < 0 || to < from) throw new Error('GitHub shows no list of failed checks');
  if (!(now.getTime() - Date.parse(`${date}T${time}:00Z`) <= MAX_AGE_HOURS * 60 * 60 * 1000)) {
    throw new Error(`the list of failed checks is from ${date} ${time} UTC, too old to say what fails now`);
  }
  const lines = body.slice(from, to).split('\n').map(plainLine).filter(Boolean);
  const more = lines.length - MAX_LINES;
  return [plainLine(checked), ...lines.slice(0, MAX_LINES), ...(more > 0 ? [`${more} more lines are left out.`] : [])].join('\n');
}
