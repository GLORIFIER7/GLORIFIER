import test from 'node:test';
import assert from 'node:assert/strict';
import { getBrandTermsUnavailableMessage } from './brand-monitor-status.mjs';

test('classifies missing terms endpoint as not observable', () => {
  const message = getBrandTermsUnavailableMessage(404, false);
  assert.match(message, /NOT OBSERVABLE/);
  assert.match(message, /HTTP 404/);
  assert.match(message, /endpoint is missing or not routed/);
});

test('classifies unauthenticated endpoint as not observable when no secret is configured', () => {
  assert.match(getBrandTermsUnavailableMessage(401, false), /BRAND_MONITOR_WEBHOOK_SECRET is not configured/);
  assert.match(getBrandTermsUnavailableMessage(403, false), /NOT OBSERVABLE/);
});

test('does not hide server errors or authentication failures when a secret is configured', () => {
  assert.equal(getBrandTermsUnavailableMessage(500, false), null);
  assert.equal(getBrandTermsUnavailableMessage(401, true), null);
});

import { runBrandMonitor } from './brand-monitor.mjs';

const env = { BRAND_MONITOR_BASE_URL: 'https://example.invalid', BRAND_MONITOR_WEBHOOK_SECRET: 'fixture', GITHUB_TOKEN: 'fixture-must-never-be-used' };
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
    scan = { path: url.pathname, method: options.method, redirect: options.redirect, origin:url.origin,
      secret: options.headers['x-brand-monitor-secret'], body: JSON.parse(options.body) };
    return scanResponse || Response.json({ ok: true, status:'observations_ingested', cleanScanVerified:false, received: scan.body.observations.length, recorded: scan.body.observations.length });
  };
  return { calls, fetcher, scan: () => scan };
}

test('searches issues in the form GitHub requires and submits bounded coverage with scan secret', async () => {
  const f = fixture({ termsResponse: Response.json([...terms, { id: 'old', term: 'ARCHIVED', status: 'archived' }]) });
  const searches = [];
  const result = await runBrandMonitor({ env, fetcher: async (input, options) => {
    const url = new URL(input);
    if (url.host === 'api.github.com') {
      searches.push(`${url.pathname} ${url.searchParams.get('q')}`);
      assert.equal(new Headers(options.headers).has('authorization'), false);
      assert.equal(new Headers(options.headers).has('x-brand-monitor-secret'), false);
      assert.equal(options.redirect, 'error');
    } else if (url.pathname.endsWith('/terms')) {
      assert.equal(new Headers(options.headers).has('authorization'), false);
      assert.equal(new Headers(options.headers).has('x-brand-monitor-secret'), false);
    }
    return f.fetcher(input, options);
  } });
  assert.deepEqual(searches, ['/search/issues is:issue is:public "GLORIFIER"', '/search/repositories is:public "GLORIFIER"']);
  const scan = f.scan();
  assert.deepEqual([scan.path, scan.secret, scan.method, scan.redirect, scan.origin],
    ['/api/brand-monitor/scan', 'fixture', 'POST', 'error', 'https://example.invalid']);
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
  for (const response of [new Response('', { status: 403 }), Response.json({ok:true,status:'observations_ingested',cleanScanVerified:false, received: 1, recorded: 1}),
    Response.json({ok:true,status:'observations_ingested',cleanScanVerified:false, received: 2, recorded: 3}),
    Response.json({ok:true,status:'observations_ingested',cleanScanVerified:true, received: 2, recorded:2}),
    Response.json({ok:true,received:2,recorded:2})]) {
    const f = fixture({scanResponse:response});
    await assert.rejects(runBrandMonitor({env, fetcher:f.fetcher}), /NOT OBSERVABLE/);
  }
});

test('missing scheduled scan secret stops before all network activity', async () => {
  const f = fixture();
  await assert.rejects(runBrandMonitor({env:{BRAND_MONITOR_BASE_URL:env.BRAND_MONITOR_BASE_URL},fetcher:f.fetcher}), /NOT OBSERVABLE/);
  assert.deepEqual(f.calls,[]);
});

