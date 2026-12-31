import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRepairIntake } from './governed-repair-intake.mjs';
import { MARKER, QUEUE_LABEL, REPOSITORY, githubClient, plainText, readOpen, run } from './repair-queue.mjs';

const MAIN = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const LIVE = 'c'.repeat(40);
const NOW = '2026-12-25T18:00:00.000Z';
const at = hour => `2026-12-25T${String(hour).padStart(2, '0')}:00:00Z`;
let nextRun = 1;
const result = (conclusion, hour, event = 'push', extra = {}) => ({
  id: nextRun++, head_branch: 'main', head_sha: MAIN, head_repository: { full_name: REPOSITORY },
  status: 'completed', conclusion, event, created_at: at(hour), ...extra,
});

/** A small GitHub: workflows with their runs, one list of issues, and a record of every write. */
function github({ workflows, jobs = {}, statuses = [], checks = [], files = {}, lastChange = {}, issues = [], pulls = [], broken }) {
  const writes = [];
  const rows = Object.entries(workflows).map(([file, runs], index) => ({
    id: index + 1, name: file.replace('.yml', ''), path: `.github/workflows/${file}`, state: 'active', runs,
  }));
  const api = async (path, { method = 'GET', body } = {}) => {
    const url = new URL(`https://x${path}`);
    if (broken && url.pathname.includes(broken)) throw new Error('GitHub answered 500');
    if (method !== 'GET') {
      writes.push({ method, path, body });
      if (path === '/issues') {
        const made = { ...body, number: 7, state: 'open', user: { login: 'github-actions[bot]' } };
        issues.push(made);
        return made;
      }
      if (method === 'PATCH') Object.assign(issues.find(item => path === `/issues/${item.number}`), body);
      return {};
    }
    const paged = items => items.slice((url.searchParams.get('page') - 1) * 100, url.searchParams.get('page') * 100);
    if (url.pathname === '/actions/workflows') return { workflows: paged(rows) };
    if (url.pathname === '/commits/main') return { sha: MAIN };
    // As on GitHub, the combined status names no creator. The full list does.
    if (url.pathname.endsWith('/status')) return { statuses: paged(statuses.map(item => ({ ...item, creator: undefined }))) };
    if (url.pathname.endsWith('/statuses')) return paged(statuses);
    if (url.pathname.endsWith('/check-runs')) return { check_runs: paged(checks.map(item => ({ status: 'completed', ...item }))) };
    if (url.pathname.startsWith('/compare/')) return { status: 'ahead', ahead_by: 133, behind_by: 0 };
    if (url.pathname === '/issues') return issues;
    if (url.pathname === '/commits') {
      const date = lastChange[url.searchParams.get('path').split('/').at(-1)];
      return date ? [{ commit: { committer: { date } } }] : [];
    }
    if (url.pathname === '/pulls' && url.searchParams.get('state') === 'open') return paged(pulls);
    if (url.pathname.startsWith('/contents/')) return { sha: files[`${url.pathname.split('/').at(-1)}@${url.searchParams.get('ref')}`] ?? 'same' };
    const job = /^\/actions\/runs\/(\d+)\/jobs$/.exec(url.pathname);
    if (job) return { jobs: paged(jobs[job[1]] ?? [{ name: 'build', conclusion: 'failure', steps: [{ name: 'Test', conclusion: 'failure' }] }]) };
    const workflow = /^\/actions\/workflows\/(\d+)\/runs$/.exec(url.pathname);
    if (workflow) {
      const [event, status] = ['event', 'status'].map(name => url.searchParams.get(name));
      if (!['completed', 'success', 'failure', 'timed_out', 'skipped'].includes(status)) throw new Error(`GitHub answered 422 to status=${status}`);
      const all = rows[workflow[1] - 1].runs.filter(item => (!event || item.event === event) && [item.status, item.conclusion].includes(status))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      return { total_count: all.length, workflow_runs: all.slice(0, Number(url.searchParams.get('per_page'))) };
    }
    throw new Error(`the test has no answer for ${path}`);
  };
  const check = (options = {}) => run({ api, fetchLive: async () => ({ git: { commit: LIVE } }), hasFile: () => true, now: NOW, ...options });
  return { api, check, writes, issues, rows };
}
const names = items => items.map(item => item.name);

