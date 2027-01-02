import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {publishCandidate} from '../src/coding-agent/publisher.mjs';
import {describeChange, describeRun, plainTitle} from '../src/coding-agent/report.mjs';
import {openWorkspace} from '../src/coding-agent/workspace.mjs';
import {makeRepository} from './fixtures/coding-agent-repository.mjs';

const REPO = 'GLORIFIER7/GLORIFIER', ROOT = `/repos/${REPO}`, BOT = 'glorifier-digital-me[bot]', HEAD = 'c'.repeat(40);
const job = {id: 'mission-coding-1', kind: 'fix', goal: 'pageCount(11, 5) must be 3.', issue: 1700};
const result = {title: 'Count a partly filled page', summary: 'It rounds up now. Thanks @someone, fixes #12.', model: 'gpt-oss-20b', steps: 9, seconds: 1800, tokens: {read: 9000, cached: 8000, written: 700},
  checks: [{name: 'src/pages.test.mjs', outcome: 'passed'}, {name: 'new tests fail without the change', outcome: 'passed'}], journalSha256: 'd'.repeat(64)};

/** A candidate made in one checkout, and a second clean checkout of the same commit to publish from. */
function prepare(t, change = workspace => {
  workspace.edit({path: 'src/pages.mjs', old_text: 'floor', new_text: 'ceil'});
  workspace.write({path: 'src/new.mjs', content: 'export const a = 1;\n'});
  workspace.remove({path: 'src/old.mjs'});
}) {
  const first = makeRepository(t, {'src/pages.mjs': 'export const pages = (a, b) => Math.floor(a / b);\n', 'src/old.mjs': 'old\n', 'CLAUDE.md': 'rules\n'});
  const second = mkdtempSync(join(tmpdir(), 'coding-agent-publish-'));
  t.after(() => rmSync(second, {recursive: true, force: true}));
  cpSync(first, second, {recursive: true});
  const made = openWorkspace(first);
  change(made);
  return {candidate: made.candidate(), workspace: openWorkspace(second)};
}
function github({candidate, base}, changes = {}) {
  const calls = [], branches = new Map(changes.branches ?? []), pulls = [...(changes.pulls ?? [])];
  const commit = () => ({sha: HEAD, author: {login: BOT}, parents: [{sha: base}], commit: {verification: {verified: true, reason: 'valid'}},
    files: candidate.files.map(({path, before, after}) => ({filename: path, status: after === null ? 'removed' : before === null ? 'added' : 'modified'})), ...changes.commit});
  function answer(path, method, body) {
    calls.push({path, method, body});
    if (path.startsWith(`${ROOT}/pulls?`)) return pulls;
    if (path.startsWith(`${ROOT}/git/matching-refs/heads/`)) return [...branches].map(([ref, sha]) => ({ref, object: {sha}}));
    if (path === `${ROOT}/git/refs`) { branches.set(body.ref, body.sha); return {ref: body.ref, object: {sha: body.sha}}; }
    if (path === '/graphql') return {data: {createCommitOnBranch: {commit: {oid: HEAD}}}};
    if (path === `${ROOT}/commits/${HEAD}`) return commit();
    if (path.startsWith(`${ROOT}/contents/`) && path.endsWith(`?ref=${HEAD}`)) {
      const name = path.slice(`${ROOT}/contents/`.length).split('?')[0];
      return {type: 'file', path: name, encoding: 'base64', content: changes.readBack ?? candidate.files.find(file => file.path === name).contents};
    }
    if (path === `${ROOT}/pulls` && method === 'POST') {
      const pull = {number: 1701, state: 'open', draft: true, user: {login: BOT}, html_url: 'https://github.com/GLORIFIER7/GLORIFIER/pull/1701', base: {ref: 'main', repo: {full_name: REPO}}, head: {ref: body.head, sha: HEAD, repo: {full_name: REPO}}, ...changes.pull};
      pulls.push(pull);
      return pull;
    }
    throw Error(`unexpected ${method} ${path}`);
  }
  const api = (path, method = 'GET', body = undefined) => Promise.resolve().then(() => answer(path, method, body));
  return {api, calls};
}
const publish = (prepared, api, rest = {}) => publishCandidate({api, job, result, candidate: prepared.candidate, expected: prepared.candidate.sha256, workspace: prepared.workspace, ...rest});

test('opens one signed draft that holds exactly the checked change', async t => {
  const prepared = prepare(t), {api, calls} = github({...prepared, base: prepared.workspace.base});
  const published = await publish(prepared, api);
  assert.deepEqual(published, {number: 1701, head: HEAD, url: 'https://github.com/GLORIFIER7/GLORIFIER/pull/1701', branch: published.branch});
  assert.match(published.branch, /^digital-me\/code-[0-9a-f]{20}$/);
  const {input} = calls.find(call => call.path === '/graphql').body.variables;
  assert.equal(input.expectedHeadOid, prepared.workspace.base);
  assert.deepEqual(input.fileChanges.additions.map(file => file.path), ['src/new.mjs', 'src/pages.mjs']);
  assert.deepEqual(input.fileChanges.deletions, [{path: 'src/old.mjs'}]);
  const pull = calls.find(call => call.path === `${ROOT}/pulls` && call.method === 'POST').body;
  assert.equal(pull.draft, true);
  assert.equal(pull.title, 'Count a partly filled page');
  assert.ok(!calls.some(call => /merge|reviews|ready/.test(call.path)));
});