test('insecure or non-origin ingestion target is rejected before any fetch or secret transmission', async () => {
  for (const base of ['http://example.invalid', 'https://fixture:secret@example.invalid', 'https://example.invalid/prefix',
    'https://example.invalid/?x=1', 'https://example.invalid/#fragment', 'https://example.invalid/../',
    'https://example.invalid\\path', 'https:/example.invalid', 'example.invalid', 'file:///tmp']) {
    const f = fixture();
    await assert.rejects(runBrandMonitor({env:{...env,BRAND_MONITOR_BASE_URL:base},fetcher:f.fetcher}), /HTTPS origin/);
    assert.deepEqual(f.calls,[]);
  }
});

test('explicitly private or nonpublic provider result never reaches ingestion', async () => {
  for(const item of [{private:true}, {visibility:'private'}, {visibility:'internal'}, {repository:{private:true}}]) {
    const f=fixture({repoResponse:Response.json({incomplete_results:false,total_count:1,
      items:[{html_url:'https://github.com/fixture/private',...item}]})});
    await assert.rejects(runBrandMonitor({env,fetcher:f.fetcher}),/NOT OBSERVABLE/);
    assert.equal(f.scan(),undefined);
  }
});

test('bounded full page is accepted, short and oversized pages fail closed', async () => {
  const items = Array.from({length:10}, (_, n) => ({html_url:`https://github.com/fixture/repo-${n}`}));
  const page = (rows, total) => Response.json({incomplete_results:false,total_count:total,items:rows});
  const valid=fixture({repoResponse:page(items,100)});
  const result=await runBrandMonitor({env,fetcher:valid.fetcher});
  assert.equal(result.received,11);
  assert.equal(result.universalClearance,false);
  for (const response of [page(items.slice(0,9),100),page(items.concat(items[0]),100),page(items,5)]) {
    const invalid=fixture({repoResponse:response});
    await assert.rejects(runBrandMonitor({env,fetcher:invalid.fetcher}),/NOT OBSERVABLE/);
    assert.equal(invalid.scan(),undefined);
  }
});

test('quoted term cannot inject arbitrary GitHub search qualifiers', async () => {
  const f=fixture({termsResponse:Response.json([{id:'bad',term:'term" is:private "',status:'monitored'}])});
  await assert.rejects(runBrandMonitor({env,fetcher:f.fetcher}),/malformed brand terms/);
  assert.deepEqual(f.calls,['/api/brand-monitor/terms']);
});

test('each quoted brand phrase fits GitHub’s 256-character query budget excluding qualifiers', async () => {
  for (const char of ['x', '🚀']) {
    const term = char.repeat(254);
    const f = fixture({ termsResponse: Response.json([{ ...terms[0], term }]) });
    const queries = [];
    await runBrandMonitor({ env, fetcher: (input, options) => {
      const url = new URL(input);
      if (url.host === 'api.github.com') queries.push(url.searchParams.get('q'));
      return f.fetcher(input, options);
    } });
    assert.deepEqual(queries, [`is:issue is:public "${term}"`, `is:public "${term}"`]);
    assert.equal(Array.from(`"${term}"`).length, 256);
    const oversized = fixture({ termsResponse: Response.json([{ ...terms[0], term: term + char }]) });
    await assert.rejects(runBrandMonitor({ env, fetcher: oversized.fetcher }), /malformed brand terms/);
    assert.deepEqual(oversized.calls, ['/api/brand-monitor/terms']);
  }
});

test('unusable phrases or IDs are refused before issuing any public search', async () => {
  for (const invalid of [{ term: 'a\\b' }, { term: 'bad\u0007term' }, { term: 'bad\ud800term' },
    { term: 'x'.repeat(4097) }, { id: 'x'.repeat(129) }]) {
    const f = fixture({ termsResponse: Response.json([...terms, { ...terms[0], id: 'two', ...invalid }]) });
    await assert.rejects(runBrandMonitor({ env, fetcher: f.fetcher }), /malformed brand terms/);
    assert.deepEqual(f.calls, ['/api/brand-monitor/terms']);
  }
});

