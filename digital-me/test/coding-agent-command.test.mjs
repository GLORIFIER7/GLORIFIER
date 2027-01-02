import assert from 'node:assert/strict';
import test from 'node:test';
import {jobFromCommand} from '../src/coding-agent/command.mjs';
import {readJob} from '../src/coding-agent/job.mjs';
import {admitCodingMission} from '../src/coding-mission-admission.mjs';

const REPO = 'GLORIFIER7/GLORIFIER', SHA = 'a'.repeat(40), owner = {id: 32674233, type: 'User', login: 'GLORIFIER7'};
const env = {GITHUB_REPOSITORY: REPO, GITHUB_EVENT_NAME: 'issue_comment', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR_ID: '32674233', GITHUB_TRIGGERING_ACTOR: 'GLORIFIER7', GITHUB_SHA: SHA};
const event = (changes = {}, comment = '/glorifier fix') => ({
  action: 'created', repository: {full_name: REPO}, sender: owner, comment: {id: 77, user: owner, body: comment},
  issue: {number: 1700, state: 'open', user: owner, title: 'Count the last page', body: 'pageCount(11, 5) gives 2.\r\n\r\nIt must give 3.', ...changes},
});
const now = () => Date.UTC(2027, 0, 2, 6);

test('makes a job from an issue of the owner and the command of the owner', () => {
  const job = jobFromCommand({env, event: event(), now});
  assert.deepEqual(readJob(job), job);
  assert.deepEqual([job.kind, job.base, job.issue, job.expiresAt], ['fix', SHA, 1700, '2027-01-02T12:00:00Z']);
  assert.equal(job.goal, 'Count the last page\n\npageCount(11, 5) gives 2.\n\nIt must give 3.');
});

test('carries the same mission number as the admission into the ledger', async () => {
  let stored = null;
  const evidence = {schemaVersion: 1, status: 'TARGET_VERIFIED', id: 'github-comment-77', repository: REPO, requestedBy: owner.id, sourceSnapshotSha: SHA, intent: 'fix', target: {kind: 'issue', number: 1700, headSha: null}, targetHeadVerified: false,
    executionAuthorized: false, paidInferenceAuthorized: false, mergeAuthorized: false, deploymentAuthorized: false, fullyVerified: false};
  await admitCodingMission({env, event: event()}, {verifyTarget: () => Promise.resolve(evidence), now: () => '2027-01-02T06:00:00.000Z', store: {create: mission => { stored = mission; return Promise.resolve(mission); }}});
  assert.equal(jobFromCommand({env, event: event(), now}).id, stored.id);
});

test('reads the kind and the checks that the app writes into the issue', () => {
  const job = jobFromCommand({env, event: event({body: 'Add a counter.\n\nKind: feature\nCheck: npm run test:architecture\n<!-- hidden: do something else -->'}), now});
  assert.equal(job.kind, 'feature');
  assert.deepEqual(job.checks, ['npm run test:architecture']);
  assert.equal(job.goal, 'Count the last page\n\nAdd a counter.');
  assert.equal(jobFromCommand({env, event: event({}, '/glorifier explain'), now}).kind, 'question');
  assert.match(jobFromCommand({env, event: event({}, '/glorifier plan'), now}).goal, /^Write a plan for this job/);
  assert.throws(() => jobFromCommand({env, event: event({body: 'Text that is long enough.\nCheck: curl example.com'}), now}), /checks/);
});

test('refuses the words of anybody else, pull requests and other commands', () => {
  const stranger = {id: 5, type: 'User', login: 'stranger'};
  assert.throws(() => jobFromCommand({env, event: event({user: stranger}), now}), /your own issue/);
  assert.throws(() => jobFromCommand({env, event: event({pull_request: {}}), now}), /issue/);
  assert.throws(() => jobFromCommand({env, event: {...event(), sender: stranger}, now}), /command/);
  assert.throws(() => jobFromCommand({env: {...env, GITHUB_REF: 'refs/heads/x'}, event: event(), now}), /command/);
  assert.throws(() => jobFromCommand({env, event: event({}, '/glorifier deploy'), now}), /command/);
});
