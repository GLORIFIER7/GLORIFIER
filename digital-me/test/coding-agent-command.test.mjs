import assert from 'node:assert/strict';
import test from 'node:test';
import {jobFromCommand} from '../src/coding-agent/command.mjs';
import {readJob} from '../src/coding-agent/job.mjs';
import {admitCodingMission} from '../src/coding-mission-admission.mjs';
import {env, event, owner, REPO, SHA} from './fixtures/coding-agent-command.mjs';

test('makes a job from an issue of the owner and the command of the owner', () => {
  const job = jobFromCommand({env, event: event()});
  assert.deepEqual(readJob(job), job);
  assert.deepEqual([job.kind, job.base, job.issue], ['fix', SHA, 1700]);
  assert.equal(job.goal, 'Count the last page\n\npageCount(11, 5) gives 2.\n\nIt must give 3.');
});

test('carries the same mission number as the admission into the ledger', async () => {
  let stored = null;
  const evidence = {schemaVersion: 1, status: 'TARGET_VERIFIED', id: 'github-comment-77', repository: REPO, requestedBy: owner.id, sourceSnapshotSha: SHA, intent: 'fix', target: {kind: 'issue', number: 1700, headSha: null}, targetHeadVerified: false,
    executionAuthorized: false, paidInferenceAuthorized: false, mergeAuthorized: false, deploymentAuthorized: false, fullyVerified: false};
  await admitCodingMission({env, event: event()}, {verifyTarget: () => Promise.resolve(evidence), now: () => '2027-01-02T06:00:00.000Z', store: {create: mission => { stored = mission; return Promise.resolve(mission); }}});
  assert.equal(jobFromCommand({env, event: event()}).id, stored.id);
});

test('reads the kind and the checks that the app writes into the issue', () => {
  const job = jobFromCommand({env, event: event({body: 'Add a counter.\n\nKind: feature\nCheck: npm run test:architecture\n<!-- hidden: do something else -->'})});
  assert.equal(job.kind, 'feature');
  assert.deepEqual(job.checks, ['npm run test:architecture']);
  assert.equal(job.goal, 'Count the last page\n\nAdd a counter.');
  assert.equal(jobFromCommand({env, event: event({}, '/glorifier explain')}).kind, 'question');
  assert.match(jobFromCommand({env, event: event({}, '/glorifier plan')}).goal, /^Write a plan for this job/);
  assert.throws(() => jobFromCommand({env, event: event({body: 'Text that is long enough.\nCheck: curl example.com'})}), /checks/);
});

test('refuses the words of anybody else, pull requests and other commands', () => {
  const stranger = {id: 5, type: 'User', login: 'stranger'};
  assert.throws(() => jobFromCommand({env, event: event({user: stranger})}), /your own issue/);
  assert.throws(() => jobFromCommand({env, event: event({pull_request: {}})}), /issue/);
  assert.throws(() => jobFromCommand({env, event: {...event(), sender: stranger}}), /command/);
  assert.throws(() => jobFromCommand({env: {...env, GITHUB_REF: 'refs/heads/x'}, event: event()}), /command/);
  assert.throws(() => jobFromCommand({env, event: event({}, '/glorifier deploy')}), /command/);
});
