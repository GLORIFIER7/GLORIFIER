import { get24x7OpportunityDiscoveryPolicy, isPotentialPaidWork, isPublicInterestCandidate } from './24x7-opportunity-discovery';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test("Paid-work opportunity qualification regression cases", () => {
  const finding = (overrides: Partial<{
    sourceId: string; title: string; url: string; description: string; category: string; observedAt: string;
  }> = {}) => ({
    sourceId: 'github-bounties',
    title: 'Fix OAuth callback bug',
    url: 'https://github.com/example/project/issues/123',
    description: 'Paid bounty: $250 for implementing the fix.',
    category: 'bounties',
    observedAt: new Date(0).toISOString(),
    ...overrides,
  });
  
  assert.strictEqual(isPotentialPaidWork(finding()), true, 'Explicit paid developer task should be a review candidate');
  assert.strictEqual(isPotentialPaidWork(finding({ description: 'Reward $250 to implement the OAuth fix.' })), true, 'Standalone dollar amount should be recognized');
  assert.strictEqual(isPotentialPaidWork(finding({ description: 'Please fix this issue; no reward mentioned.' })), false, 'Unpriced work must not qualify');
  assert.strictEqual(isPotentialPaidWork(finding({ title: 'In-game silver reward', description: 'Bounty reward: $250 for a game task.' })), false, 'Game reward findings must be excluded');
  assert.strictEqual(isPotentialPaidWork(finding({ title: 'Build bounty platform', description: 'Funded bounty program: $500 to build reward distribution.' })), false, 'Bounty-infrastructure meta-work must be excluded');
  assert.strictEqual(isPotentialPaidWork(finding({ url: 'https://huggingface.co/models/example' })), false, 'Non-GitHub source must not qualify under this first-pass policy');
  assert.strictEqual(isPotentialPaidWork(finding({ category: 'ai' })), false, 'Noncommercial category must not qualify');
  assert.strictEqual(isPotentialPaidWork(finding({ description: 'Task pays 100 USD to implement the fix.' })), true, 'Explicit USD work reward should qualify for review');
  assert.strictEqual(isPotentialPaidWork(finding({ description: 'Reward of stickers for implementing the fix.' })), false, 'Non-monetary rewards must not qualify');
  console.log('Opportunity discovery qualification tests passed.');
});


test('public-interest intake accepts only bounded AI safety and accessibility issue candidates', () => {
  const finding = { sourceId: 'github-ai-safety', category: 'public-interest-ai-safety', title: 'Improve AI safety evaluation', description: 'Help wanted', url: 'https://github.com/example/project/issues/12', observedAt: new Date(0).toISOString() };
  assert.equal(isPublicInterestCandidate(finding), true);
  assert.equal(isPotentialPaidWork(finding), false);
  assert.equal(isPublicInterestCandidate({ ...finding, sourceId: 'github-accessibility', category: 'public-interest-accessibility' }), true);
  for (const change of [
    {sourceId:'github-bounties'}, {category:'bounties'}, {url:'https://github.com/example/project/pull/12'},
    {url:'https://github.com.evil.test/example/project/issues/12'}, {url:'https://github.com@example.test/example/project/issues/12'},
    {url:'http://github.com/example/project/issues/12'}, {url:'https://github.com/example/project/issues/12?token=secret'},
  ]) assert.equal(isPublicInterestCandidate({ ...finding, ...change }), false);
});


test('public-interest intake is classified atomically at insertion, before commercial processing', () => {
  const source = readFileSync(new URL('./24x7-opportunity-discovery.ts', import.meta.url), 'utf8');
  assert.match(source, /const initialStatus = publicInterest \? 'public-interest-review' : publicInterestSource \? 'observed-noncommercial' : 'observed'/);
  assert.match(source, /scientist_id,status,evidence\) VALUES\(\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9,\$10::jsonb\)/);
  assert.ok(source.indexOf('if (!insert.rowCount || publicInterestSource) continue') < source.indexOf('if (!isPotentialPaidWork(finding))'));
});


test('passive opportunity discovery defaults to 30 minutes and honors bounded explicit intervals', () => {
  const previous = process.env.GLORIFIER_DISCOVERY_INTERVAL_MS;
  try {
    delete process.env.GLORIFIER_DISCOVERY_INTERVAL_MS;
    assert.equal(get24x7OpportunityDiscoveryPolicy().defaultIntervalMs, 1_800_000);
    for (const [value, expected] of [['600000', 600000], ['1000', 60000], ['Infinity', 1_800_000], ['2147483648', 1_800_000], ['-42', 1_800_000], ['0', 1_800_000]] as const) {
      process.env.GLORIFIER_DISCOVERY_INTERVAL_MS = value;
      assert.equal(get24x7OpportunityDiscoveryPolicy().defaultIntervalMs, expected, value);
    }
  } finally {
    if (previous === undefined) delete process.env.GLORIFIER_DISCOVERY_INTERVAL_MS;
    else process.env.GLORIFIER_DISCOVERY_INTERVAL_MS = previous;
  }
});
