import test from 'node:test';
import assert from 'node:assert/strict';
import { pickReviewRemediation } from '../src/dispatcher-review-remediation.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const publishedBase = 'c'.repeat(40);
const origin = 'mission-coding-' + '4'.repeat(64);
const candidate = 'mission-coding-' + '5'.repeat(64);
const repo = 'GLORIFIER7/GLORIFIER';
const root = '/repos/' + repo;
const recipe = 'dispatcher-receipt-limit';
const publishedRecipe = 'admission-sqlstate-classification';
const bot = { id: 359913464, login: 'glorifier-digital-me[bot]' };
const time = Date.parse('2026-12-03T00:10:00Z');
const published = '2026-12-03T00:00:00Z';
const fresh = '2026-12-03T00:05:00Z';
const allow = { repository: repo, missionId: candidate, base, recipeId: recipe,
  revoked: false, executionAuthorized: true, publicationAuthorized: true,
  maximumCostMicrousd: 0, expiresAt: '2026-12-03T00:15:00Z' };

function fixture(overrides = {}) {
  const opted = { id: 55, user: { id: 32674233 }, state: 'CHANGES_REQUESTED',
    submitted_at: fresh, commit_id: head, body: '/glorifier remediate ' + recipe };
  const pr = { number: 1234, state: 'open', user: bot,
    head: { sha: head, repo: { full_name: repo } },
    base: { ref: 'main', sha: base, repo: { full_name: repo } } };
  const receipt = { schemaVersion: 1, phase: 'awaiting-review', outcome: 'SIGNED_DRAFT_VERIFIED',
    missionId: origin, repository: repo, head, pr: pr.number, base: publishedBase,
    recipeId: publishedRecipe, signatureVerified: true, ciJobsCreated: true, at: published };
  const row = { id: origin, requester: 'github:32674233', title: 'GitHub fix #471',
    status: 'blocked', dispatcher: { phase: 'awaiting-review', recipeId: publishedRecipe,
      base: publishedBase, pr: pr.number, head, provenance: [{ ...receipt, ...overrides.receipt }] } };
  const calls = [];
  return {
    options: {
      awaiting: [row], eligible: [{ id: candidate }], base, now: () => time,
      readMain: async () => ({ sha: base, verified: true, reason: 'valid', ...overrides.main }),
      api: async (path, method = 'GET') => {
        assert.equal(method, 'GET');
        calls.push(path);
        if (path === root + '/pulls/' + pr.number) {
          const seen = calls.filter(call => call === path).length;
          return seen === 2 && overrides.changed ? { ...pr, head: { ...pr.head, sha: publishedBase } } : pr;
        }
        if (path === root + '/commits/' + head) return { sha: head, author: bot, parents: [{ sha: publishedBase }],
          commit: { verification: { verified: true, reason: 'valid' } }, ...overrides.commit };
        if (path === root + '/pulls/' + pr.number + '/reviews?per_page=100') {
          if (overrides.readFailed) throw Error('read failed');
          return [{ ...opted, ...overrides.review }, ...(overrides.later ?? [])];
        }
        throw Error('unexpected API path');
      },
      getAuthorization: async request => {
        calls.push(request);
        assert.deepEqual(request, { repository: repo, missionId: candidate, base });
        return { ...allow, ...overrides.grant };
      },
    },
    calls,
  };
}

test('prioritizes only a separately granted mission for an authenticated exact-head finding', async () => {
  const { options, calls } = fixture();
  assert.deepEqual(await pickReviewRemediation(options), {
    recipeId: recipe, reviewId: 55, sourcePR: 1234, sourceHead: head, missionId: candidate,
  });
  assert.equal(calls.filter(call => typeof call === 'object').length, 1);
});

test('unverified, superseded, altered, or unauthorized findings do not nominate a mission', async () => {
  for (const overrides of [
    { main: { verified: false } },
    { receipt: { signatureVerified: false } },
    { commit: { author: { ...bot, id: 1 } } },
    { review: { user: { id: 5, login: 'GLORIFIER7' } } },
    { review: { commit_id: base } },
    { review: { submitted_at: '2026-12-02T23:59:59Z' } },
    { review: { body: '/glorifier remediate arbitrary\nexample' } },
    { review: { body: '/glorifier remediate ' + publishedRecipe } },
    { later: [{ id: 56, user: { id: 32674233 }, state: 'APPROVED', submitted_at: '2026-12-03T00:06:00Z' }] },
    { changed: true },
    { grant: { revoked: true } },
    { grant: { publicationAuthorized: false } },
    { grant: { maximumCostMicrousd: 1 } },
    { grant: { expiresAt: fresh } },
    { readFailed: true },
  ]) {
    const { options } = fixture(overrides);
    assert.equal(await pickReviewRemediation(options), null);
  }
});

test('declines a grant that expires during lookup or when the clock moves backward', async () => {
  for (const afterLookup of [Date.parse(allow.expiresAt), time - 1]) {
    const { options } = fixture();
    let samples = 0;
    options.now = () => samples++ === 0 ? time : afterLookup;
    assert.equal(await pickReviewRemediation(options), null);
  }
});
