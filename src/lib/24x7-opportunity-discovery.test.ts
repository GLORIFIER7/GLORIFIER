import { get24x7OpportunityDiscoveryPolicy, isPotentialPaidWork, isPublicInterestCandidate, run24x7OpportunityDiscoveryCycle } from './24x7-opportunity-discovery';
import { initializeAgentRuntimePersistence } from './agent-runtime';
import { aiOrchestrator } from './ai/orchestrator';
import { getBountyRevenueSummary, recordBountyRevenueEvent } from './bounty-revenue';
import { recordBrandObservation } from './brand-monitor';
import { postgresFixture } from './db/postgres.fixture';
import { getPostgresPool } from './db/postgres';
import { advanceGithubBountyStage, discoverGithubBounties, listGithubBountyOpportunities, recordVerifiedBountyPayout } from './github-bounty-pipeline';
import { initializeRevenueLedger, recordRevenueEvent } from './revenue/engine';
import { advanceMonetizationOpportunity, addMonetizationEvidence, createMonetizationOpportunity, getMonetizationSprintSnapshot, listMonetizationSprintOpportunities } from './monetization-sprint';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';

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
  for (const [description, offersPay] of [
    ['Every new shell prints an error, because `append_path "$1"` runs before the function exists. Please fix.', false],
    ['Fix the installer:\n```sh\n# reward the first match\nversion="$1"; paid="$2"\n```\nIt picks 27.3 over 27.3.4.', false],
    ['Implement a run with your own key. One pass costs about $2.', false],
    [`Fix the export. It is $20 a month. ${'More detail. '.repeat(10)}Nobody is paid for this.`, false],
    ['Fix the issue.\n~~~sh\n# bounty $250\n~~~', false],
    ['Fix the export. The API costs $20, and nobody is paid for this.', false],
    ['Implement the export. There is no reward for this: the API costs $20.', false],
    ['Fix the parser. Bounty: $250. There is no payment before the merge.', true],
    ['Implement the parser.\n\n## Reward\n\n`$250` when the pull request is merged', true],
    ['Bounty: 0.05 ETH to fix the parser.', true],
    ['This task pays US$1,500 to implement the export.', true],
    ['Fix the crash. [BOUNTY $5]', true],
  ] as const) {
    for (const category of ['bounties', 'developer-work']) {
      assert.strictEqual(isPotentialPaidWork(finding({ category, description })), offersPay, `${category}: ${description}`);
    }
  }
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
  assert.ok(source.indexOf('if (!insert.rowCount || publicInterestSource) {') >= 0 && source.indexOf('if (!insert.rowCount || publicInterestSource) {') < source.indexOf('if (!isPotentialPaidWork(finding))'));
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

type Issue = { title: string; html_url: string; body: string; number?: number; repository_url?: string };
const paidIssue = (number: number, title = `Fix parser bug ${number}`): Issue => ({
  title, html_url: `https://github.com/example/project/issues/${number}`, body: 'Paid bounty: $250 for implementing the fix.',
});

/** Runs whole discovery cycles offline: GitHub is replaced here, and PostgreSQL by its fixture. */
function discoveryFixture(t: TestContext) {
  const previousSources = process.env.GLORIFIER_DISCOVERY_SOURCES;
  delete process.env.GLORIFIER_DISCOVERY_SOURCES;
  t.after(() => { if (previousSources !== undefined) process.env.GLORIFIER_DISCOVERY_SOURCES = previousSources; });

  const database = postgresFixture(t);
  const fixture = Object.assign(database, {
    developerWork: [] as Issue[],
    bounties: [] as Issue[],
    huggingFaceModels: [] as { id: string | number }[],
    githubQueries: [] as string[],
    letTimePass: () => { database.exec("UPDATE glorifier_discovery_findings SET updated_at=datetime('now', '-1 hour')"); },
    opportunities: () => database.rows('SELECT title, scientist_id, metadata, evidence_refs FROM monetization_opportunities ORDER BY rowid'),
    statuses: () => database.rows('SELECT status FROM glorifier_discovery_findings ORDER BY rowid').map((row) => row.status),
  });
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host !== 'api.github.com') return Response.json(url.pathname === '/api/models' ? fixture.huggingFaceModels : []);
    const query = String(url.searchParams.get('q'));
    fixture.githubQueries.push(query);
    if (query.includes('bounty')) return Response.json({ items: fixture.bounties });
    return Response.json({ items: /ai-safety|accessibility/.test(query) ? [] : fixture.developerWork });
  });
  return fixture;
}