test('goes on where an earlier try was cut off, and never makes a second pull request', async t => {
  const prepared = prepare(t), first = github({...prepared, base: prepared.workspace.base});
  const published = await publish(prepared, first.api);
  const cut = github({candidate: prepared.candidate, base: prepared.workspace.base}, {branches: [[`refs/heads/${published.branch}`, HEAD]]});
  for (const path of ['src/pages.mjs', 'src/new.mjs', 'src/old.mjs']) prepared.workspace.revert({path});
  assert.equal((await publish(prepared, cut.api)).number, 1701);
  assert.ok(!cut.calls.some(call => call.path === '/graphql' || call.path.endsWith('/git/refs')));
});

test('refuses a candidate that is not the checked one', async t => {
  const cases = [
    [candidate => { candidate.files.find(file => file.path === 'src/new.mjs').contents = Buffer.from('export const a = 2;\n').toString('base64'); }, /not the checked change/],
    [candidate => { candidate.sha256 = 'f'.repeat(64); }, /not the checked change/],
    [candidate => { candidate.files.push({path: 'CLAUDE.md', before: null, after: null, contents: null}); }, /for the owner/],
    [candidate => { candidate.files[0].path = '../outside.mjs'; }, /for the owner/],
    [candidate => { candidate.files.find(file => file.path === 'src/pages.mjs').before = 'a'.repeat(64); }, /not the file that the change was made from/],
    [candidate => { candidate.base = 'a'.repeat(40); }, /for commit/],
    [candidate => { candidate.schema = 'other'; }, /not a candidate/],
  ];
  for (const [alter, message] of cases) {
    const prepared = prepare(t), {api, calls} = github({...prepared, base: prepared.workspace.base});
    const expected = prepared.candidate.sha256, candidate = structuredClone(prepared.candidate);
    alter(candidate);
    await assert.rejects(publish({...prepared, candidate}, api, {expected}), message);
    assert.equal(calls.length, 0, 'nothing was sent');
  }
});

test('opens no pull request when the commit is not what was asked for', async t => {
  for (const commit of [{commit: {verification: {verified: false, reason: 'unsigned'}}}, {author: {login: 'someone'}}, {parents: [{sha: 'b'.repeat(40)}]}, {files: []}]) {
    const prepared = prepare(t), {api, calls} = github({...prepared, base: prepared.workspace.base}, {commit});
    await assert.rejects(publish(prepared, api), /commit/);
    assert.ok(!calls.some(call => call.path === `${ROOT}/pulls` && call.method === 'POST'));
  }
  const other = prepare(t), altered = github({...other, base: other.workspace.base}, {readBack: Buffer.from('other\n').toString('base64')});
  await assert.rejects(publish(other, altered.api), /not the checked file/);
  assert.ok(!altered.calls.some(call => call.path === `${ROOT}/pulls` && call.method === 'POST'));
  const prepared = prepare(t);
  await assert.rejects(publish(prepared, github({...prepared, base: prepared.workspace.base}, {pull: {draft: false}}).api), /draft/);
});

test('words of the model can call nobody and close nothing', () => {
  assert.equal(plainTitle('Fixes #12: ping @owner <b>now</b> `x`\n\nmore'), 'Fixes no. 12: ping owner bnow/b x');
  const text = describeChange({job, result, candidate: {base: 'a'.repeat(40), sha256: 'b'.repeat(64), files: [{path: 'src/pages.mjs', before: 'x', after: 'y'}]}});
  const outside = text.replace(/````text[\s\S]*?````/g, '');
  assert.doesNotMatch(outside, /@someone|fixes #12/);
  assert.match(text, /src\/pages\.test\.mjs: passed/);
  assert.match(text, /gpt-oss-20b/);
  assert.match(text, /## Security and governance/);
  for (const shown of [text, describeRun({job, result: {...result, status: 'ready'}})]) assert.match(shown, /the checks missed some mistakes.*removed lines first/, 'the reviewer knows where to look');
});

test('tells the end of a run without letting quoted text out of its frame', () => {
  const answer = describeRun({job, result: {...result, status: 'answered', reason: null, summary: 'In pages.mjs.\n`````\n@owner'}});
  assert.match(answer, /^## Answer/);
  assert.doesNotMatch(answer.replace(/````text[\s\S]*?\n````\n/g, ''), /@owner/);
  const stopped = describeRun({job, result: {...result, status: 'stopped', reason: 'Too many steps.', title: null, summary: null, checks: []}, change: '+a\n'});
  assert.match(stopped, /Too many steps/);
  assert.match(stopped, /Unfinished work, not checked/);
});
