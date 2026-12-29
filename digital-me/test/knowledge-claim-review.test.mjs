import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareKnowledgeClaimReview } from '../src/knowledge-claim-review.mjs';
import { prepareRegisteredKnowledgeCandidate } from '../src/world-knowledge.mjs';

const NOW = '2026-12-29T00:00:00.000Z';
const DAY = 86_400_000;
const obs = (overrides = {}) => ({
  sourceId: 'microsoft-learn',
  sourceUrl: 'https://learn.microsoft.com/en-us/azure/architecture/',
  observedAt: '2026-12-28T00:00:00.000Z',
  sourceBytes: Buffer.from('synthetic revision A'),
  note: 'Untrusted synthetic note',
  ...overrides,
});
const alternate = overrides => obs({sourceId: 'google-research', sourceUrl: 'https://research.google/',
  sourceBytes: Buffer.from('synthetic revision B'), ...overrides});
const label = (observation, position = 'SUPPORTS', claimId = 'synthetic-claim') => ({claimId, position, observation});
const review = labels => prepareKnowledgeClaimReview(labels, NOW, DAY);

test('source diversity is an unverified review signal and memory candidates retain canonical identity', () => {
  const first = obs(), second = alternate();
  const result = review([label(first), label(second)]);
  const claim = result.claimReviews[0];
  assert.equal(claim.reviewDisposition, 'DIVERSE_SUPPORT_LABELS_REVIEW_REQUIRED');
  assert.equal(claim.diverseRecentSupportLabels, true);
  assert.equal(claim.supports, 2);
  assert.deepEqual(claim.entries.map(entry => entry.memoryKey).sort(),
    [first, second].map(o => prepareRegisteredKnowledgeCandidate(o).memoryCandidate.memoryKey).sort());
  for (const field of ['semanticEntailmentVerified', 'sourceIndependenceVerified', 'sourceAuthenticityVerified',
    'acquisitionAuthorized', 'persistenceAuthorized', 'publicationAuthorized', 'executionAuthorized']) {
    assert.equal(result[field], false);
  }
  assert.equal(result.evidence, 'NOT VERIFIED');
  assert.doesNotMatch(JSON.stringify(result), /Untrusted synthetic note|synthetic revision/);
});

test('duplicate bytes across distinct organizations cannot establish diversity', () => {
  const first = obs();
  const result = review([label(first), label(alternate({sourceBytes: first.sourceBytes}))]);
  assert.equal(result.claimReviews[0].diverseRecentSupportLabels, false);
  assert.equal(result.claimReviews[0].reviewDisposition, 'INSUFFICIENT_LABEL_DIVERSITY');
  assert.equal(result.distinctMemoryCandidateCount, 2);
});

test('different source revisions within one organization cannot establish diversity', () => {
  const result = review([label(obs()), label(obs({sourceId:'microsoft-research',
    sourceUrl:'https://www.microsoft.com/en-us/research/', sourceBytes:Buffer.from('different')}))]);
  assert.equal(result.claimReviews[0].diverseRecentSupportLabels, false);
});

test('preserves contradictory labels and inconclusive observations without promoting evidence', () => {
  const first = obs(), second = alternate();
  const result = review([label(first), label(second), label(first, 'CONTRADICTS'), label(second, 'INCONCLUSIVE')]);
  const claim = result.claimReviews[0];
  assert.equal(result.distinctMemoryCandidateCount, 2);
  assert.equal(result.distinctClaimCandidatePositionCount, 4);
  assert.equal(claim.reviewDisposition, 'CONFLICTING_LABELS_REVIEW_REQUIRED');
  assert.deepEqual([claim.supports, claim.contradicts, claim.inconclusive], [2,1,1]);
  assert.equal(review([label(first, 'CONTRADICTS')]).claimReviews[0].reviewDisposition, 'CONTRADICTORY_LABELS_ONLY');
});

test('timestamps update the same claim label only; stale contradictory evidence persists', () => {
  const stale = obs({observedAt:'2026-12-20T00:00:00.000Z'});
  const recent = obs();
  const items = [label(stale, 'SUPPORTS', 'claim-a'), label(recent, 'SUPPORTS', 'claim-b'),
    label(stale, 'CONTRADICTS', 'claim-a'), label(alternate(), 'SUPPORTS', 'claim-a')];
  const result = review(items);
  const a = result.claimReviews[0];
  assert.equal(a.reviewDisposition, 'CONFLICTING_LABELS_REVIEW_REQUIRED');
  assert.equal(a.diverseRecentSupportLabels, false);
  assert.equal(a.entries.filter(entry => entry.freshness === 'STALE_METADATA').length, 2);
  assert.equal(result.claimReviews[1].entries[0].freshness, 'RECENT_METADATA');
  assert.deepEqual(result, review([...items].reverse()));
  const refreshed = review([label(stale), label(recent), label(alternate())]);
  assert.equal(refreshed.distinctClaimCandidatePositionCount, 2);
  assert.equal(refreshed.claimReviews[0].diverseRecentSupportLabels, true);
});

test('shared intake limits, scope and date validation reject unsupported inputs', () => {
  assert.throws(() => review([]), /invalid claim evidence batch/);
  assert.throws(() => review(Array(33).fill(label(obs()))), /invalid claim evidence batch/);
  assert.throws(() => review(Array(9).fill(label(obs({sourceBytes: Buffer.alloc(256 * 1024)})))), /aggregate source byte limit/);
  assert.throws(() => review([label(obs({sourceUrl:'https://example.com/'}))]), /outside registered scope/);
  assert.throws(() => review([label(obs({observedAt:'2026-12-30T00:00:00.000Z'}))]), /future observation/);
  assert.throws(() => prepareKnowledgeClaimReview([label(obs())], NOW, 0), /age limit/);
});

test('rejects array holes, accessors, proxy wrappers, injected positions and additional authority fields', () => {
  let getterInvoked = false;
  const trapped = {claimId:'claim-1', position:'SUPPORTS', get observation() {getterInvoked = true; return obs();}};
  for (const invalid of [
    [trapped], [new Proxy(label(obs()), {})], Array(1),
    [label(obs(), 'VERIFIED')], [label(obs(), 'SUPPORTS', 'claim\nunsafe')],
    [{...label(obs()), executionAuthorized:true}],
  ]) assert.throws(() => review(invalid), /invalid claim/);
  assert.equal(getterInvoked, false);
});
