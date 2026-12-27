/** The one issue that scripts/repair-queue.mjs keeps: what fails on main. */
const LIST_URL = 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/issues?labels=repair-queue&state=all&per_page=100';
const MARKER = '<!-- glorifier-repair-queue/v1 -->';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_LINES = 40;
const MAX_LINE_LENGTH = 600;

interface ListedIssue { body?: string | null; pull_request?: unknown; user?: { login?: string } | null }

// The names of workflows, jobs, steps and outside checks are the only free words in the list. They hold no < or >.
const NAME = '[\\p{L}\\p{N} .,:/_()+—-]{1,100}';
const PLACE = '[\\p{L}\\p{N} .,:;/_()+→—-]{1,420}';
const LINK = 'https://github\\.com/GLORIFIER7/GLORIFIER/[\\w/.-]+';
const UTC = '\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC';
/** Every line that scripts/repair-queue.mjs can write into the list. */
const LINE_SHAPES = [
  'Nothing\\.',
  '## To fix: \\d+',
  '## Previous external failure, not proven fixed',
  '## (?:Failed once, waiting for the next timed run|Never got a machine|Changed and then skipped, not proven fixed)',
  '## (?:Changed since it failed, not run again yet|Started by hand only, failed last time)',
  `- \\*\\*${NAME}\\*\\*: \\[last result\\]\\(${LINK}\\)`,
  [`- \\*\\*${NAME}\\*\\*: (?:source identity unverified; no verified passing result|current result pending`,
    '|no current result from the previously failing source|no verified passing result)',
    `; (?:first seen ${UTC}|first-seen date unavailable)\\. \\[Current evidence\\]\\(${LINK}\\)\\. Item: \`check:[\\w./ :()-]{1,140}\`\\.`].join(''),
  [`(?:\\d+\\.|-) \\*\\*${NAME}\\*\\*(?: \\(required for merging\\))?: failing(?: now| since ${UTC}|; first-seen date unavailable)`,
    `(?:, (?:at least )?\\d+ failed runs?)?\\.(?: Breaks at: ${PLACE}\\.)?`,
    '(?: It changed after that, and its newer run was skipped\\. The reason is not checked, so a repair is not proven\\.)?',
    `(?: Fix proposed in #\\d+(?:, #\\d+)*\\.)? \\[Newest result\\]\\(${LINK}\\)\\. Item: \`(?:workflow|check):[\\w./ :()-]{1,140}\`\\.`,
    '(?: GitHub had no free machine, so a code change does not help\\.)?'].join(''),
].map((shape) => new RegExp(`^${shape}$`, 'u'));

/** One line of the list as people read it, without its link and marks. */
function plainLine(line: string): string {
  if (!LINE_SHAPES.some((shape) => shape.test(line))) throw new Error('the list of failed checks holds a line that its workflow does not write');
  return line.replace(/:? \[[^\][]*\]\([^()]*\)\.?/, '').replace(/[*`]/g, '').slice(0, MAX_LINE_LENGTH);
}

/**
 * GLORIFIER's list of failed checks, short enough to send to a model.
 *
 * It is asked for without a key, so GitHub answers only with what anyone can read. That is what allows it
 * to go to a free Google project, which may read and reuse it. It throws when there is no such list, when
 * the list is too old to say what fails now, or when it holds anything but the lines of its workflow, so
 * an edited issue can't pass another text to a model.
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
  const [checked, date, time] = /^Checked (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC on [a-f0-9]{7}: \d{1,5} workflows and outside checks\.(?: \d{1,5} of them have no result on main yet, so this list cannot say if they work\.)?$/m.exec(body ?? '') ?? [];
  const from = body?.indexOf('## To fix') ?? -1;
  const to = body?.indexOf('\n## What is live') ?? -1;
  if (!body || !checked || from < 0 || to < from) throw new Error('GitHub shows no list of failed checks');
  const at = new Date(`${date}T${time}:00Z`);
  const age = now.getTime() - at.getTime();
  // JavaScript reads February 30 as March 2, so the date must come back as it was written.
  if (Number.isNaN(age) || !at.toISOString().startsWith(`${date}T${time}`) || age < 0 || age > MAX_AGE_MS) {
    throw new Error(`the list of failed checks is dated ${date} ${time} UTC, so it does not say what fails now`);
  }
  const lines = body.slice(from, to).split('\n').filter((line) => line.trim()).map(plainLine);
  const more = lines.length - MAX_LINES;
  return [checked, ...lines.slice(0, MAX_LINES), ...(more > 0 ? [`${more} more lines are left out.`] : [])].join('\n');
}