test('the default GitHub searches ask for open issues, a quoted label and grouped bounty terms', async (t) => {
  const fixture = discoveryFixture(t);
  await run24x7OpportunityDiscoveryCycle('fixture');
  assert.deepEqual(fixture.githubQueries.slice(0, 2), [
    'is:issue is:open label:"help wanted"',
    'is:issue is:open (bounty OR reward OR paid)',
  ]);
});

test('a paid bounty becomes one review candidate for the security scientist', async (t) => {
  const fixture = discoveryFixture(t);
  fixture.bounties = [paidIssue(1)];
  const cycle = await run24x7OpportunityDiscoveryCycle('fixture');
  assert.deepEqual([cycle.opportunitiesCreated, cycle.errors], [1, []]);
  assert.deepEqual(fixture.opportunities().map((row) => [row.title, row.scientist_id]), [['Fix parser bug 1', 'security-scientist']]);
  assert.deepEqual(fixture.statuses(), ['qualified-for-review']);

  const repeated = await run24x7OpportunityDiscoveryCycle('fixture');
  assert.deepEqual([repeated.findingsObserved, repeated.opportunitiesCreated], [1, 0]);
  assert.equal(fixture.opportunities().length, 1);
});

for (const [step, statement] of [
  ['before its opportunity is saved', 'INSERT INTO monetization_opportunities'],
  ['after its opportunity is saved', 'UPDATE monetization_opportunities SET metadata'],
]) {
  test(`a paid bounty interrupted ${step} is not automatically reclaimed`, async (t) => {
    const fixture = discoveryFixture(t);
    fixture.bounties = [paidIssue(1), paidIssue(2)];
    let rejected = 0;
    fixture.rejects = (sql) => sql.includes(statement) && rejected++ === 0;
    const interrupted = await run24x7OpportunityDiscoveryCycle('fixture');
    assert.equal(interrupted.errors.length, 1);
    assert.match(interrupted.errors[0], /^github-bounties: .*connection lost/);
    assert.deepEqual(fixture.statuses(), ['observed', 'qualified-for-review'], 'one failure does not stop the other findings');

    await run24x7OpportunityDiscoveryCycle('fixture');
    assert.deepEqual(fixture.statuses(), ['observed', 'qualified-for-review'], 'another cycle may still be working on it');

    fixture.letTimePass();
    const retried = await run24x7OpportunityDiscoveryCycle('fixture');
    assert.equal(retried.errors.length, 1);
    assert.match(retried.errors[0], /requires reconciliation/);
    assert.deepEqual(fixture.statuses(), ['observed', 'qualified-for-review']);
    const titles = fixture.opportunities().map((row) => row.title).sort();
    assert.deepEqual(titles, statement.startsWith('INSERT') ? ['Fix parser bug 2'] : ['Fix parser bug 1', 'Fix parser bug 2']);
    assert.equal(retried.opportunitiesCreated, 0);
  });
}

