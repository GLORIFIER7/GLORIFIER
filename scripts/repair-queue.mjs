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
import { createHash } from 'node:crypto';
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
    // Match a manual confirmation only when there is one unambiguous failed step.
    // The display text below removes punctuation and can truncate distinct names.
    const [job] = broken;
    const steps = job.steps?.filter(step => FAILED.has(step.conclusion));
    const failedStep = broken.length === 1 && steps?.length === 1 && job.name && steps[0].name
      ? JSON.stringify([job.name, job.conclusion, steps[0].name, steps[0].number, steps[0].conclusion]) : null;
    const first = broken.slice(0, 3).map(job => {
      const step = job.steps?.find(item => FAILED.has(item.conclusion));
      return step ? `${plainText(job.name, 60)} → ${plainText(step.name, 60)}` : plainText(job.name, 60);
    });
    return { failedStep, neverStarted: false, where: first.join('; ') + (broken.length > 3 ? ` and ${broken.length - 3} more` : '') };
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
 * Whether GitHub skipped an automatic run after the file last changed on main.
 * A skipped run ran nothing. It does not say why, so it proves neither a repair nor the owner's choice.
 */
async function skippedSinceChange(api, runsOf, path, mainSha) {
  const [[change], ...pages] = await Promise.all([
    api(`/commits?sha=${mainSha}&path=${path}&per_page=1`), ...['push', 'schedule'].map(event => runsOf('skipped', event)),
  ]);
  const changedAt = Date.parse(change?.commit?.committer?.date);
  return pages.flatMap(page => page.workflow_runs).some(run => run.head_branch === 'main'
    && run.head_repository?.full_name === REPOSITORY && Date.parse(run.created_at) >= changedAt);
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
  const [changed, { failedStep, ...place }] = await Promise.all([
    changedSince(api, workflow.path, newest.head_sha, mainSha), whereItBreaks(api, newest.id),
  ]);
  // A manual run can confirm an existing failure, never start one. Check only the
  // newest repeat, and keep timed streaks restricted to automatic runs.
  const [latest] = runs;
  const repeated = latest !== newest && latest.event === BY_HAND && newest.event !== 'schedule'
    && latest.conclusion === newest.conclusion && SHA.test(newest.head_sha) && latest.head_sha === newest.head_sha
    && failedStep != null && (await whereItBreaks(api, latest.id)).failedStep === failedStep;
  return {
    ...base,
    state: 'failing',
    event: newest.event,
    changed,
    // Without a change, the failure itself still stands.
    skipped: changed && await skippedSinceChange(api, runsOf, workflow.path, mainSha),
    since: streak.at(-1).created_at,
    failedRuns: streak.length + Number(repeated),
    // Earlier runs or additional manual repeats may not have been inspected.
    atLeast: lastPass === -1 || (repeated && runs[1] !== newest),
    url: `https://github.com/${REPOSITORY}/actions/runs/${repeated ? latest.id : newest.id}`,
    ...place,
  };
}

/** Deploys and checks that run outside GitHub Actions report on the newest commit of main. */
async function readOutsideChecks(api, sha) {
  // GitHub's combined `/status` leaves out who reported a result. Only the full list names the creator.
  const [statuses, checks] = await Promise.all([
    readAll(api, `/commits/${sha}/statuses`), readAll(api, `/commits/${sha}/check-runs`, 'check_runs'),
  ]);
  // A source can report more than once on one commit, for example after a rerun. Its newest result counts.
  // Results without a publisher may come from different sources, so all of those count.
  const newest = (items, sourceOf) => [...new Map([...items].sort((a, b) => a.id - b.id)
    .map(item => [sourceOf(item) || item, item])).values()];
  const reported = newest(statuses, item => item.creator?.id && JSON.stringify([item.creator.id, item.context]));
  const outside = newest(checks.filter(item => item.app?.slug !== 'github-actions'),
    item => item.app?.id && JSON.stringify([item.app.id, item.name]));
  const groups = new Map();
  const commitUrl = `https://github.com/${REPOSITORY}/commit/${sha}`;
  const priority = { passing: 0, unknown: 1, pending: 2, failing: 3 };
  const add = (rawName, kind, publisher, state, url) => {
    const name = plainText(rawName);
    const key = `check:${name}`.replace(/[^\w./ :()-]/g, '-').slice(0, 146);
    // Use immutable GitHub publisher IDs and the original name, not the display label.
    // An unbound result cannot prove recovery even if its name matches.
    const source = Number.isSafeInteger(publisher) && publisher > 0 && typeof rawName === 'string'
      ? createHash('sha256').update(JSON.stringify([kind, publisher, rawName])).digest('hex') : 'unbound';
    const group = groups.get(key) ?? { key, name, outside: true, state, url, sources: {} };
    if (priority[state] > priority[group.state]) Object.assign(group, { state, url });
    if (!(source in group.sources) || priority[state] > priority[group.sources[source]]) group.sources[source] = state;
    groups.set(key, group);
  };
  for (const item of reported) {
    const state = ['failure', 'error'].includes(item.state) ? 'failing'
      : item.state === 'pending' ? 'pending' : item.state === 'success' ? 'passing' : 'unknown';
    add(item.context, 'status', item.creator?.id, state, commitUrl);
  }
  for (const item of outside) {
    const state = item.status !== 'completed' ? 'pending'
      : FAILED.has(item.conclusion) ? 'failing' : item.conclusion === 'success' ? 'passing' : 'unknown';
    const url = Number.isSafeInteger(item.id) && item.id > 0
      ? `https://github.com/${REPOSITORY}/runs/${item.id}` : commitUrl;
    add(item.name, 'check-run', item.app?.id, state, url);
  }
  return [...groups.values()];
}

