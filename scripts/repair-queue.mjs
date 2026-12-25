/**
 * The repair queue: one GitHub issue that says what is failing on main right now.
 *
 * It asks GitHub for the last finished run of every workflow, one workflow at a time. Reading the
 * last N runs of the whole repository misses failures: comments by review bots start runs on main
 * too, and they push the failing run out of the window.
 *
 * It reads results and writes one issue. It calls no model, changes no code, approves nothing,
 * merges nothing and deploys nothing. An item leaves the list when its workflow passes on main.
 */
import { appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const REPOSITORY = 'GLORIFIER7/GLORIFIER';
export const QUEUE_LABEL = 'repair-queue';
export const QUEUE_TITLE = 'Repair queue: what is failing on main';
export const MARKER = '<!-- glorifier-repair-queue/v1 -->';
const BOT = 'github-actions[bot]';
const LIVE_BUILD_INFO = 'https://glorifier.pages.dev/api/build-info';

const BY_HAND = 'workflow_dispatch';
const EVENTS = Object.freeze(['push', 'schedule', 'workflow_run', 'issues', BY_HAND]);
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
// GitHub documents no filter for `startup_failure`. The newest finished runs show it.
const RUN_FILTERS = ['success', 'failure', 'timed_out', 'completed'];
// The workflows behind the checks that main requires before a merge.
const REQUIRED = new Set(['ci', 'codeql', 'npm-security', 'dependency-review', 'cloudflare-worker']
  .map(name => `.github/workflows/${name}.yml`));
const WORKFLOW_PATH = /^\.github\/workflows\/[\w.-]+\.ya?ml$/;
const KEY = /^(?:workflow|check):[\w./ :()-]{1,140}$/;
// The line in a pull request that says which item it fixes, for example "Repair item: workflow:ci.yml".
const REPAIR_LINE = /^Repair item: ((?:workflow|check):[\w./ :()-]{1,140}?)\s*$/gm;
const SHA = /^[a-f0-9]{40}$/;
const PAGE = 30;
const DAY = 86_400_000;

/** Names come from workflow files and outside services. Keep letters, digits and plain marks only. */
export function plainText(value, max = 100) {
  const text = String(value ?? '').replace(/[^\p{L}\p{N} .,:/_()+—-]/gu, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, max) || 'unnamed';
}

const isEvidence = run => run?.head_branch === 'main' && run.status === 'completed'
  && run.head_repository?.full_name === REPOSITORY && EVENTS.includes(run.event)
  && (run.conclusion === 'success' || FAILED.has(run.conclusion));
const newestFirst = (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id;

async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}

/** Every item of a list that GitHub returns in pages of 100. */
async function readAll(api, path, field) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const answer = await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const rows = field ? answer[field] : answer;
    items.push(...rows);
    if (rows.length < 100) return items;
  }
}

async function whereItBreaks(api, runId) {
  const jobs = await readAll(api, `/actions/runs/${runId}/jobs?filter=latest`, 'jobs');
  const broken = jobs.filter(job => FAILED.has(job.conclusion));
  if (broken.length) {
    const first = broken.slice(0, 3).map(job => {
      const step = job.steps?.find(item => FAILED.has(item.conclusion));
      return step ? `${plainText(job.name, 60)} → ${plainText(step.name, 60)}` : plainText(job.name, 60);
    });
    return { neverStarted: false, where: first.join('; ') + (broken.length > 3 ? ` and ${broken.length - 3} more` : '') };
  }
  // No job failed, but some were cancelled before a machine ran any of their steps.
  const stopped = jobs.filter(job => job.conclusion === 'cancelled');
  const neverStarted = stopped.length > 0 && stopped.every(job => !job.steps?.some(step => step.conclusion === 'success'));
  if (neverStarted) return { neverStarted, where: stopped.slice(0, 3).map(job => plainText(job.name, 60)).join('; ') };
  return { neverStarted: false, where: jobs.length ? 'no single failing job' : 'the run did not start' };
}