test('finds a failure that the last 50 runs of the repository no longer show', async () => {
  const failed = result('failure', 1);
  const noise = Array.from({ length: 50 }, (_, index) => result('startup_failure', 2 + (index % 10), 'issue_comment'));
  const { check } = github({ workflows: { 'solana.yml': [failed], 'comments.yml': noise } });

  // The older intake reads one window of 50 runs.
  const intakeSees = runs => buildRepairIntake({
    repository: REPOSITORY, observedAt: NOW, pulls: [], actionRunId: '1', actionRunAttempt: '1',
    runs: runs.map(item => ({ databaseId: item.id, workflowName: 'x', headBranch: 'main', status: item.status, conclusion: item.conclusion, event: item.event, createdAt: item.created_at })),
  }).candidates.some(item => item.reference === String(failed.id));
  assert.equal(intakeSees([failed]), true);
  assert.equal(intakeSees([...noise, failed].slice(0, 50)), false);

  const { queue } = await check();
  assert.deepEqual(names(queue.open), ['solana']);
  assert.equal(queue.open[0].where, 'build → Test');
});

test('looks past runs that comments start when they fill the whole page of one workflow', async () => {
  const noise = Array.from({ length: 40 }, () => result('startup_failure', 12, 'issue_comment'));
  const { check } = github({ workflows: { 'review.yml': [...noise, result('failure', 3)] } });
  assert.deepEqual(names((await check()).queue.open), ['review']);
});

test('looks past runs started by hand when they fill the whole page of one workflow', async () => {
  const byHand = Array.from({ length: 40 }, () => result('failure', 12, 'workflow_dispatch'));
  const { check } = github({ workflows: { 'deploy.yml': [...byHand, result('failure', 3)] } });
  const { queue } = await check();
  assert.deepEqual([names(queue.open), names(queue.byHand)], [['deploy'], []]);
});

test('says how many workflows have no result on main', async () => {
  const world = github({ workflows: { 'broken.yml': [result('failure', 3)], 'new.yml': [], 'cancelled.yml': [result('cancelled', 3)] } });
  await world.check();
  assert.match(world.issues[0].body, /: 3 workflows and outside checks\. 2 of them have no result on main yet/);
});

test('counts each run once when it looks past the first page, also one that could not start', async () => {
  const cancelled = Array.from({ length: 40 }, () => result('cancelled', 12, 'workflow_dispatch'));
  const { check } = github({ workflows: { 'broken.yml': [...cancelled, result('startup_failure', 9), result('failure', 8), result('success', 7)] } });
  const [item] = (await check()).queue.open;
  assert.deepEqual([item.name, item.failedRuns, item.since, item.atLeast], ['broken', 2, at(8), false]);
});

test('looks past skipped runs when they fill the whole page of one workflow', async () => {
  const skipped = Array.from({ length: 40 }, () => result('skipped', 12, 'workflow_run'));
  const { check } = github({ workflows: {
    'recover.yml': [...skipped, result('timed_out', 3, 'workflow_run'), result('success', 2, 'workflow_run')],
    'fine.yml': [...skipped, result('success', 3, 'workflow_run'), result('failure', 2, 'workflow_run')],
  } });
  assert.deepEqual(names((await check()).queue.open), ['recover']);
});

test('counts the failures since the last pass and names the first one', async () => {
  const { check } = github({ workflows: { 'ci.yml': [result('failure', 9), result('failure', 8), result('cancelled', 7), result('failure', 6), result('success', 5), result('failure', 1)] } });
  const [item] = (await check()).queue.open;
  assert.deepEqual([item.failedRuns, item.since, item.atLeast, item.required], [3, at(6), false, true]);
});

test('results from branches, forks and pull requests never count', async () => {
  const { check } = github({ workflows: { 'ci.yml': [
    result('failure', 9, 'push', { head_branch: 'feature' }), result('failure', 9, 'pull_request'),
    result('failure', 9, 'push', { head_repository: { full_name: 'someone/GLORIFIER' } }), result('success', 2),
  ] } });
  assert.deepEqual((await check()).queue.open, []);
});

test('a run started by hand can prove a repair but cannot break main', async () => {
  const { check } = github({ workflows: {
    'broken-by-hand.yml': [result('failure', 9, 'workflow_dispatch'), result('success', 5)],
    'repaired-by-hand.yml': [result('success', 9, 'workflow_dispatch'), result('failure', 5)],
    'only-by-hand.yml': [result('failure', 9, 'workflow_dispatch')],
  } });
  const { queue } = await check();
  assert.deepEqual(names(queue.open), []);
  assert.deepEqual(names(queue.byHand), ['only-by-hand']);
});

test('a manual repeat of the same failing step on the same revision updates the evidence without a new alert', async () => {
  const push = result('failure', 10, 'push', { id: 52095300729 });
  const repeat = result('failure', 11, 'workflow_dispatch', { id: 52101013976 });
  const history = [result('success', 7), push];
  const { check, issues, writes } = github({ workflows: { 'solana.yml': history } });
  await check();
  writes.length = 0;
  history.push(repeat);
  const [item] = (await check()).queue.open;
  assert.deepEqual([item.event, item.since, item.failedRuns], ['push', at(10), 2]);
  assert.equal(item.url, `https://github.com/${REPOSITORY}/actions/runs/52101013976`);
  assert.match(issues[0].body, /2 failed runs\. Breaks at: build → Test\./);
  assert.deepEqual(writes.map(write => write.method), ['PATCH']);
});