test('an interrupted finding without paid work is closed, so later cycles are not partial forever', async (t) => {
  const fixture = discoveryFixture(t);
  const unpaid = (number: number) => ({ ...paidIssue(number), body: 'Please fix this bug.' });
  fixture.developerWork = [unpaid(1), unpaid(2)];
  fixture.rejects = (sql) => sql.startsWith('UPDATE glorifier_discovery_findings');
  assert.equal((await run24x7OpportunityDiscoveryCycle('fixture')).errors.length, 1);
  fixture.rejects = () => false;
  await run24x7OpportunityDiscoveryCycle('fixture');
  assert.deepEqual(fixture.statuses(), ['observed', 'observed'], 'another cycle may still be working on it');

  // An opportunity that cites the finding leaves something to reconcile.
  await createMonetizationOpportunity({ title: 'Made by an earlier version', scientistId: 'data-scientist', evidenceRefs: [unpaid(2).html_url] });
  fixture.letTimePass();
  const closed = await run24x7OpportunityDiscoveryCycle('fixture');
  assert.deepEqual(fixture.statuses(), ['observed-noncommercial', 'observed']);
  assert.equal(closed.errors.length, 1);
  assert.match(closed.errors[0], /^github-issues: interrupted finding requires reconciliation/);
  assert.equal(closed.opportunitiesCreated, 0);

  fixture.developerWork = [unpaid(1)];
  assert.deepEqual((await run24x7OpportunityDiscoveryCycle('fixture')).errors, []);
});

test('an opportunity that cites a whole source does not keep its interrupted findings open', async (t) => {
  const fixture = discoveryFixture(t);
  // Hugging Face sends no link, so every item carries the address of the source.
  fixture.huggingFaceModels = [{ id: 'example/first' }, { id: 'example/second' }];
  fixture.rejects = (sql) => sql.startsWith('UPDATE glorifier_discovery_findings');
  await run24x7OpportunityDiscoveryCycle('fixture');
  fixture.rejects = () => false;
  const [first, second] = fixture.rows('SELECT id, url FROM glorifier_discovery_findings ORDER BY rowid');
  assert.equal(first.url, second.url);
  await createMonetizationOpportunity({ title: 'Made by an earlier version', scientistId: 'data-scientist', evidenceRefs: [String(first.url), `discovery:${first.id}`] });

  fixture.letTimePass();
  const closed = await run24x7OpportunityDiscoveryCycle('fixture');
  assert.deepEqual(fixture.statuses(), ['observed', 'observed-noncommercial'], 'only the cited finding is left to reconcile');
  assert.deepEqual(closed.errors, [`huggingface-models: interrupted finding requires reconciliation: ${first.id}`]);
});

test('a Hugging Face item is recorded under its own name, not under its place in the list', async (t) => {
  const fixture = discoveryFixture(t);
  fixture.huggingFaceModels = [{ id: 'example/first' }, { id: 'example/second' }, { id: 7 }];
  await run24x7OpportunityDiscoveryCycle('fixture');
  // The next answer holds the same models in another order, and nothing is recorded twice.
  fixture.huggingFaceModels = [{ id: 'example/second' }, { id: 'example/first' }];
  assert.deepEqual((await run24x7OpportunityDiscoveryCycle('fixture')).errors, []);
  assert.deepEqual(fixture.rows('SELECT title FROM glorifier_discovery_findings ORDER BY rowid').map((row) => row.title),
    ['example/first', 'example/second', 'Hugging Face Models opportunity signal 3']);
});

test('three failures in a row end a source for this cycle, and a success in between starts the count again', async (t) => {
  const fixture = discoveryFixture(t);
  fixture.bounties = [1, 2, 3, 4, 5, 6, 7, 8].map((number) => paidIssue(number));
  fixture.rejects = (sql, values) => sql.includes('INSERT INTO monetization_opportunities') && !values.includes('Fix parser bug 3');
  const stopped = await run24x7OpportunityDiscoveryCycle('fixture');
  assert.equal(stopped.findingsObserved, 8, 'all fetched findings were observed even when processing stops early');
  assert.deepEqual(fixture.statuses(), ['observed', 'observed', 'qualified-for-review', 'observed', 'observed', 'observed']);
  assert.match(stopped.errors.join('\n'), /^github-bounties: 5 finding\(s\) failed; [^\n]*connection lost$/);

  fixture.rejects = () => false;
  fixture.letTimePass();
  const retried = await run24x7OpportunityDiscoveryCycle('fixture');
  assert.equal(retried.opportunitiesCreated, 2, 'only previously unseen findings are processed');
  assert.equal(retried.errors.length, 5);
  assert.ok(retried.errors.every(error => error.includes('requires reconciliation')));
  assert.deepEqual(fixture.statuses(), ['observed', 'observed', 'qualified-for-review', 'observed', 'observed', 'observed', 'qualified-for-review', 'qualified-for-review']);
});