/** A result from before the workflow file changed says nothing about the file that is on main now. */
async function changedSince(api, path, runSha, mainSha) {
  if (runSha === mainSha) return false;
  const [then, now] = await Promise.all([runSha, mainSha].map(ref => api(`/contents/${path}?ref=${ref}`, { allow: [404] })));
  return then?.sha !== now?.sha;
}

/**
 * Whether GitHub skipped an automatic run of the file that is on main now, after the newest result.
 * A skipped run ran nothing. It does not say why, so it proves neither a repair nor the owner's choice.
 */
async function skippedSince(api, runsOf, path, newest, mainSha) {
  const pages = await Promise.all(['push', 'schedule'].map(event => runsOf('skipped', event)));
  const later = pages.flatMap(page => page.workflow_runs).filter(run => run.head_branch === 'main'
    && run.head_repository?.full_name === REPOSITORY && newestFirst(run, newest) < 0).sort(newestFirst);
  // Not only the newest one: after a revert, an older run can be the one that used the file of today.
  for (const sha of new Set(later.map(run => run.head_sha))) {
    if (!await changedSince(api, path, sha, mainSha)) return true;
  }
  return false;
}

async function readWorkflow(api, workflow, mainSha) {
  const runsOf = (status, event = '') => api(`/actions/workflows/${workflow.id}/runs?branch=main&status=${status}`
    + `&exclude_pull_requests=true&per_page=${PAGE}${event && `&event=${event}`}`);
  const recent = await runsOf('completed');
  let runs = recent.workflow_runs.filter(isEvidence);
  // Skipped runs and runs started by comments or by hand can fill the page. Then ask for each kind of result.
  if (!runs.some(run => run.event !== BY_HAND) && recent.total_count > recent.workflow_runs.length) {
    const kinds = EVENTS.flatMap(event => RUN_FILTERS.map(status => [status, event]));
    const pages = await mapLimit(kinds, 4, kind => runsOf(...kind));
    const found = pages.flatMap(page => page.workflow_runs).filter(isEvidence);
    runs = [...new Map(found.map(run => [run.id, run])).values()];
  }
  runs.sort(newestFirst);
  const base = { key: `workflow:${workflow.path.split('/').at(-1)}`, path: workflow.path, name: plainText(workflow.name) };
  if (!runs.length) return { ...base, state: 'unknown' };
  // A run that someone started by hand can prove a repair. When it fails, main itself may still be fine.
  const automatic = runs.filter(run => run.event !== BY_HAND || run.conclusion === 'success');
  const own = automatic.some(run => run.event !== BY_HAND) ? automatic : runs;
  const [newest] = own;
  if (newest.conclusion === 'success') return { ...base, state: 'passing' };
  const lastPass = own.findIndex(run => run.conclusion === 'success');
  const streak = lastPass === -1 ? own : own.slice(0, lastPass);
  const [changed, place] = await Promise.all([
    changedSince(api, workflow.path, newest.head_sha, mainSha), whereItBreaks(api, newest.id),
  ]);
  return {
    ...base,
    state: 'failing',
    event: newest.event,
    changed,
    // Without a change, the failure itself still stands.
    skipped: changed && await skippedSince(api, runsOf, workflow.path, newest, mainSha),
    since: streak.at(-1).created_at,
    failedRuns: streak.length,
    // Without a passing run on the page, the failures may go back further.
    atLeast: lastPass === -1,
    url: `https://github.com/${REPOSITORY}/actions/runs/${newest.id}`,
    ...place,
  };
}