test('a manual failure cannot replace unrelated evidence or turn a single missed timed run into an alert', async () => {
  const differentStep = result('failure', 9, 'workflow_dispatch');
  const sameStep = result('failure', 10, 'workflow_dispatch');
  const original = result('failure', 7);
  const { check } = github({
    workflows: {
      'old.yml': [original, result('failure', 8, 'workflow_dispatch', { head_sha: OLD })],
      'other.yml': [original, differentStep],
      'timed.yml': [result('success', 6, 'schedule'), result('failure', 7, 'schedule'), sameStep],
    },
    // The two step names render the same after cleaning but are distinct in GitHub.
    jobs: { [differentStep.id]: [{ name: 'build', conclusion: 'failure', steps: [{ name: 'Test!', conclusion: 'failure' }] }] },
  });
  const { queue } = await check();
  assert.deepEqual(names(queue.open), ['old', 'other']);
  for (const item of queue.open) {
    assert.equal(item.failedRuns, 1);
    assert.equal(item.url, `https://github.com/${REPOSITORY}/actions/runs/${original.id}`);
  }
  assert.deepEqual(names(queue.watching), ['timed']);
});

test('a failure from before the workflow file changed waits for its next run', async () => {
  const { check } = github({
    workflows: { 'changed.yml': [result('failure', 5, 'push', { head_sha: OLD })], 'same.yml': [result('failure', 5, 'push', { head_sha: OLD })] },
    files: { [`changed.yml@${OLD}`]: 'before', [`changed.yml@${MAIN}`]: 'after' },
  });
  const { queue } = await check();
  assert.deepEqual([names(queue.open), names(queue.changed)], [['same'], ['changed']]);
});

test('a skipped run proves neither a repair nor that the owner switched the workflow off', async () => {
  const failed = event => [result('failure', 10, event, { head_sha: OLD }), result('failure', 9, event, { head_sha: OLD })];
  const changed = name => ({ [`${name}@${OLD}`]: 'before', [`${name}@${MAIN}`]: 'after' });
  const { check, issues } = github({
    files: { ...changed('skipped.yml'), ...changed('ci.yml'), ...changed('waits.yml'), ...changed('between.yml') },
    lastChange: { 'skipped.yml': at(13), 'ci.yml': at(13), 'waits.yml': at(13), 'between.yml': at(13) },
    workflows: {
      // Runs started by comments fill the first page, so the skipped run is not on it.
      'skipped.yml': [...Array.from({ length: 40 }, () => result('skipped', 17, 'issue_comment')), result('skipped', 16, 'schedule'), ...failed('schedule')],
      // The same for a check that main requires.
      'ci.yml': [result('skipped', 16), ...failed('push')],
      // The same failures and the same skipped run, but nobody changed the workflow.
      'hidden.yml': [result('skipped', 16, 'schedule'), ...failed('schedule')],
      // Changed too, and no timed run has come since. A skipped comment run says nothing.
      'waits.yml': [result('skipped', 17, 'issue_comment'), ...failed('schedule')],
      // GitHub skipped a run after the failure, but the file changed once more after that.
      'between.yml': [result('skipped', 12, 'schedule'), ...failed('schedule')],
    },
  });
  const { queue } = await check();
  assert.deepEqual(names(queue.skipped), ['skipped']);
  assert.deepEqual(names(queue.open), ['ci', 'hidden']);
  assert.deepEqual(names(queue.changed), ['waits', 'between']);
  const [{ body }] = issues;
  const history = 'failing since 2026-12-25 09:00 UTC, at least 2 failed runs. Breaks at: build → Test. It changed after that, and its newer run was skipped. The reason is not checked, so a repair is not proven.';
  assert.ok(body.includes(`## Changed and then skipped, not proven fixed\n\n- **skipped**: ${history}`), body);
  assert.ok(body.includes(`1. **ci** (required for merging): ${history}`), body);
  assert.doesNotMatch(body, /switche[sd] (?:it )?(?:off|on)|owner/i);
});

test('skipped runs cost the same few requests, however many there are', async () => {
  const asked = async skipped => {
    const world = github({
      files: { [`busy.yml@${OLD}`]: 'before', [`busy.yml@${MAIN}`]: 'after' }, lastChange: { 'busy.yml': at(20) },
      workflows: { 'busy.yml': [...Array.from({ length: skipped }, (_, index) => result('skipped', 12, 'push', { head_sha: String(index).padStart(40, '0') })), result('failure', 5, 'push', { head_sha: OLD })] },
    });
    let requests = 0;
    const { queue } = await world.check({ api: (...call) => { requests += 1; return world.api(...call); } });
    assert.deepEqual(names(queue.changed), ['busy']);
    return requests;
  };
  assert.equal(await asked(25), await asked(1));
});

