import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {jobFromCommand} from '../src/coding-agent/command.mjs';
import {issueGrant} from '../src/coding-agent/grant.mjs';
import {env, event, now} from './fixtures/coding-agent-command.mjs';

const SHA = env.GITHUB_SHA, API = 'https://api.github.com/repos/GLORIFIER7/GLORIFIER';
/** GitHub as it answers now, which can differ from the event that started the run. */
function github(changes = {}) {
  const issue = {number: 1700, state: 'open', url: `${API}/issues/1700`, ...changes.issue};
  const answers = {
    '/commits/main': {sha: SHA, commit: {verification: {verified: true, reason: 'valid'}}, ...changes.main}, '/issues/1700': issue,
    '/issues/comments/77': {...event().comment, issue_url: issue.url, created_at: '2027-01-02T05:59:00Z', updated_at: '2027-01-02T05:59:00Z', ...changes.comment},
  };
  return (url, {method}) => Promise.resolve(method === 'GET' && !changes.gone ? Response.json(answers[url.slice(API.length)]) : new Response('', {status: 404}));
}
const mission = jobFromCommand({env, event: event()}).id;
const issue = (changes = {}) => issueGrant({env, event: event(), mission, token: 'read-only', now, fetcher: github(), ...changes});

test('gives a permission for one admitted command that still stands', async () => {
  assert.deepEqual(await issue(), {
    grantId: 'github-comment-77', principal: 'agent:glorifier-coder', missionId: mission, base: SHA, expiresAt: '2027-01-02T18:00:00Z', revoked: false, evidence: 'VERIFIED', zeroCost: true,
  });
});

test('gives none without the ledger, or when the command was taken back', async () => {
  for (const other of [undefined, '', 'mission-coding-other']) await assert.rejects(issue({mission: other}), /mission ledger/);
  const changed = {
    'the comment was deleted': {gone: true}, 'the comment was edited': {comment: {updated_at: '2027-01-02T06:00:00Z'}}, 'the comment is of another person': {comment: {user: {id: 5, type: 'User'}}},
    'the issue was closed': {issue: {state: 'closed'}}, 'main has moved on': {main: {sha: 'b'.repeat(40)}}, 'main is not signed': {main: {commit: {verification: {verified: false}}}},
  };
  for (const [name, change] of Object.entries(changed)) await assert.rejects(issue({fetcher: github(change)}), Error, name);
  await assert.rejects(issue({token: ''}), /token/);
  await assert.rejects(issue({event: event({user: {id: 5, type: 'User'}})}), /your own issue/);
});

test('the step hands the permission to the next job, and nothing when there is none', t => {
  const folder = mkdtempSync(join(tmpdir(), 'coding-agent-grant-')), output = join(folder, 'output');
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  writeFileSync(join(folder, 'event.json'), JSON.stringify(event()));
  const url = `${API}/issues/1700`, sent = {created_at: '2027-01-02T05:59:00Z', updated_at: '2027-01-02T05:59:00Z', issue_url: url, ...event().comment};
  const answers = {'/commits/main': {sha: SHA, commit: {verification: {verified: true, reason: 'valid'}}}, '/issues/1700': {number: 1700, state: 'open', url}, '/issues/comments/77': sent};
  const stub = `data:text/javascript,${encodeURIComponent(`const answers = ${JSON.stringify(answers)}; globalThis.fetch = async url => Response.json(answers[url.slice(${API.length})]);`)}`;
  const step = admitted => {
    writeFileSync(output, '');
    const run = spawnSync(process.execPath, ['--import', stub, fileURLToPath(new URL('../src/coding-agent/grant.mjs', import.meta.url))],
      {encoding: 'utf8', env: {PATH: process.env.PATH, ...env, GITHUB_EVENT_PATH: join(folder, 'event.json'), GITHUB_OUTPUT: output, GITHUB_TOKEN: 'read-only', ADMITTED_MISSION: admitted}});
    return {...run, output: readFileSync(output, 'utf8')};
  };
  const given = step(mission);
  assert.equal(given.status, 0, given.stderr);
  assert.match(given.output, /^grant=\{.*\}\n$/);
  assert.equal(JSON.parse(given.output.slice(6)).missionId, mission);
  const refused = step('');
  assert.deepEqual([refused.status, refused.output], [1, '']);
  assert.match(refused.stderr, /No permission to run: The mission ledger/);
});