/** Deploys and checks that run outside GitHub Actions report on the newest commit of main. */
async function readOutsideChecks(api, sha) {
  const [statuses, checks] = await Promise.all([
    readAll(api, `/commits/${sha}/status`, 'statuses'), readAll(api, `/commits/${sha}/check-runs`, 'check_runs'),
  ]);
  const outside = checks.filter(item => item.app?.slug !== 'github-actions');
  const names = {
    pending: [...statuses.filter(item => item.state === 'pending').map(item => item.context),
      ...outside.filter(item => item.status !== 'completed').map(item => item.name)],
    failing: [...statuses.filter(item => ['failure', 'error'].includes(item.state)).map(item => item.context),
      ...outside.filter(item => FAILED.has(item.conclusion)).map(item => item.name)],
  };
  // One entry for each name. A failure counts more than a check that is still running.
  const states = new Map(['pending', 'failing'].flatMap(state => names[state].map(name => [plainText(name), state])));
  return [...states].map(([name, state]) => ({
    key: `check:${name}`.replace(/[^\w./ :()-]/g, '-').slice(0, 146), name, state, outside: true,
    url: `https://github.com/${REPOSITORY}/commit/${sha}`,
  }));
}

/** Which commit of main the public API runs. It is a fact to show, never a reason to fail. */
async function readLiveApi(api, fetchLive, sha) {
  try {
    const info = await fetchLive();
    const commit = info?.git?.commit;
    if (!SHA.test(commit ?? '')) return { known: false };
    const { ahead_by: behind } = await api(`/compare/${commit}...${sha}`);
    return Number.isSafeInteger(behind) ? { known: true, commit, behind } : { known: false };
  } catch {
    return { known: false };
  }
}

/**
 * Which open pull requests say that they fix an item. A fork is left out, or anyone could stop a repair.
 * This only shows what is open now. It reserves nothing: two agents can start on one item before either
 * opens a pull request. Then both numbers show.
 */
async function readRepairs(api) {
  const pulls = await readAll(api, '/pulls?state=open');
  const repairs = new Map();
  for (const pull of pulls.filter(item => item.head?.repo?.full_name === REPOSITORY)) {
    for (const [, key] of (pull.body ?? '').matchAll(REPAIR_LINE)) {
      repairs.set(key, (repairs.get(key) ?? new Set()).add(pull.number));
    }
  }
  return repairs;
}

export async function collect({ api, fetchLive, hasFile = existsSync }) {
  const workflows = await readAll(api, '/actions/workflows', 'workflows');
  // GitHub keeps listing workflows whose file is gone. Their last result can never change.
  const tracked = workflows.filter(item => item.state === 'active' && WORKFLOW_PATH.test(item.path) && hasFile(item.path));
  if (!tracked.length) throw new Error('GitHub listed no workflow of this checkout');
  const { sha } = await api('/commits/main');
  if (!SHA.test(sha ?? '')) throw new Error('GitHub did not name the newest commit of main');
  const [results, outside, live, repairs] = await Promise.all([
    mapLimit(tracked, 6, item => readWorkflow(api, item, sha)), readOutsideChecks(api, sha), readLiveApi(api, fetchLive, sha), readRepairs(api),
  ]);
  return { sha, results: [...results, ...outside], live, repairs };
}