test('one missed timed run is watched, two in a row are a defect', async () => {
  const { check } = github({ workflows: {
    'once.yml': [result('failure', 9, 'schedule'), result('success', 8, 'schedule')],
    'twice.yml': [result('failure', 9, 'schedule'), result('failure', 8, 'schedule'), result('success', 7, 'schedule')],
  } });
  const { queue } = await check();
  assert.deepEqual([names(queue.open), names(queue.watching)], [['twice'], ['once']]);
});

test('a timed job that failed once is not watched for longer than two days', async () => {
  const world = github({ workflows: { 'weekly.yml': [result('failure', 9, 'schedule'), result('success', 8, 'schedule')] } });
  const seen = async now => { const { queue } = await world.check({ now }); return [names(queue.open), names(queue.watching)]; };
  assert.deepEqual(await seen('2026-12-27T08:59:00.000Z'), [[], ['weekly']]);
  assert.deepEqual(await seen('2026-12-27T09:00:00.000Z'), [['weekly'], []]);
});

test('jobs that never got a machine are kept apart, except for a check that merging needs', async () => {
  const sdk = result('failure', 9);
  const codeql = result('failure', 9);
  const never = [{ name: 'macos', conclusion: 'cancelled', steps: [] }, { name: 'linux', conclusion: 'success', steps: [] }];
  const { check } = github({ workflows: { 'native-sdk.yml': [sdk], 'codeql.yml': [codeql] }, jobs: { [sdk.id]: never, [codeql.id]: never } });
  const { queue } = await check();
  assert.deepEqual([names(queue.open), names(queue.waiting)], [['codeql'], ['native-sdk']]);
});

test('lists failing checks from outside GitHub Actions and remembers when each was first seen', async () => {
  const world = github({
    workflows: { 'ci.yml': [result('success', 1)] },
    statuses: [{ context: 'Railway', state: 'success' }, { context: 'Mastra Deploy (production)', state: 'failure' }],
    checks: [{ name: 'Workers Builds: glorifier', conclusion: 'failure', app: { slug: 'cloudflare' } }, { name: 'test', conclusion: 'failure', app: { slug: 'github-actions' } }],
  });
  assert.deepEqual(names((await world.check()).queue.open), ['Mastra Deploy (production)', 'Workers Builds: glorifier']);
  // The check is new on every commit, so its first look can't tell since when it fails.
  assert.match(world.issues[0].body, /\*\*Mastra Deploy \(production\)\*\*: failing now\./);
  const later = await world.check({ now: '2026-12-26T18:00:00.000Z' });
  assert.equal(later.queue.open[0].since, NOW);
  assert.match(world.issues[0].body, /\*\*Mastra Deploy \(production\)\*\*: failing since 2026-12-25 18:00 UTC\./);
});

test('an outside failure stays unresolved across absence, pending, or another source passing', async () => {
  const statuses = [{ context: 'Deploy', state: 'failure', creator: { id: 1 } }, { context: 'Slow but fine', state: 'pending' }];
  const checks = [{ name: 'Scan', conclusion: 'failure', app: { id: 2, slug: 'other' }, id: 22 }, { name: 'Gone', conclusion: 'failure', app: { id: 3, slug: 'other' } }];
  const { check, writes, issues } = github({ workflows: { 'ci.yml': [result('success', 1)] }, statuses, checks });
  assert.deepEqual(names((await check()).queue.open), ['Deploy', 'Scan', 'Gone']);
  assert.match(issues[0].body, /github.com\/GLORIFIER7\/GLORIFIER\/runs\/22/);

  statuses[0].state = 'pending';
  Object.assign(checks[0], { status: 'in_progress', conclusion: null });
  checks.pop();
  writes.length = 0;
  let queue = (await check()).queue;
  assert.deepEqual(names(queue.open), []);
  assert.deepEqual(names(queue.unverified).sort(), ['Deploy', 'Gone', 'Scan']);
  assert.equal(issues[0].state, 'open');
  assert.doesNotMatch(issues[0].body, /Gone\*\*: failing now/);
  assert.match(issues[0].body, /no current result/);

  // Same name from a different app cannot prove the original failure was repaired.
  checks.push({ name: 'Gone', conclusion: 'success', app: { id: 4, slug: 'other' } });
  statuses[0].state = 'failure';
  await check();
  assert.deepEqual(writes.map(item => item.method), ['PATCH', 'PATCH'], 'the same failure is not announced again');
  statuses[0].state = 'success';
  Object.assign(checks[0], { status: 'completed', conclusion: 'success' });
  queue = (await check()).queue;
  assert.deepEqual(names(queue.unverified), ['Gone']);
  assert.equal(issues[0].state, 'open');

  checks.push({ name: 'Gone', conclusion: 'neutral', app: { id: 3, slug: 'other' } });
  assert.deepEqual(names((await check()).queue.unverified), ['Gone']);
  checks.at(-1).conclusion = 'success';
  assert.deepEqual((await check()).queue.unverified, []);
  assert.equal(issues[0].state, 'closed');
});