/** One discovered bounty whose work was accepted, and the payment for it. */
async function acceptedBounty(t: TestContext) {
  const fixture = discoveryFixture(t);
  const [issue] = (fixture.bounties = [{ ...paidIssue(1), number: 1, repository_url: 'https://api.github.com/repos/example/project' }]);
  const [{ id }] = await discoverGithubBounties();
  for (const stage of ['FUNDING_VERIFIED', 'ELIGIBILITY_VERIFIED', 'CLAIMED', 'IN_PROGRESS', 'PR_SUBMITTED', 'ACCEPTED'] as const) {
    await advanceGithubBountyStage({ id, stage, actor: 'reviewer', evidenceRefs: stage === 'CLAIMED' ? [] : [`https://example.test/${stage}`] });
  }
  const pay = (evidenceUrl: string) => recordVerifiedBountyPayout({
    id, userReference: 'owner-uid', amount: 250, currency: 'USD', paymentReference: 'PAYMENT-1', evidenceUrl, actor: 'fixture',
  });
  return { fixture, issue, id, pay };
}

test('finding a bounty again keeps the evidence of its stages and of its payment', async (t) => {
  const { fixture, issue, pay } = await acceptedBounty(t);
  issue.title = 'Fix parser bug 1 (accepted)';
  const [accepted] = await discoverGithubBounties();
  assert.deepEqual([accepted.title, accepted.stage, accepted.funding_status, accepted.eligibility_status],
    ['Fix parser bug 1 (accepted)', 'ACCEPTED', 'verified', 'verified']);
  assert.deepEqual(accepted.evidence[1], {
    type: 'stage', stage: 'FUNDING_VERIFIED', actor: 'reviewer', refs: ['https://example.test/FUNDING_VERIFIED'],
  });
  assert.deepEqual(accepted.evidence.slice(1).map((entry: { stage: string }) => entry.stage),
    ['FUNDING_VERIFIED', 'ELIGIBILITY_VERIFIED', 'IN_PROGRESS', 'PR_SUBMITTED', 'ACCEPTED'], 'a stage without evidence adds none');

  await initializeRevenueLedger();
  const claim = await pay('https://example.test/receipt');
  assert.equal(claim.economicTruth, 'NOT_VERIFIED');
  assert.equal(claim.ledgerInserted, false);
  const [held] = await discoverGithubBounties();
  assert.deepEqual([held.stage, held.evidence.length, held.evidence.at(-1).type], ['ACCEPTED', 7, 'settlement-claim']);
  assert.equal(held.evidence.at(-1).verification, 'not-provider-bound');
  assert.deepEqual(fixture.rows('SELECT event_id, amount_minor FROM revenue_ledger'), []);
  fixture.exec("UPDATE github_bounty_opportunities SET stage='SETTLED'");
  const [legacy] = await listGithubBountyOpportunities();
  assert.equal(legacy.stage, 'PAYMENT_PENDING');
  assert.equal(legacy.recorded_stage, 'SETTLED');
  assert.equal(legacy.economicTruth, 'NOT_VERIFIED');
  assert.deepEqual(await listGithubBountyOpportunities('SETTLED'),[]);
  const [effectivePending] = await listGithubBountyOpportunities('PAYMENT_PENDING');
  assert.equal(effectivePending.stage,'PAYMENT_PENDING');
  assert.equal(effectivePending.recorded_stage,'SETTLED');
  assert.equal(fixture.rows('SELECT stage FROM github_bounty_opportunities')[0].stage, 'SETTLED');
});