export function buildQueue({ sha, results, live, repairs, firstSeen = {}, now }) {
  const unknown = results.filter(item => item.state === 'unknown').length;
  const queue = { sha, live, now, checked: results.length, unknown, open: [], watching: [], waiting: [], skipped: [], changed: [], byHand: [] };
  for (const item of results) {
    // An outside check that failed before and still runs on the newest commit has not passed yet.
    if (item.state !== 'failing' && !(item.state === 'pending' && item.key in firstSeen)) continue;
    const entry = {
      ...item, required: REQUIRED.has(item.path), since: item.since ?? firstSeen[item.key] ?? now, repairs: [...(repairs.get(item.key) ?? [])],
      // An outside check shows its result on one commit only. Until the list has seen it once, nobody knows how old the failure is.
      firstLook: !item.since && !firstSeen[item.key],
    };
    // A skipped run repairs nothing, so a check that main requires stays under "To fix".
    if (entry.skipped) (entry.required ? queue.open : queue.skipped).push(entry);
    else if (entry.changed) queue.changed.push(entry);
    else if (entry.event === BY_HAND) queue.byHand.push(entry);
    else if (entry.required) queue.open.push(entry);
    else if (entry.neverStarted) queue.waiting.push(entry);
    // A timed job that failed once often passes on its next turn. Twice in a row is a defect, and a job
    // whose next turn is far away does not wait for it.
    else if (entry.event === 'schedule' && entry.failedRuns === 1 && !entry.atLeast
      && Date.parse(now) - Date.parse(entry.since) < 2 * DAY) queue.watching.push(entry);
    else queue.open.push(entry);
  }
  queue.open.sort((a, b) => Number(b.required) - Number(a.required) || Date.parse(a.since) - Date.parse(b.since));
  return queue;
}

const day = iso => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
const line = item => {
  const count = item.failedRuns ? `, ${item.atLeast ? 'at least ' : ''}${item.failedRuns} failed ${item.failedRuns === 1 ? 'run' : 'runs'}` : '';
  return `**${item.name}**${item.required ? ' (required for merging)' : ''}: ${item.firstLook ? 'failing now' : `failing since ${day(item.since)}`}${count}.`
    + `${item.where ? ` Breaks at: ${item.where}.` : ''}${item.skipped ? ' It changed after that, and its newer run was skipped. The reason is not checked, so a repair is not proven.' : ''}${item.repairs.length ? ` Fix proposed in ${item.repairs.map(number => `#${number}`).join(', ')}.` : ''} [Newest result](${item.url}). Item: \`${item.key}\`.`;
};

export function renderIssue(queue) {
  const section = (title, items, text) => (items.length ? ['', `## ${title}`, '', ...items.map(text)] : []);
  const { live } = queue;
  return [
    MARKER,
    'This list shows what is failing on main now. It updates itself, and it closes when nothing is left to fix.',
    '',
    `## To fix: ${queue.open.length}`,
    '',
    ...(queue.open.length ? queue.open.map((item, index) => `${index + 1}. ${line(item)}`) : ['Nothing.']),
    ...section('Failed once, waiting for the next timed run', queue.watching, item => `- ${line(item)}`),
    ...section('Never got a machine', queue.waiting, item => `- ${line(item)} GitHub had no free machine, so a code change does not help.`),
    ...section('Changed and then skipped, not proven fixed', queue.skipped, item => `- ${line(item)}`),
    ...section('Changed since it failed, not run again yet', queue.changed, item => `- **${item.name}**: [last result](${item.url})`),
    ...section('Started by hand only, failed last time', queue.byHand, item => `- **${item.name}**: [last result](${item.url})`),
    '',
    '## What is live',
    '',
    live.known
      ? `The public API runs [${live.commit.slice(0, 7)}](https://github.com/${REPOSITORY}/commit/${live.commit}), `
        + (live.behind ? `${live.behind} commits behind main.` : 'the newest commit of main.')
      : 'The commit of the public API could not be read.',
    '',
    '## How an item leaves this list',
    '',
    'Fix it in a pull request, get the review, merge, and let that workflow pass on main. Nobody ticks an item off.',
    'A pull request says what it fixes with a line like `Repair item: workflow:ci.yml`. Its number then shows up next to that item.',
    'This list gives no permission to merge, deploy, spend or change access.',
    '',
    `Checked ${day(queue.now)} on ${queue.sha.slice(0, 7)}: ${queue.checked} workflows and outside checks.`
      + (queue.unknown ? ` ${queue.unknown} of them have no result on main yet, so this list cannot say if they work.` : ''),
    `<!-- open:${JSON.stringify(Object.fromEntries(queue.open.map(item => [item.key, item.since])))} -->`,
    '',
  ].join('\n');
}