test('disappearing last failure keeps the same issue open without a new repair alert', async () => {
  const checks = [{ name: 'Deploy', conclusion: 'failure', app: { id: 3, slug: 'other' } }];
  const { check, writes, issues } = github({ workflows: { 'ci.yml': [result('success', 1)] }, checks });
  await check();
  checks.pop();
  writes.length = 0;
  await check();
  assert.equal(issues[0].state, 'open');
  assert.deepEqual(writes.map(item => item.method), ['PATCH']);
  assert.match(issues[0].body, /no current result/);
});

test('same-name success from a different status creator or interface cannot clear a failure', async () => {
  const statuses = [{ context: 'Deploy', state: 'failure', creator: { id: 1 } }];
  const checks = [];
  const { check, issues } = github({ workflows: { 'ci.yml': [result('success', 1)] }, statuses, checks });
  await check();
  statuses[0] = { context: 'Deploy', state: 'success', creator: { id: 2 } };
  checks.push({ name: 'Deploy', conclusion: 'success', app: { id: 1, slug: 'other' } });
  assert.deepEqual(names((await check()).queue.unverified), ['Deploy']);
  assert.equal(issues[0].state, 'open');
  statuses[0].creator.id = 1;
  assert.deepEqual((await check()).queue.unverified, []);
  assert.equal(issues[0].state, 'closed');
});

test('only the newest result of a source on one commit counts, in whatever order GitHub lists them', async () => {
  const statuses = [{ id: 1, context: 'Deploy', state: 'failure', creator: { id: 1 } }];
  const checks = [{ id: 11, name: 'Scan', conclusion: 'failure', app: { id: 2, slug: 'other' } }];
  const { check, issues } = github({ workflows: { 'ci.yml': [result('success', 1)] }, statuses, checks });
  const seen = async () => { const { queue } = await check(); return [names(queue.open).sort(), names(queue.unverified).sort()]; };
  assert.deepEqual(await seen(), [['Deploy', 'Scan'], []]);

  // GitHub lists statuses newest first. The order of the check runs is the other way around here.
  statuses.unshift({ id: 2, context: 'Deploy', state: 'pending', creator: { id: 1 } });
  checks.push({ id: 12, name: 'Scan', status: 'in_progress', conclusion: null, app: { id: 2, slug: 'other' } });
  assert.deepEqual(await seen(), [[], ['Deploy', 'Scan']]);

  // A rerun that passes proves the repair, also when another source passes later.
  statuses.unshift({ id: 4, context: 'Deploy', state: 'success', creator: { id: 9 } }, { id: 3, context: 'Deploy', state: 'success', creator: { id: 1 } });
  checks.push({ id: 13, name: 'Scan', conclusion: 'success', app: { id: 2, slug: 'other' } });
  assert.deepEqual(await seen(), [[], []]);
  assert.equal(issues[0].state, 'closed');

  // An older pass doesn't hide a newer failure.
  statuses.unshift({ id: 5, context: 'Deploy', state: 'error', creator: { id: 1 } });
  checks.push({ id: 14, name: 'Scan', conclusion: 'timed_out', app: { id: 2, slug: 'other' } });
  assert.deepEqual(await seen(), [['Deploy', 'Scan'], []]);
});

test('results without a publisher all count, so none of them hides a failure', async () => {
  const { check, issues } = github({ workflows: { 'ci.yml': [result('success', 1)] },
    statuses: [{ id: 2, context: 'Deploy', state: 'success' }, { id: 1, context: 'Deploy', state: 'failure', creator: null }] });
  assert.deepEqual(names((await check()).queue.open), ['Deploy']);
  assert.match(issues[0].body, /<!-- outside:\{"check:Deploy":\["unbound"\]\} -->/);
});

test('legacy missing external result cannot be cleared by an unbound success', async () => {
  const issue = { number: 7, state: 'open', user: { login: 'github-actions[bot]' }, body: MARKER + '\n<!-- open:{"check:Legacy":"' + NOW + '"} -->' };
  const checks = [{ name: 'Legacy', conclusion: 'success', app: { id: 4, slug: 'other' } }];
  const { check, writes } = github({ workflows: { 'ci.yml': [result('success', 1)] }, checks, issues: [issue] });
  const { queue } = await check();
  assert.deepEqual(names(queue.unverified), ['Legacy']);
  assert.equal(issue.state, 'open');
  assert.deepEqual(writes.map(x => x.method), ['PATCH']);
});

