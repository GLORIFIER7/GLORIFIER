import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { evaluateKnowledgeFreshness } from '../src/knowledge-evaluation.mjs';

const DAY = 86_400_000;
const NOW = '2026-12-29T00:00:00.000Z';
const observation = (overrides = {}) => ({
  sourceId: 'microsoft-learn',
  sourceUrl: 'https://learn.microsoft.com/en-us/azure/architecture/',
  observedAt: '2026-12-21T00:00:00.000Z',
  sourceBytes: Buffer.from('synthetic source revision 1'),
  note: 'Synthetic note, not a verified fact.',
  ...overrides,
});

test('freshness evaluation gives deterministic before-and-after candidate maintenance metrics', () => {
  const old = observation();
  const second = observation({ sourceId: 'google-research', sourceUrl: 'https://research.google/' });
  const refreshed = observation({ observedAt: '2026-12-28T00:00:00.000Z' });
  const changed = observation({ sourceBytes: Buffer.from('synthetic source revision 2'),
    observedAt: '2026-12-29T00:00:00.000Z' });
  const before = evaluateKnowledgeFreshness([old, second], NOW, DAY);
  const after = evaluateKnowledgeFreshness([old, second, refreshed, changed], NOW, DAY);
  assert.equal(before.recentCount, 0);
  assert.equal(before.staleCount, 2);
  assert.equal(after.observedSourceCount, 2);
  assert.equal(after.observationCount, 4);
  assert.equal(after.candidateCount, 3);
  assert.equal(after.duplicateCount, 1);
  assert.equal(after.duplicateSuppressionRatio, 0.25);
  assert.equal(after.recentCount, 2);
  assert.equal(after.staleCount, 1);
  assert.equal(after.candidates[0].memoryKey, before.candidates[0].memoryKey);
  assert.equal(after.candidates[0].latestObservedAt, refreshed.observedAt);
  assert.notEqual(after.candidates[0].memoryKey, after.candidates[2].memoryKey);
  assert.deepEqual(evaluateKnowledgeFreshness([old, second, refreshed, changed], NOW, DAY), after);
  assert.equal(after.evidence, 'NOT VERIFIED');
  for (const field of ['sourceAuthenticityVerified','acquisitionAuthorized','persistenceAuthorized','executionAuthorized']) {
    assert.equal(after[field], false);
  }
});

test('future metadata, invalid thresholds, invalid timestamps and unauthorized catalog scope fail closed', () => {
  assert.throws(() => evaluateKnowledgeFreshness([observation({observedAt:'2026-12-30T00:00:00.000Z'})], NOW, DAY), /future observation/);
  for (const age of [0, -1, NaN, Infinity, 0.5, 366*DAY]) {
    assert.throws(() => evaluateKnowledgeFreshness([observation()], NOW, age), /age limit/);
  }
  assert.throws(() => evaluateKnowledgeFreshness([observation()], '2026-02-30T00:00:00.000Z', DAY), /evaluation time/);
  assert.throws(() => evaluateKnowledgeFreshness([observation({sourceUrl:'https://example.com/'})], NOW, DAY), /outside registered scope/);
});

test('out-of-order duplicate observations choose latest metadata and preserve candidate identity', () => {
  const early = observation();
  const late = observation({observedAt:'2026-12-28T00:00:00.000Z'});
  const a = evaluateKnowledgeFreshness([early, late], NOW, DAY);
  const b = evaluateKnowledgeFreshness([late, early], NOW, DAY);
  assert.deepEqual(a,b);
  assert.equal(a.candidates[0].ageMs, DAY);
});

test('public evaluator retains existing nonempty and 32-observation limits', () => {
  assert.throws(() => evaluateKnowledgeFreshness([], NOW, DAY), /invalid observation batch/);
  assert.throws(() => evaluateKnowledgeFreshness(Array(33).fill(observation()), NOW, DAY), /invalid observation batch/);
  const results = evaluateKnowledgeFreshness(Array(32).fill(observation()), NOW, DAY);
  assert.equal(results.observationCount, 32);
  assert.equal(results.candidateCount, 1);
  assert.equal(results.duplicateSuppressionRatio, 31 / 32);
});

// Inject an already-prepared batch only into an isolated test import. This
// exercises defense in depth if upstream ever admits malformed or very large
// batches, without changing the real preparation path or exposing new APIs.
const fixtureUrl = new URL('../src/knowledge-evaluation.mjs?prepared-batch-fixture', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './world-knowledge.mjs' && context.parentURL === fixtureUrl.href) {
      return { url: 'data:text/javascript,export%20function%20prepareRegisteredKnowledgeBatch(batch)%7Breturn%20batch%3B%7D', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
let evaluatePreparedBatch;
try {
  ({ evaluateKnowledgeFreshness: evaluatePreparedBatch } = await import(fixtureUrl.href));
} finally {
  hooks.deregister();
}
const preparedBatch = observationTimes => ({
  inputCount: observationTimes.length,
  distinctCount: 1,
  duplicateCount: observationTimes.length - 1,
  candidates: [{
    candidate: {
      catalogReference: {sourceId: 'microsoft-learn'},
      memoryCandidate: {memoryKey: 'synthetic-fixture'},
    },
    observationTimes,
  }],
});

test('defense-in-depth rejects empty prepared batches before calculating any ratio', () => {
  assert.throws(() => evaluatePreparedBatch({inputCount: 0, distinctCount: 0,
    duplicateCount: 0, candidates: []}, NOW, DAY), /invalid observation batch: empty/);
});

test('defense-in-depth rejects an empty candidate timestamp list with a controlled error', () => {
  const batch = {...preparedBatch([]), inputCount: 1, duplicateCount: 0};
  assert.throws(() => evaluatePreparedBatch(batch, NOW, DAY), /candidate has no observation times/);
});

test('defense-in-depth scans a large timestamp list without spreading arguments', () => {
  const observed = Array(200_000).fill('2026-12-21T00:00:00.000Z');
  observed[150_000] = '2026-12-28T00:00:00.000Z';
  const result = evaluatePreparedBatch(preparedBatch(observed), NOW, DAY);
  assert.equal(result.candidates[0].latestObservedAt, observed[150_000]);
  assert.equal(result.candidates[0].ageMs, DAY);
  assert.equal(result.duplicateSuppressionRatio, 199_999 / 200_000);
  assert.equal(result.evidence, 'NOT VERIFIED');
});