test('a throttled public search waits for GitHub, keeps earlier matches and submits once', async () => {
  const f = fixture();
  const delays = [];
  const requests = [];
  const fetcher = async (input, options) => {
    const url = new URL(input);
    requests.push(url.pathname);
    if (url.hostname === 'api.github.com') {
      assert.equal(options.redirect, 'error');
      assert.deepEqual(Object.keys(options.headers), ['accept']);
      if (requests.length === 3) return new Response('', { status: 429, headers: { 'retry-after': '3' } });
    }
    return f.fetcher(input, options);
  };
  const result = await runBrandMonitor({ env, fetcher, pause: ms => delays.push(ms) });
  assert.deepEqual(delays, [3000]);
  assert.deepEqual(requests, ['/api/brand-monitor/terms', '/search/issues', '/search/repositories',
    '/search/repositories', '/api/brand-monitor/scan']);
  assert.equal(result.searchesAttempted, 3);
  assert.equal(result.successfulSearches, 2);
  assert.equal(f.scan().body.coverage.searchesAttempted, 3);
  assert.equal(result.received, 2);
});

test('a retry cannot run ahead of the reset deadline or repeat a failed retry', async () => {
  const f = fixture();
  const delays = [];
  let attempts = 0;
  const fetcher = (input, options) => {
    if (new URL(input).hostname !== 'api.github.com') return f.fetcher(input, options);
    attempts++;
    return new Response('', { status: 403, headers: {
      'retry-after': '2', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000010',
    } });
  };
  await assert.rejects(runBrandMonitor({ env, fetcher, pause: ms => delays.push(ms), now: () => 1700000000000 }), /NOT OBSERVABLE/);
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [11000]);
  assert.equal(f.scan(), undefined);
});

test('denials and invalid or excessive retry intervals never trigger speculative retries', async () => {
  for (const headers of [{}, { 'retry-after': '1.5' }, { 'retry-after': '3600' },
    { 'retry-after': '1', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'invalid' }]) {
    const f = fixture({ issueResponse: new Response('', { status: 403, headers }) });
    const waits = [];
    await assert.rejects(runBrandMonitor({ env, fetcher: f.fetcher, pause: ms => waits.push(ms) }), /NOT OBSERVABLE/);
    assert.deepEqual(waits, []);
    assert.deepEqual(f.calls, ['/api/brand-monitor/terms', '/search/issues']);
  }
});

test('gateway retries have a shared scan budget and never retry ingestion', async () => {
  const f = fixture({ termsResponse: Response.json([...terms, { ...terms[0], id: 'second' }]) });
  const waits = [];
  let calls = 0;
  const fetcher = (input, options) => {
    if (new URL(input).hostname === 'api.github.com' && ++calls % 2 === 1) return new Response('', { status: 502 });
    return f.fetcher(input, options);
  };
  await assert.rejects(runBrandMonitor({ env, fetcher, pause: ms => waits.push(ms) }), /NOT OBSERVABLE/);
  assert.deepEqual(waits, [1000, 1000]);
  assert.equal(calls, 5);
  assert.equal(f.scan(), undefined);

  const refused = fixture({ scanResponse: new Response('', { status: 503, headers: { 'retry-after': '2' } }) });
  await assert.rejects(runBrandMonitor({ env, fetcher: refused.fetcher, pause: ms => waits.push(ms) }), /ingestion failed/);
  assert.equal(refused.calls.filter(path => path.endsWith('/scan')).length, 1);
  assert.equal(waits.length, 2);
});

test('failed terms and ingestion requests keep the origin, transport errors and response bodies out of logs', async () => {
  for (const kind of ['termsResponse', 'scanResponse']) {
    for (const response of [new Response('fixture-private'), new Response('', { status: 404 }), null]) {
      const f = fixture({ [kind]: response });
      const fetcher = async (input, options) => {
        if (!response && new URL(input).pathname.endsWith(kind === 'termsResponse' ? '/terms' : '/scan')) {
          throw new Error('fixture-private');
        }
        return f.fetcher(input, options);
      };
      await assert.rejects(runBrandMonitor({ env, fetcher }), error => {
        assert.match(error.message, /NOT OBSERVABLE/);
        assert.doesNotMatch(error.message, /fixture-private|example\.invalid/);
        return true;
      });
    }
  }
});