test('one unverified bounty claim is retained once, and an interrupted write leaves nothing behind', async (t) => {
  const { fixture, id, pay } = await acceptedBounty(t);
  await initializeRevenueLedger();
  await assert.rejects(advanceGithubBountyStage({ id, stage: 'SETTLED', actor: 'reviewer', evidenceRefs: ['https://example.test/receipt'] }),
    /Invalid bounty stage transition/, 'a submitted reference cannot settle a bounty');

  fixture.rejects = (sql) => sql.startsWith('UPDATE github_bounty_opportunities');
  await assert.rejects(pay('https://example.test/receipt'), /connection lost/);
  fixture.rejects = () => false;
  assert.deepEqual(fixture.rows('SELECT event_id FROM revenue_ledger'), []);

  await pay('https://example.test/bank-statement');
  await pay('https://example.test/bank-statement');
  const [held] = await listGithubBountyOpportunities();
  assert.equal(held.stage,'ACCEPTED');
  assert.equal(held.evidence.filter((entry: {type:string})=>entry.type==='settlement-claim').length,1);
  assert.equal(fixture.rows('SELECT event_id FROM revenue_ledger').length, 0);
});

test('whitespace variants of a bounty claim are idempotent and stay unverified', async t => {
  const { fixture, id } = await acceptedBounty(t);
  await initializeRevenueLedger();
  const claim = { id, userReference: 'owner-uid', amount: 250, currency: 'USD',
    paymentReference: 'PAYMENT-1', evidenceUrl: 'https://example.test/receipt', actor: 'fixture' };
  const padded = { ...claim, userReference: ' owner-uid  ', paymentReference: '\tPAYMENT-1 ', evidenceUrl: ' https://example.test/receipt\n' };
  const first = await recordVerifiedBountyPayout(padded);
  assert.equal(first.paymentReference, claim.paymentReference);
  const repeated = await recordVerifiedBountyPayout(claim);
  const third = await recordVerifiedBountyPayout(padded);
  assert.equal(repeated.economicTruth, 'NOT_VERIFIED');
  assert.deepEqual([third.userReference, third.paymentReference, third.evidenceUrl],
    [claim.userReference, claim.paymentReference, claim.evidenceUrl]);
  const [held] = await listGithubBountyOpportunities();
  assert.equal(held.stage, 'ACCEPTED');
  const claims = held.evidence.filter((entry: {type:string}) => entry.type === 'settlement-claim');
  assert.equal(claims.length, 1);
  assert.equal(claims[0].verification, 'not-provider-bound');
  assert.equal(claims[0].userReference, claim.userReference);
  assert.equal(claims[0].evidenceUrl, claim.evidenceUrl);

  // An old payout claim's historical bytes remain untouched, but its logical identity
  // still matches a newly normalized retry. Distinct case-sensitive claims stay distinct.
  const old = { ...claims[0], paymentReference: '  LEGACY-1 ', userReference: ' owner-uid ', evidenceUrl: ' https://example.test/legacy ' };
  await getPostgresPool().query('UPDATE github_bounty_opportunities SET evidence=evidence || $2::jsonb WHERE id=$1', [id, JSON.stringify([old])]);
  await recordVerifiedBountyPayout({ ...claim, paymentReference: 'LEGACY-1', evidenceUrl: 'https://example.test/legacy' });
  const [legacy] = await listGithubBountyOpportunities();
  assert.deepEqual(legacy.evidence.filter((entry: {type:string})=>entry.type==='settlement-claim'), [claims[0], old]);
  await recordVerifiedBountyPayout({ ...claim, paymentReference: 'legacy-1', evidenceUrl: 'https://example.test/legacy' });
  const [distinct] = await listGithubBountyOpportunities();
  assert.equal(distinct.evidence.filter((entry: {type:string})=>entry.type==='settlement-claim').length,3);
  assert.deepEqual(fixture.rows('SELECT event_id FROM revenue_ledger'), []);
});