test('legacy failure identity cannot be inferred from a later same-name failure', async () => {
  const issue = { number: 7, state: 'open', user: { login: 'github-actions[bot]' },
    body: MARKER + '\n<!-- open:{"check:Deploy":"' + NOW + '"} -->' };
  const checks = [{ name: 'Deploy', conclusion: 'failure', app: { id: 2, slug: 'other' } }];
  const { check, writes } = github({ workflows: { 'ci.yml': [result('success', 1)] }, checks, issues: [issue] });
  await check();
  assert.deepEqual(writes.map(item => item.method), ['PATCH']);
  assert.match(issue.body, /"unbound"/);
  checks[0].conclusion = 'success';
  assert.deepEqual(names((await check()).queue.unverified), ['Deploy']);
  assert.equal(issue.state, 'open');
});

test('a valid prior source survives a missing first-seen entry without inventing its date or alerting again', async () => {
  const checks = [{ name: 'Deploy', conclusion: 'failure', app: { id: 2, slug: 'other' } }];
  const { check, issues, writes } = github({ workflows: { 'ci.yml': [result('success', 1)] }, checks });
  await check();
  issues[0].body = issues[0].body.replace(/<!-- open:.* -->/, '<!-- open:{} -->');
  checks.pop();
  writes.length = 0;
  assert.deepEqual(names((await check()).queue.unverified), ['Deploy']);
  assert.equal(issues[0].state, 'open');
  assert.match(issues[0].body, /first-seen date unavailable/);
  checks.push({ name: 'Deploy', conclusion: 'failure', app: { id: 2, slug: 'other' } });
  await check();
  assert.deepEqual(writes.map(item => item.method), ['PATCH', 'PATCH']);
  checks[0].conclusion = 'success';
  await check();
  assert.equal(issues[0].state, 'closed');
});

test('malformed persisted queue markers stop before a write', async () => {
  const validOpen = '<!-- open:{"check:Deploy":"' + NOW + '"} -->';
  const validSource = '<!-- outside:{"check:Deploy":["' + 'a'.repeat(64) + '"]} -->';
  for (const marker of [
    validSource, validSource + '\n<!-- open:{broken} -->',
    validOpen + '\n<!-- outside:{broken} -->',
    validOpen + '\n<!-- outside:{"check:Deploy":["invalid"]} -->',
    validOpen + '\n' + validOpen, validOpen + '\n' + validSource + '\n' + validSource,
  ]) {
    const issue = { number: 7, state: 'open', user: { login: 'github-actions[bot]' }, body: MARKER + '\n' + marker };
    const { check, writes } = github({ workflows: { 'ci.yml': [result('success', 1)] }, issues: [issue] });
    await assert.rejects(check(), /Invalid repair queue .* marker/);
    assert.deepEqual(writes, []);
    assert.equal(issue.state, 'open');
  }
});

test('reads past the first 100 workflows, jobs, checks, statuses and pull requests', async () => {
  const failed = result('failure', 5);
  const passing = Array.from({ length: 100 }, (_, index) => [`ok-${index}.yml`, [result('success', 1)]]);
  const ok = Array.from({ length: 100 }, (_, index) => ({ name: `ok ${index}`, context: `ok ${index}`, state: 'success', conclusion: 'success' }));
  const { check } = github({
    workflows: { ...Object.fromEntries(passing), 'last.yml': [failed] },
    jobs: { [failed.id]: [...ok, { name: 'job 101', conclusion: 'failure', steps: [] }] },
    statuses: [...ok, { context: 'Status 101', state: 'failure' }],
    checks: [...ok, { name: 'Check 101', conclusion: 'failure', app: { slug: 'other' } }],
    pulls: [...ok, { number: 101, body: 'Repair item: workflow:last.yml', head: { repo: { full_name: REPOSITORY } } }],
  });
  const { queue } = await check();
  assert.deepEqual(queue.open[0].repairs, [101]);
  assert.deepEqual(names(queue.open), ['last', 'Status 101', 'Check 101']);
  assert.equal(queue.open[0].where, 'job 101');
});

