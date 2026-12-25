import test from 'node:test';
import assert from 'node:assert/strict';
import { getBrandTermsUnavailableMessage } from './brand-monitor-status.mjs';

test('classifies missing terms endpoint as not observable rather than crashing the workflow', () => {
  const message = getBrandTermsUnavailableMessage(404, false, 'https://example.invalid');
  assert.match(message, /NOT OBSERVABLE/);
  assert.match(message, /HTTP 404/);
  assert.match(message, /endpoint is missing or not routed/);
});

test('classifies unauthenticated endpoint as not observable when no secret is configured', () => {
  assert.match(getBrandTermsUnavailableMessage(401, false, 'https://example.invalid'), /BRAND_MONITOR_WEBHOOK_SECRET is not configured/);
  assert.match(getBrandTermsUnavailableMessage(403, false, 'https://example.invalid'), /NOT OBSERVABLE/);
});

test('does not hide server errors or authentication failures when a secret is configured', () => {
  assert.equal(getBrandTermsUnavailableMessage(500, false, 'https://example.invalid'), null);
  assert.equal(getBrandTermsUnavailableMessage(401, true, 'https://example.invalid'), null);
});

import { runBrandMonitor } from './brand-monitor.mjs';

const env = { BRAND_MONITOR_BASE_URL: 'https://example.invalid', BRAND_MONITOR_WEBHOOK_SECRET: 'fixture' };
const terms = [{ id: 'term-1', term: 'GLORIFIER', status: 'monitored' }];
function fixture({ termsResponse = Response.json(terms), issueResponse, repoResponse, scanResponse } = {}) {
  const calls = [];
  let scan;
  const result = (pathname) => Response.json({ incomplete_results: false, total_count: 1,
    items: [{ html_url: `https://github.com${pathname}`, title: 'found', full_name: 'found' }] });
  const fetcher = async (input, options) => {
    const url = new URL(input);
    calls.push(url.pathname);
    if (url.pathname === '/api/brand-monitor/terms') return termsResponse;
    if (url.pathname === '/search/issues') return issueResponse || result(url.pathname);
    if (url.pathname === '/search/repositories') return repoResponse || result(url.pathname);
    scan = { path: url.pathname, secret: options.headers['x-brand-monitor-secret'], body: JSON.parse(options.body) };
    return scanResponse || Response.json({ ok: true, received: scan.body.observations.length, recorded: scan.body.observations.length });
  };
  return { calls, fetcher, scan: () => scan };
}

test('searches issues in the form GitHub requires and submits bounded coverage with scan secret', async () => {
  const f = fixture({ termsResponse: Response.json([...terms, { id: 'old', term: 'ARCHIVED', status: 'archived' }]) });
  const searches = [];
  const result = await runBrandMonitor({ env, fetcher: async (input, options) => {
    const url = new URL(input);
    if (url.host === 'api.github.com') searches.push(`${url.pathname} ${url.searchParams.get('q')}`);
    return f.fetcher(input, options);
  } });
  assert.deepEqual(searches, ['/search/issues is:issue "GLORIFIER"', '/search/repositories "GLORIFIER"']);
  const scan = f.scan();
  assert.deepEqual([scan.path, scan.secret], ['/api/brand-monitor/scan', 'fixture']);
  assert.deepEqual(scan.body.observations.map(finding => finding.sourceUrl), ['https://github.com/search/issues', 'https://github.com/search/repositories']);
  assert.equal(scan.body.coverage.status, 'bounded_search_completed');
  assert.equal(scan.body.coverage.successfulSearches, 2);
  assert.equal(result.universalClearance, false);
});

test('a failed or incomplete source search never POSTs a purported completed scan', async () => {
  for (const [issueResponse, repoResponse] of [
    [new Response('', { status: 429 }), undefined],
    [undefined, Response.json({ incomplete_results: true, items: [], total_count: 0 })],
    [undefined, Response.json({ incomplete_results: false, total_count: 1, items: [] })],
    [undefined, Response.json({ incomplete_results: false, total_count: 1, items: [{ html_url: 'https://example.invalid/' }] })],
  ]) {
    const f = fixture({ issueResponse, repoResponse });
    await assert.rejects(runBrandMonitor({ env, fetcher: f.fetcher }), /NOT OBSERVABLE/);
    assert.equal(f.scan(), undefined);
  }
});

test('missing, unobservable or empty monitored scope never ingests a scan', async () => {
  for (const termsResponse of [
    new Response('', { status: 404 }), Response.json([]),
    Response.json([{ id: 'old', term: 'ARCHIVED', status: 'archived' }]),
    Response.json([{ id: 'invalid', term: '', status: 'monitored' }]),
    Response.json(Array.from({length: 51}, (_, i) => ({id: String(i), term: 'x', status: 'monitored'}))),
  ]) {
    const f = fixture({ termsResponse });
    await assert.rejects(runBrandMonitor({ env, fetcher: f.fetcher }), /NOT OBSERVABLE/);
    assert.equal(f.scan(), undefined);
  }
});

test('bounded observed zero findings is explicit, not universal clearance', async () => {
  const empty = () => Response.json({ incomplete_results: false, total_count: 0, items: [] });
  const f = fixture({ issueResponse: empty(), repoResponse: empty() });
  assert.deepEqual(await runBrandMonitor({ env, fetcher: f.fetcher }), {
    status: 'bounded_search_completed', termCount: 1, searchesAttempted: 2, successfulSearches: 2,
    resultLimitPerSearch: 10, received: 0, recorded: 0, universalClearance: false,
  });
});

test('scan refusal or mismatched receipt cannot establish healthy ingestion', async () => {
  for (const response of [new Response('', { status: 403 }), Response.json({ok:true, received: 1, recorded: 1}),
    Response.json({ok:true, received: 2, recorded: 3})]) {
    const f = fixture({scanResponse:response});
    await assert.rejects(runBrandMonitor({env, fetcher:f.fetcher}), /NOT OBSERVABLE/);
  }
});

test('missing scheduled scan secret stops before all network activity', async () => {
  const f = fixture();
  await assert.rejects(runBrandMonitor({env:{BRAND_MONITOR_BASE_URL:env.BRAND_MONITOR_BASE_URL},fetcher:f.fetcher}), /NOT OBSERVABLE/);
  assert.deepEqual(f.calls,[]);
});