test('retried GitHub responses still require complete, public and well-formed records', async () => {
  for (const item of [
    { repository: { private: true } }, { repository: { private: 'true' } },
    { html_url: ['https://github.com/fixture/repo'] }, { html_url: 'https://example.invalid/repo' },
  ]) {
    const f = fixture({ repoResponse: Response.json({ incomplete_results: false, total_count: 1,
      items: [{ html_url: 'https://github.com/fixture/repo', ...item }] }) });
    let attempts = 0;
    const fetcher = (input, options) => {
      if (new URL(input).pathname === '/search/repositories' && ++attempts === 1) return new Response('', { status: 503 });
      return f.fetcher(input, options);
    };
    await assert.rejects(runBrandMonitor({ env, fetcher, pause: () => {} }), /NOT OBSERVABLE/);
    assert.equal(attempts, 2);
    assert.equal(f.scan(), undefined);
  }
});

test('a webhook secret never selects an implicit or inherited scan destination', async () => {
  for (const base of [undefined, '', '  ']) {
    const f = fixture();
    await assert.rejects(runBrandMonitor({
      env: { ...env, BRAND_MONITOR_BASE_URL: base, RAILWAY_PUBLIC_DOMAIN: 'https://inherited.invalid' },
      fetcher: f.fetcher,
    }), /BRAND_MONITOR_BASE_URL/);
    assert.deepEqual(f.calls, []);
  }
});

// Exercise the actual route registration and handler without booting the server
// (or connecting to a database). PostgreSQL integration separately checks the
// domain error produced by duplicate writes against real unique constraints.
test('the authenticated term route reports duplicate writes as sanitized conflicts', async () => {
  const { readFileSync } = await import('node:fs');
  const { stripTypeScriptTypes } = await import('node:module');
  const { runInNewContext } = await import('node:vm');
  const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  const route = source.match(/app\.post\('\/api\/brand-monitor\/terms',[\s\S]*?\n\}\);/)?.[0];
  assert.ok(route);
  const requireOwnerOrInternalService = () => {};
  class BrandTermConflict extends Error {}
  class BrandTermLimitReached extends Error {}
  class InvalidBrandTerm extends Error {}
  const cases = [
    [new BrandTermConflict('Brand term or ID already exists'), 409, 'Brand term or ID already exists'],
    [new BrandTermLimitReached('Monitored term limit reached'), 409, 'Monitored term limit reached'],
    [new InvalidBrandTerm('Invalid brand term or ID'), 400, 'Invalid brand term or ID'],
    [new Error('database internal details'), 500, 'Unable to add brand term'],
  ];
  for (const [error, status, message] of cases) {
    let handler;
    const refuse = (res, code, text) => res.status(code).json({ ok: false, error: text });
    runInNewContext(stripTypeScriptTypes(route), {
      app: { post: (path, guard, run) => {
        assert.equal(path, '/api/brand-monitor/terms');
        assert.equal(guard, requireOwnerOrInternalService);
        handler = run;
      } },
      requireOwnerOrInternalService, BrandTermConflict, BrandTermLimitReached, InvalidBrandTerm,
      addBrandTerm: async () => { throw error; }, apiError: refuse, unexpectedError: refuse,
    }, { contextCodeGeneration: { strings: false, wasm: false } });
    assert.equal(typeof handler, 'function');
    const response = { status(code) { assert.equal(code, status); return this; }, json(body) { assert.equal(body.error, message); assert.equal(body.ok, false); } };
    await handler({ body: { term: 'fixture' } }, response);
  }
});

test('brand IDs reject NUL and isolated surrogates while retaining valid supplementary characters', async () => {
  const { isBrandTermId } = await import('../src/lib/brand-monitor-contract.mjs');
  assert.equal(isBrandTermId('id' + String.fromCharCode(0)), false);
  assert.equal(isBrandTermId(String.fromCharCode(0) + 'id'), false);
  assert.equal(isBrandTermId('id\ud800'), false);
  assert.equal(isBrandTermId('id\udc00'), false);
  assert.equal(isBrandTermId('id🚀'), true);
});

test('brand term form has an explicit submit button', async () => {
  const { readFileSync } = await import('node:fs');
  const component = readFileSync(new URL('../src/components/BrandWebMonitoring.tsx', import.meta.url), 'utf8');
  assert.match(component, /<button\s+type="submit"[^>]*>Add term<\/button>/);
});