test('opens one issue, updates it in place, comments only on new failures, then closes and reopens it', async () => {
  const history = [result('failure', 5)];
  const other = [result('success', 1)];
  const { check, writes, issues, rows } = github({ workflows: { 'a.yml': history, 'b.yml': other } });
  const step = async () => { writes.length = 0; const { outcome } = await check(); return [outcome, writes.map(item => `${item.method} ${item.path}`)]; };

  assert.deepEqual(await step(), ['opened #7', ['POST /labels', 'POST /issues']]);
  assert.deepEqual(issues[0].labels, [QUEUE_LABEL]);
  assert.deepEqual(await step(), ['updated #7, open, 0 new', ['PATCH /issues/7']]);

  rows[1].runs.push(result('failure', 6));
  assert.deepEqual(await step(), ['updated #7, open, 1 new', ['POST /issues/7/comments', 'PATCH /issues/7']]);
  assert.match(writes[0].body.body, /\*\*b\*\*/);
  assert.doesNotMatch(writes[0].body.body, /\*\*a\*\*/);

  for (const row of rows) row.runs.push(result('success', 10));
  assert.deepEqual(await step(), ['updated #7, closed, 0 new', ['PATCH /issues/7']]);
  assert.equal(issues[0].state, 'closed');

  rows[0].runs.push(result('failure', 11));
  assert.deepEqual(await step(), ['updated #7, open, 1 new', ['POST /issues/7/comments', 'PATCH /issues/7']]);
  assert.equal(issues[0].state, 'open');
});

test('a new failure is announced on the next run when its comment could not be posted', async () => {
  const { api, check, writes, rows } = github({ workflows: { 'a.yml': [result('failure', 5)], 'b.yml': [result('success', 1)] } });
  await check();
  rows[1].runs.push(result('failure', 6));
  const noComments = async (path, options) => {
    if (path.endsWith('/comments')) throw new Error('GitHub answered 502');
    return api(path, options);
  };
  await assert.rejects(run({ api: noComments, fetchLive: async () => null, hasFile: () => true, now: NOW }), /502/);
  writes.length = 0;
  assert.equal((await check()).outcome, 'updated #7, open, 1 new');
  assert.match(writes[0].body.body, /\*\*b\*\*/);
});

test('keeps the queue open until deferred failures have passing evidence', async () => {
  const changed = result('failure', 5, 'push', { head_sha: OLD });
  const skipped = result('failure', 6, 'push', { head_sha: OLD });
  const waiting = result('failure', 9);
  const world = github({
    workflows: {
      'changed.yml': [changed],
      'skipped.yml': [skipped, result('skipped', 12)],
      'timed.yml': [result('success', 7, 'schedule'), result('failure', 8, 'schedule')],
      'waiting.yml': [waiting],
      'manual.yml': [result('failure', 10, 'workflow_dispatch')],
    },
    files: {
      [`changed.yml@${OLD}`]: 'before', [`changed.yml@${MAIN}`]: 'after',
      [`skipped.yml@${OLD}`]: 'before', [`skipped.yml@${MAIN}`]: 'after',
    },
    lastChange: { 'skipped.yml': at(11) },
    jobs: { [waiting.id]: [{ name: 'macos', conclusion: 'cancelled', steps: [] }] },
  });
  const first = await world.check();
  assert.equal(first.queue.open.length, 0);
  assert.deepEqual([first.queue.changed.length, first.queue.skipped.length, first.queue.watching.length,
    first.queue.waiting.length, first.queue.byHand.length], [1, 1, 1, 1, 1]);
  assert.equal(first.outcome, 'opened #7');
  assert.equal(world.issues[0].state, 'open');
  world.writes.length = 0;
  assert.equal((await world.check()).outcome, 'updated #7, open, 0 new');
  assert.deepEqual(world.writes.map(write => write.method), ['PATCH']);
  for (const row of world.rows) row.runs.push(result('success', 17));
  assert.equal((await world.check()).outcome, 'updated #7, closed, 0 new');
  assert.equal(world.issues[0].state, 'closed');
});

test('writes nothing when all is well and there is no list yet', async () => {
  const { check, writes } = github({ workflows: { 'ci.yml': [result('success', 1)] } });
  assert.equal((await check()).outcome, 'nothing to report');
  assert.deepEqual(writes, []);
});

test('a failed read never writes, so it cannot close the list', async () => {
  for (const broken of ['/actions/workflows', '/runs', '/check-runs', '/issues', '/pulls']) {
    const { check, writes } = github({ workflows: { 'ci.yml': [result('failure', 1)] }, broken });
    await assert.rejects(check(), /GitHub answered 500/);
    assert.deepEqual(writes, []);
  }
  const { check, writes } = github({ workflows: { 'ci.yml': [result('failure', 1)] } });
  await assert.rejects(check({ hasFile: () => false }), /no workflow of this checkout/);
  assert.deepEqual(writes, []);
});