test('manual bounty claims do not prove received net money', async (t) => {
  discoveryFixture(t);
  for (const [eventType, status, amount] of [
    ['reward-promised', 'cancelled', 500], ['reward-received', 'confirmed', 300], ['refund-recorded', 'confirmed', 20], ['refund-recorded', 'pending', 5],
  ] as const) {
    await recordBountyRevenueEvent({ programId: 'fixture', findingId: null, eventType, amount, currency: 'USD', status, externalRef: null, actor: 'fixture' });
  }
  const [usd] = await getBountyRevenueSummary();
  assert.deepEqual([usd.confirmed, usd.cancelled, usd.netConfirmed], [0, 500, 0]);
});

test('one issue stays one opportunity when two searches find it or its title changes', async (t) => {
  const fixture = discoveryFixture(t);
  fixture.developerWork = [paidIssue(1)];
  fixture.bounties = [paidIssue(1)];
  assert.equal((await run24x7OpportunityDiscoveryCycle('fixture')).opportunitiesCreated, 1);
  fixture.bounties = [paidIssue(1, 'Fix parser bug 1 [bounty raised]'), paidIssue(12)];
  assert.equal((await run24x7OpportunityDiscoveryCycle('fixture')).opportunitiesCreated, 1);

  assert.deepEqual(fixture.opportunities().map((row) => row.title), ['Fix parser bug 1', 'Fix parser bug 12']);
  assert.deepEqual(fixture.statuses(), ['qualified-for-review', 'duplicate', 'duplicate', 'qualified-for-review']);
  const assigned = fixture.rows('SELECT DISTINCT finding_id FROM glorifier_discovery_assignments');
  assert.equal(assigned.length, 2, 'a duplicate is not queued for review again');
});

test('a page that every brand scan finds again is stored once, as it was first seen', async (t) => {
  const database = postgresFixture(t);
  const find = (sourceUrl: string, observedAt: string) => recordBrandObservation({
    termId: 'glorifier', sourceType: 'github_public', sourceUrl, sourceName: 'GitHub', observedAt, matchedText: 'GLORIFIER',
    context: 'fixture', classification: 'needs_review', confidence: 0.6,
  });
  assert.ok(await find('https://example.test/1', '2026-01-01T00:00:00Z'));
  assert.equal(await find('https://example.test/1', '2026-01-02T00:00:00Z'), null, 'nothing new to count');
  assert.ok(await find('https://example.test/2', '2026-01-02T00:00:00Z'));
  assert.deepEqual(database.rows('SELECT source_url, observed_at FROM brand_observations ORDER BY source_url'), [
    { source_url: 'https://example.test/1', observed_at: '2026-01-01T00:00:00Z' }, { source_url: 'https://example.test/2', observed_at: '2026-01-02T00:00:00Z' },
  ]);
});

test('an opportunity that moves to the next stage keeps its source, so its issue is still recognised', async (t) => {
  const inheritedDatabaseUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try { await initializeAgentRuntimePersistence(); } finally {
    if (inheritedDatabaseUrl !== undefined) process.env.DATABASE_URL = inheritedDatabaseUrl;
  }
  const fixture = discoveryFixture(t);
  t.mock.method(aiOrchestrator, 'generateWithAttribution', async () => ({
    response: { provider: 'fixture', model: 'fixture', text: 'Reviewed.' }, providerId: 'fixture', modelId: 'fixture',
  }));
  fixture.bounties = [paidIssue(1)];
  await run24x7OpportunityDiscoveryCycle('fixture');
  const [{ id }] = fixture.rows('SELECT id FROM monetization_opportunities');
  const { opportunity } = await advanceMonetizationOpportunity({ opportunityId: String(id), stage: 'qualified', evidenceRefs: ['review:1'] });
  assert.deepEqual([opportunity.stage, opportunity.evidenceRefs.at(-1)], ['qualified', 'review:1']);

  fixture.bounties = [paidIssue(1, 'Fix parser bug 1 [bounty raised]')];
  assert.equal((await run24x7OpportunityDiscoveryCycle('fixture')).opportunitiesCreated, 0);
});