/** Which commit of main the public API runs. It is a fact to show, never a reason to fail. */
async function readLiveApi(api, fetchLive, sha) {
  try {
    const info = await fetchLive();
    const commit = info?.git?.commit;
    if (typeof commit !== 'string' || !SHA.test(commit)) return { known: false };
    if (commit === sha) return { known: true, commit, behind: 0 };
    // ahead_by alone can be zero when the live build is ahead or positive on a fork.
    const { status, ahead_by: behind, behind_by: extra } = await api(`/compare/${commit}...${sha}`);
    const ancestor = status === 'ahead' && extra === 0 && Number.isSafeInteger(behind) && behind > 0;
    return { known: true, commit, behind: ancestor ? behind : null };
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

export function buildQueue({ sha, results, live, repairs, firstSeen = {}, priorSources = {}, now }) {
  const unknown = results.filter(item => !item.outside && item.state === 'unknown').length;
  const queue = { sha, live, now, checked: results.length, unknown, open: [], watching: [], waiting: [], skipped: [], changed: [], byHand: [], unverified: [], outsideSources: {} };
  const outside = new Map(results.filter(item => item.outside).map(item => [item.key, item]));
  const existingOutside = [...new Set([...Object.keys(firstSeen), ...Object.keys(priorSources)])].filter(key => key.startsWith('check:'));
  for (const key of new Set([...outside.keys(), ...existingOutside])) {
    const item = outside.get(key);
    // A result that names no source still counts as a failure. It can never prove a repair.
    const observed = item?.sources ?? (item ? { unbound: item.state } : {});
    const failed = Object.keys(observed).filter(source => observed[source] === 'failing');
    const previouslyOpen = Object.hasOwn(firstSeen, key) || Object.hasOwn(priorSources, key);
    if (!failed.length && !previouslyOpen) continue;
    // A legacy marker does not identify its historical publisher. Even a newly observed
    // same-name failure cannot establish that identity; retain the unbound history.
    const prior = priorSources[key] ?? (previouslyOpen ? ['unbound'] : []);
    const unresolved = [...new Set([...prior, ...failed])].filter(source =>
      source === 'unbound' || observed[source] !== 'passing');
    if (!unresolved.length) continue;
    queue.outsideSources[key] = unresolved;
    const entry = { key, name: item?.name ?? key.slice(6), outside: true,
      required: false, since: firstSeen[key] ?? (previouslyOpen ? null : now), firstLook: !previouslyOpen,
      repairs: [...(repairs.get(key) ?? [])],
      url: item?.url ?? `https://github.com/${REPOSITORY}/commit/${sha}` };
    if (failed.length) queue.open.push(entry);
    else queue.unverified.push({ ...entry, reason: unresolved.includes('unbound')
      ? 'source identity unverified; no verified passing result'
      : unresolved.some(source => observed[source] === 'pending') ? 'current result pending' : !item || unresolved.some(source => !(source in observed))
        ? 'no current result from the previously failing source' : 'no verified passing result' });
  }
  for (const item of results) {
    if (item.outside || item.state !== 'failing') continue;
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
  queue.open.sort((a, b) => Number(b.required) - Number(a.required) || Date.parse(a.since ?? now) - Date.parse(b.since ?? now));
  return queue;
}

const day = iso => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
const line = item => {
  const count = item.failedRuns ? `, ${item.atLeast ? 'at least ' : ''}${item.failedRuns} failed ${item.failedRuns === 1 ? 'run' : 'runs'}` : '';
  return `**${item.name}**${item.required ? ' (required for merging)' : ''}: ${item.firstLook ? 'failing now' : item.since ? `failing since ${day(item.since)}` : 'failing; first-seen date unavailable'}${count}.`
    + `${item.where ? ` Breaks at: ${item.where}.` : ''}${item.skipped ? ' It changed after that, and its newer run was skipped. The reason is not checked, so a repair is not proven.' : ''}${item.repairs.length ? ` Fix proposed in ${item.repairs.map(number => `#${number}`).join(', ')}.` : ''} [Newest result](${item.url}). Item: \`${item.key}\`.`;
};

export function renderIssue(queue) {
  const section = (title, items, text) => (items.length ? ['', `## ${title}`, '', ...items.map(text)] : []);
  const { live } = queue;
  return [
    MARKER,
    'This list shows what is failing on main now. It closes only when no tracked repair or unresolved external result remains.',
    '',
    `## To fix: ${queue.open.length}`,
    '',
    ...(queue.open.length ? queue.open.map((item, index) => `${index + 1}. ${line(item)}`) : ['Nothing.']),
    ...section('Previous external failure, not proven fixed', queue.unverified, item => `- **${item.name}**: ${item.reason}; ${item.since ? `first seen ${day(item.since)}` : 'first-seen date unavailable'}. [Current evidence](${item.url}). Item: \`${item.key}\`.`),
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
        + (live.behind === 0 ? 'the newest commit of main.' : live.behind == null
          ? 'whose distance from main could not be confirmed.' : `${live.behind} commits behind main.`)
      : 'The commit of the public API could not be read.',
    '',
    '## How an item leaves this list',
    '',
    'Fix it in a pull request, get the review, merge, and let that workflow pass on main. Nobody ticks an item off.',
    'External checks require a passing result from the previously failing source. Missing or inconclusive results are not repairs.',
    'A pull request says what it fixes with a line like `Repair item: workflow:ci.yml`. Its number then shows up next to that item.',
    'This list gives no permission to merge, deploy, spend or change access.',
    '',
    `Checked ${day(queue.now)} on ${queue.sha.slice(0, 7)}: ${queue.checked} workflows and outside checks.`
      + (queue.unknown ? ` ${queue.unknown} of them have no result on main yet, so this list cannot say if they work.` : ''),
    `<!-- outside:${JSON.stringify(queue.outsideSources)} -->`,
    `<!-- open:${JSON.stringify(Object.fromEntries([...queue.open, ...queue.unverified].filter(item => item.since).map(item => [item.key, item.since])))} -->`,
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

// The existing public readOpen helper remains tolerant for callers that inspect arbitrary
// text. A bot-owned persisted issue is different: malformed evidence must stop writes.
function readMarker(body, name, { optional = false, validate }) {
  const text = body ?? '';
  const starts = text.split('<!-- ' + name + ':').length - 1;
  if (!starts && optional) return {};
  const match = new RegExp('^<!-- ' + name + ':(\\{.*\\}) -->$', 'm').exec(text);
  if (starts !== 1 || !match) throw new Error('Invalid repair queue ' + name + ' marker');
  let parsed;
  try { parsed = JSON.parse(match[1]); } catch { throw new Error('Invalid repair queue ' + name + ' marker'); }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object'
      || !Object.entries(parsed).every(([key, value]) => KEY.test(key) && validate(key, value))) {
    throw new Error('Invalid repair queue ' + name + ' marker');
  }
  return parsed;
}

function readOpenStrict(body) {
  return readMarker(body, 'open', { validate: (_key, since) =>
    typeof since === 'string' && Number.isFinite(Date.parse(since)) });
}

function readOutsideSources(body) {
  return readMarker(body, 'outside', { optional: true, validate: (key, sources) =>
    key.startsWith('check:') && Array.isArray(sources) && sources.length > 0
    && sources.every(source => typeof source === 'string' && (source === 'unbound' || /^[a-f0-9]{64}$/.test(source))) });
}

export async function findIssue(api) {
  const issues = await api(`/issues?state=all&labels=${QUEUE_LABEL}&per_page=100`);
  // Anyone can open an issue that looks like this one. Only the workflow's own issue is updated.
  return issues.find(item => !item.pull_request && item.user?.login === BOT && item.body?.startsWith(MARKER)) ?? null;
}

export async function syncIssue({ api, queue, issue }) {
  const body = renderIssue(queue);
  // A deferred failure is not a successful repair. Keep the queue visible until
  // qualifying passing evidence arrives, without treating deferred rows as new
  // immediate-action failures (only queue.open drives notification comments).
  const unresolved = [queue.open, queue.unverified, queue.watching, queue.waiting,
    queue.skipped, queue.changed, queue.byHand].some(items => items.length > 0);
  const state = unresolved ? 'open' : 'closed';
  if (!issue) {
    if (state === 'closed') return 'nothing to report';
    await api('/labels', { method: 'POST', body: { name: QUEUE_LABEL, color: 'B60205', description: 'What is failing on main' }, allow: [422] });
    const made = await api('/issues', { method: 'POST', body: { title: QUEUE_TITLE, body, labels: [QUEUE_LABEL] } });
    return `opened #${made.number}`;
  }
  const before = readOpenStrict(issue.body);
  const priorSources = readOutsideSources(issue.body);
  // Editing an issue tells nobody. A comment does, so there is one only when something new breaks.
  // It goes first: the issue remembers what it lists, so a comment that fails is sent on the next run.
  const fresh = queue.open.filter(item => !(item.key in before) && !(item.key in priorSources));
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
  const queue = buildQueue({ ...state, firstSeen: issue ? readOpenStrict(issue.body) : {}, priorSources: readOutsideSources(issue?.body), now });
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
