import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeAssuranceWorkflows } from '../src/assurance-workflows.mjs';
import { readAssuranceEvidence } from '../src/assurance-archive.mjs';

const sha = 'a'.repeat(40);
const repo = { id: 1377237797, full_name: 'GLORIFIER7/GLORIFIER' };
const root = '/repos/' + repo.full_name;
const runs = root + '/actions/runs?head_sha=' + sha + '&event=push&per_page=100';
const jobs = n => root + '/actions/runs/' + n + '/attempts/1/jobs?per_page=100';
const head = root + '/commits/main';

function fixture(t) {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'assurance-jobs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const expected = [head, runs, jobs(1), jobs(2), runs, head];
  const data = { head_sha: sha, head_branch: 'main', run_attempt: 1, status: 'completed', conclusion: 'success' };
  const workflow = (id, workflow_id, name) => ({
    ...data, event: 'push', repository: repo, head_repository: repo,
    path: '.github/workflows/' + name + '.yml', id, workflow_id,
  });
  const job = (id, run_id, name) => ({ ...data, id, run_id, name,
    steps: [{ status: 'completed', conclusion: 'success', name: 'sensitive metadata' }] });
  const main = { sha, commit: { verification: { verified: true, reason: 'valid' } } };
  const page = { total_count: 2, workflow_runs: [
    workflow(1, 370614250, 'geas-enterprise-controls'),
    workflow(2, 433709257, 'digital-me-dispatcher-scheduler'),
  ] };
  const replies = [main, page, { total_count: 1, jobs: [job(101, 1, 'controls')] },
    { total_count: 2, jobs: [job(102, 2, 'ruleset-attestation'), job(103, 2, 'dispatcher')] },
    structuredClone(page), structuredClone(main)];
  const api = async path => {
    assert.equal(path, expected.shift());
    return replies.shift();
  };
  return { replies, directory, observe: () => observeAssuranceWorkflows({ api, expectedRevision: sha, directory }) };
}

test('signed workflow readback retains only selected job metadata and grants nothing', async t => {
  const { observe, directory } = fixture(t);
  const result = await observe();
  assert.equal(result.status, 'JOBS_PASSED');
  assert.equal(result.executionAuthorized || result.publicationAuthorized || result.runtimeVerified, false);
  const bytes = readAssuranceEvidence(directory, result.sha256);
  assert.deepEqual(JSON.parse(bytes), result.snapshot);
  assert.equal(bytes.includes('sensitive metadata'), false);
});

test('skipped job steps need attention even when GitHub reports overall success', async t => {
  const f = fixture(t);
  f.replies[3].jobs[1].steps[0].conclusion = 'skipped';
  const result = await f.observe();
  assert.equal(result.status, 'ATTENTION');
  assert.equal(result.snapshot.observations[1].jobs[1].succeeded, false);
});

test('unsigned, incomplete, ambiguous, foreign or changing readbacks never produce a passing snapshot', async t => {
  for (const change of [
    r => { r[0].commit.verification.verified = false; },
    r => { r[1].total_count++; },
    r => { r[1].workflow_runs[0].head_repository = { ...repo, id: 2 }; },
    r => { r[1].workflow_runs[0].head_sha = 'b'.repeat(40); },
    r => { r[2].jobs[0].run_attempt++; },
    r => { r[3].jobs[1].name = 'ruleset-attestation'; },
    r => { r[4].workflow_runs[1].run_attempt++; },
    r => { r[5].sha = 'c'.repeat(40); },
  ]) {
    const f = fixture(t);
    change(f.replies);
    assert.equal((await f.observe()).status, 'UNAVAILABLE');
    assert.deepEqual(readdirSync(f.directory), []);
  }
});