/** What was open last time. Anything that is not exactly that shape counts as nothing. */
export function readOpen(body) {
  try {
    const saved = JSON.parse(/<!-- open:(\{.*\}) -->/.exec(body ?? '')?.[1] ?? '{}');
    return Object.fromEntries(Object.entries(saved).filter(([key, since]) =>
      KEY.test(key) && typeof since === 'string' && Number.isFinite(Date.parse(since))));
  } catch {
    return {};
  }
}

export async function findIssue(api) {
  const issues = await api(`/issues?state=all&labels=${QUEUE_LABEL}&per_page=100`);
  // Anyone can open an issue that looks like this one. Only the workflow's own issue is updated.
  return issues.find(item => !item.pull_request && item.user?.login === BOT && item.body?.startsWith(MARKER)) ?? null;
}

export async function syncIssue({ api, queue, issue }) {
  const body = renderIssue(queue);
  const state = queue.open.length ? 'open' : 'closed';
  if (!issue) {
    if (state === 'closed') return 'nothing to report';
    await api('/labels', { method: 'POST', body: { name: QUEUE_LABEL, color: 'B60205', description: 'What is failing on main' }, allow: [422] });
    const made = await api('/issues', { method: 'POST', body: { title: QUEUE_TITLE, body, labels: [QUEUE_LABEL] } });
    return `opened #${made.number}`;
  }
  const before = readOpen(issue.body);
  // Editing an issue tells nobody. A comment does, so there is one only when something new breaks.
  // It goes first: the issue remembers what it lists, so a comment that fails is sent on the next run.
  const fresh = queue.open.filter(item => !(item.key in before));
  if (fresh.length) {
    await api(`/issues/${issue.number}/comments`, { method: 'POST', body: { body: ['New on the list:', '', ...fresh.map(item => `- ${line(item)}`)].join('\n') } });
  }
  await api(`/issues/${issue.number}`, {
    method: 'PATCH', body: { title: QUEUE_TITLE, body, state, ...(state === 'closed' ? { state_reason: 'completed' } : {}) },
  });
  return `updated #${issue.number}, ${state}, ${fresh.length} new`;
}

/** An error while reading stops the run before any write, so a broken reader can never close the list. */
export async function run({ api, fetchLive, hasFile, now }) {
  const [state, issue] = await Promise.all([collect({ api, fetchLive, hasFile }), findIssue(api)]);
  const queue = buildQueue({ ...state, firstSeen: readOpen(issue?.body), now });
  return { queue, outcome: await syncIssue({ api, queue, issue }) };
}

/** Reads retry once after a gateway error. Writes never do, so nothing is posted twice. */
export function githubClient({ token, request = fetch, pause = 2000 }) {
  return async function api(path, { method = 'GET', body, allow = [] } = {}) {
    for (let attempt = 1; ; attempt += 1) {
      const response = await request(`https://api.github.com/repos/${REPOSITORY}${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.ok) return response.json();
      if (allow.includes(response.status)) return null;
      if (method !== 'GET' || attempt > 1 || ![502, 503, 504].includes(response.status)) {
        throw new Error(`GitHub answered ${response.status} to ${method} ${path.split('?')[0]}`);
      }
      await new Promise(resolve => { setTimeout(resolve, pause); });
    }
  };
}

async function fetchLiveBuild() {
  const response = await fetch(LIVE_BUILD_INFO, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error('build information unavailable');
  return response.json();
}

async function main() {
  if (process.env.GITHUB_REPOSITORY !== REPOSITORY) throw new Error('this queue belongs to another repository');
  if (!process.env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is missing');
  const api = githubClient({ token: process.env.GITHUB_TOKEN });
  const { queue, outcome } = await run({ api, fetchLive: fetchLiveBuild, now: new Date().toISOString() });
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, renderIssue(queue));
  console.log(outcome);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`repair queue failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