test('a changed title or different source cannot supersede an ambiguous URL claim', async (t) => {
  const fixture = discoveryFixture(t);
  fixture.bounties = [paidIssue(1)];
  fixture.rejects = sql => sql.includes('INSERT INTO monetization_opportunities');
  await run24x7OpportunityDiscoveryCycle('fixture');
  assert.deepEqual(fixture.statuses(), ['observed']);
  fixture.rejects = () => false;
  fixture.letTimePass();
  fixture.bounties = [paidIssue(1, 'Different title')];
  fixture.developerWork = [paidIssue(1, 'Different source')];
  const cycle = await run24x7OpportunityDiscoveryCycle('fixture');
  assert.equal(cycle.opportunitiesCreated, 0);
  assert.equal(cycle.errors.length, 2);
  assert.ok(cycle.errors.every(error => error.includes('overlapping observed finding requires reconciliation')));
  assert.deepEqual(fixture.statuses(), ['observed', 'observed', 'observed']);
  assert.equal(fixture.opportunities().length, 0);
});


test('monetization payment claims cannot advance money stages or certify historic payout readiness', async (t) => {
  const fixture = discoveryFixture(t);
  const one = await createMonetizationOpportunity({ title: 'Fixture offer', scientistId: 'business-intelligence-scientist', estimatedAmountUsd: 25, evidenceRefs: ['unrelated-payment'] });
  fixture.exec("UPDATE monetization_opportunities SET stage='accepted',status='contracted'");
  await initializeRevenueLedger();
  await recordRevenueEvent({ eventId:'unrelated-payment', provider:'paypal', providerTransactionId:'fixture-other',
    customerReference:'other-payer', userReference:'other-earner', currency:'USD', amountMinor:2500, status:'paid',
    metadata:{environment:'live',verified:true,feeMinor:0} });
  const evidence = await addMonetizationEvidence({ opportunityId:one.id, evidenceType:'payment', sourceRef:'unrelated-payment', status:'verified' });
  assert.equal(evidence.status,'observed');
  await assert.rejects(advanceMonetizationOpportunity({ opportunityId:one.id, stage:'revenue_verified',
    revenueEventRef:'unrelated-payment', evidenceRefs:['unrelated-payment'] }), /authoritative provider receipt/);
  assert.equal(fixture.rows('SELECT stage FROM monetization_opportunities')[0].stage,'accepted');
  for (const [prior, next] of [['revenue_verified','settlement_confirmed'],['settlement_confirmed','payout_ready'],['payout_ready','closed']] as const) {
    fixture.exec(`UPDATE monetization_opportunities SET stage='${prior}',status='paid'`);
    await assert.rejects(advanceMonetizationOpportunity({ opportunityId:one.id, stage:next, settlementRef:'claim' }), /authoritative provider receipt/);
    const [view] = await listMonetizationSprintOpportunities();
    assert.equal(view.stage,'accepted');
    assert.equal(view.recordedStage,prior);
    assert.match(view.verificationHold ?? '', /authoritative provider receipt/);
    const snapshot = await getMonetizationSprintSnapshot(100);
    assert.equal(snapshot.payoutReadyCount,0);
    assert.equal(snapshot.counts.accepted,1);
    assert.equal(fixture.rows('SELECT stage FROM monetization_opportunities')[0].stage,prior);
  }
  fixture.exec("UPDATE monetization_opportunities SET stage=' payout_ready ',status='paid'");
  const [legacy] = await listMonetizationSprintOpportunities();
  assert.equal(legacy.stage, 'accepted');
  assert.equal(legacy.recordedStage, ' payout_ready ');
  const snapshot = await getMonetizationSprintSnapshot(100);
  assert.equal(snapshot.payoutReadyCount, 0);
  assert.equal(snapshot.counts.accepted, 1);
});