test('shows every open pull request that fixes an item, and leaves out forks', async () => {
  const from = (number, repository, body) => ({ number, body, head: { repo: repository && { full_name: repository } } });
  const { check, issues } = github({
    workflows: { 'a.yml': [result('failure', 1)], 'b.yml': [result('failure', 2)], 'c.yml': [result('failure', 3)] },
    statuses: [{ context: 'Deploy (production)', state: 'failure' }],
    pulls: [
      from(21, REPOSITORY, 'Before: it failed.\r\n\r\nRepair item: workflow:a.yml\r\nRepair item: check:Deploy (production)\r\n'),
      from(22, 'someone/GLORIFIER', 'Repair item: workflow:b.yml'),
      from(23, null, 'Repair item: workflow:b.yml'),
      from(24, REPOSITORY, null),
      from(26, REPOSITORY, 'Repair item: workflow:a.yml\nRepair item: workflow:a.yml'),
      from(25, REPOSITORY, 'It has the same cause as Repair item: workflow:c.yml'),
    ],
  });
  const { queue } = await check();
  assert.deepEqual(queue.open.map(item => [item.name, item.repairs]), [['a', [21, 26]], ['b', []], ['c', []], ['Deploy (production)', [21]]]);
  const lines = issues[0].body.split('\n').filter(text => /^\d+\. /.test(text));
  assert.match(lines[0], /Fix proposed in #21, #26\..*Item: `workflow:a\.yml`\./);
  assert.doesNotMatch(lines[1], /Fix proposed/);
  assert.match(lines[3], /Item: `check:Deploy \(production\)`\./);
});

test('lists the workflow that asks an AI model when the model does not answer', async () => {
  const { check } = github({ workflows: { 'summary.yml': [result('success', 1, 'issues'), result('failure', 2, 'issues')] } });
  assert.deepEqual(names((await check()).queue.open), ['summary']);
});

test('never adopts an issue that someone else opened to look like the list', async () => {
  const copy = { number: 3, body: `${MARKER}\n<!-- open:{} -->`, user: { login: 'someone' }, state: 'open' };
  const { check, writes } = github({ workflows: { 'ci.yml': [result('failure', 1)] }, issues: [copy] });
  assert.equal((await check()).outcome, 'opened #7');
  assert.equal(writes.some(item => item.path.startsWith('/issues/3')), false);
});

test('says how far the public API is behind, and says so when it cannot tell', async () => {
  const { check, issues } = github({ workflows: { 'ci.yml': [result('failure', 1)] } });
  await check();
  assert.match(issues[0].body, /133 commits behind main/);
  await check({ fetchLive: async () => { throw new Error('offline'); } });
  assert.match(issues[0].body, /could not be read/);
});

test('only an exact live SHA is current, and only an ancestor can be reported as behind main', async () => {
  const { api, check, issues } = github({ workflows: { 'ci.yml': [result('failure', 1)] } });
  await check({ fetchLive: async () => ({ git: { commit: MAIN } }) });
  assert.match(issues[0].body, /the newest commit of main/);
  for (const comparison of [
    { status: 'behind', ahead_by: 0, behind_by: 2 },
    { status: 'diverged', ahead_by: 5, behind_by: 2 },
    { status: 'ahead', ahead_by: -2, behind_by: 0 },
    { status: 'ahead', ahead_by: 0, behind_by: 0 },
    { ahead_by: 4 },
  ]) {
    await check({ api: (path, options) => path.startsWith('/compare/') ? comparison : api(path, options) });
    assert.doesNotMatch(issues[0].body, /the newest commit of main|commits behind main/);
    assert.match(issues[0].body, /could not be (?:read|confirmed)/);
  }
});

test('names cannot carry links, mentions or markup into the issue', () => {
  assert.equal(plainText('CI <img src=x> @owner [a](http://b) `x` | *y*\n## z'), 'CI img src x owner a (http://b) x y z');
  assert.deepEqual(readOpen('<!-- open:{"workflow:ci.yml":"2026-12-25T05:00:00Z","<b>":"2026-12-25T05:00:00Z","check:x":"soon"} -->'), { 'workflow:ci.yml': '2026-12-25T05:00:00Z' });
  assert.deepEqual(readOpen('<!-- open:{broken} -->'), {});
});

test('a gateway error is read again once, and a write is never sent twice', async () => {
  const answers = [];
  const calls = [];
  const request = async (url, { method }) => { calls.push(method); return new Response('{}', { status: answers.shift() }); };
  const api = githubClient({ token: 'test', request, pause: 0 });
  const outcome = async (statuses, ...call) => {
    answers.splice(0, answers.length, ...statuses);
    calls.length = 0;
    const settled = await api(...call).then(() => 'ok', error => error.message);
    return [settled, calls.length];
  };
  assert.deepEqual(await outcome([502, 200], '/x?y=1'), ['ok', 2]);
  assert.deepEqual(await outcome([502, 503], '/x?y=1'), ['GitHub answered 503 to GET /x', 2]);
  assert.deepEqual(await outcome([500], '/x'), ['GitHub answered 500 to GET /x', 1]);
  assert.deepEqual(await outcome([502, 200], '/issues', { method: 'POST', body: {} }), ['GitHub answered 502 to POST /issues', 1]);
  assert.deepEqual(await outcome([422], '/labels', { method: 'POST', body: {}, allow: [422] }), ['ok', 1]);
});
