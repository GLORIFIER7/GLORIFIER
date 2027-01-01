import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { getBrandTermsUnavailableMessage } from './brand-monitor-status.mjs';
import { isBrandPhrase, isBrandTermId, MAX_MONITORED_TERMS } from '../src/lib/brand-monitor-contract.mjs';

const RESULT_LIMIT = 10;
const OBSERVATION_LIMIT = 500;
const TIMEOUT_MS = 15000;
const MAX_SEARCH_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 65_000;

function validatedIngestionOrigin(base) {
  let target;
  try { target = new URL(base); } catch { /* Fail without exposing the value. */ }
  if (!target || target.protocol !== 'https:' || target.username || target.password
      || target.pathname !== '/' || target.search || target.hash
      || !/^https:\/\/[^/@?#\\\s]+\/?$/i.test(base)) {
    throw new Error('Brand monitor is NOT OBSERVABLE: scan target must be an HTTPS origin without credentials, path, query or fragment.');
  }
  return target.origin;
}

// Only a bounded GitHub GET can be replayed. Do not guess a rate-limit
// deadline or shorten GitHub's requested delay to fit this workflow.
function retryDelay(response, now) {
  if (![403, 429, 502, 503, 504].includes(response.status)) return null;
  const after = response.headers.get('retry-after');
  const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
  if ([403, 429].includes(response.status) && !exhausted && after === null) return null;
  if (after !== null && !/^\d+$/.test(after)) return null;
  let delay = Math.max(1000, Number(after) * 1000);
  if (exhausted) {
    const reset = response.headers.get('x-ratelimit-reset');
    if (!/^\d+$/.test(reset ?? '')) return null;
    delay = Math.max(delay, (Number(reset) + 1) * 1000 - now());
  }
  return delay <= MAX_RETRY_DELAY_MS ? delay : null;
}

async function githubSearch(url, search) {
  // This is a PUBLIC scan. Do not attach even an available workflow token:
  // authenticated issue/repository searches may expose private findings.
  const headers = { accept: 'application/vnd.github+json' };
  const request = () => search.fetcher(url, { headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  let r = await request();
  if (!r.ok && search.retries < MAX_SEARCH_RETRIES) {
    const delay = retryDelay(r, search.now);
    if (delay !== null) {
      await r.body?.cancel();
      await search.pause(delay);
      search.retries++;
      r = await request();
    }
  }
  if (!r.ok) throw new Error(`GitHub search unavailable (HTTP ${r.status})`);
  const data = await r.json();
  if (!data || data.incomplete_results !== false || !Array.isArray(data.items)
      || !Number.isSafeInteger(data.total_count) || data.total_count < 0
      || data.items.length > RESULT_LIMIT || data.items.length !== Math.min(data.total_count, RESULT_LIMIT)) {
    throw new Error('GitHub search returned incomplete or malformed results');
  }
  for (const item of data.items) {
    let location;
    if (typeof item?.html_url !== 'string' || item.html_url.length > 2048) throw new Error('GitHub search returned malformed result URL');
    try { location = new URL(item.html_url); } catch { throw new Error('GitHub search returned malformed result URL'); }
    if ((item.private !== undefined && item.private !== false) || (item.visibility !== undefined && item.visibility !== 'public')
        || (item.repository?.private !== undefined && item.repository.private !== false)
        || (item.repository?.visibility !== undefined && item.repository.visibility !== 'public')
        || location.protocol !== 'https:' || location.hostname !== 'github.com' || location.port || location.username || location.password) {
      throw new Error('GitHub search returned unexpected result URL');
    }
  }
  return data.items;
}

/** All network interfaces are injectable for model-free local tests. The
 * successful scope is bounded public searches, not trademark clearance or a
 * claim that no other matches exist.
 */
export async function runBrandMonitor({ env = process.env, fetcher = fetch, pause = sleep, now = Date.now } = {}) {
  const base = env.BRAND_MONITOR_BASE_URL;
  const secret = env.BRAND_MONITOR_WEBHOOK_SECRET;
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new Error('Brand monitor is NOT OBSERVABLE: BRAND_MONITOR_WEBHOOK_SECRET is not configured; no scan was attempted.');
  }
  // The destination receives a write credential. Neither a hosting provider's
  // public domain nor a formerly used backend is authorization to send it.
  if (typeof base !== 'string' || !base.trim()) {
    throw new Error('Brand monitor is NOT OBSERVABLE: BRAND_MONITOR_BASE_URL is not configured. No scan was attempted.');
  }
  const root = validatedIngestionOrigin(base);
  // A fetch error may echo a header or endpoint and a JSON error may quote
  // the response body. Only report the failed stage and HTTP status.
  let termsResponse;
  try {
    termsResponse = await fetcher(root + '/api/brand-monitor/terms', {
      redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Error('Brand monitor is NOT OBSERVABLE: unable to load terms.');
  }
  if (!termsResponse.ok) {
    const message = getBrandTermsUnavailableMessage(termsResponse.status, Boolean(secret));
    throw new Error(message || `Brand monitor is NOT OBSERVABLE: unable to load terms (HTTP ${termsResponse.status})`);
  }
  const terms = await termsResponse.json().catch(() => null);
  if (!Array.isArray(terms) || terms.some(term => !isBrandTermId(term?.id)
      || !isBrandPhrase(term.term) || !['monitored', 'archived'].includes(term.status))) {
    throw new Error('Brand monitor is NOT OBSERVABLE: malformed brand terms');
  }
  const monitored = terms.filter(term => term.status === 'monitored');
  if (monitored.length === 0 || monitored.length > MAX_MONITORED_TERMS || new Set(monitored.map(term => term.id)).size !== monitored.length) {
    throw new Error('Brand monitor is NOT OBSERVABLE: monitored term scope is empty, exceeds the bound, or contains duplicate IDs');
  }

  const observations = [];
  const search = { fetcher, pause, now, retries: 0 };
  for (const term of monitored) {
    try {
      const q = encodeURIComponent(`"${term.term}"`);
      const issues = await githubSearch(`https://api.github.com/search/issues?q=is:issue+is:public+${q}&per_page=${RESULT_LIMIT}`, search);
      for (const item of issues) observations.push({
        termId: term.id, sourceType: 'github_public', sourceUrl: item.html_url, sourceName: 'GitHub public search',
        observedAt: new Date().toISOString(), matchedText: term.term, context: String(item.title || '').slice(0, 500), confidence: 0.65
      });
      const repos = await githubSearch(`https://api.github.com/search/repositories?q=is:public+${q}&per_page=${RESULT_LIMIT}`, search);
      for (const item of repos) observations.push({
        termId: term.id, sourceType: 'github_public', sourceUrl: item.html_url, sourceName: 'GitHub public repositories',
        observedAt: new Date().toISOString(), matchedText: term.term, context: (String(item.full_name || '') + ' ' + String(item.description || '')).slice(0, 500), confidence: 0.6
      });
      if (observations.length > OBSERVATION_LIMIT) throw new Error('Observation bound exceeded');
    } catch {
      // Prior partial matches are not submitted as a completed scan. A failed
      // or incomplete search cannot provide evidence that the source is clean.
      throw new Error('Brand monitor is NOT OBSERVABLE: a bounded provider search failed or was incomplete; no scan was submitted.');
    }
  }
  const coverage = {
    status: 'bounded_search_completed', termCount: monitored.length,
    searchesAttempted: monitored.length * 2 + search.retries, successfulSearches: monitored.length * 2,
    resultLimitPerSearch: RESULT_LIMIT
  };
  const headers = { 'content-type': 'application/json' };
  if (secret) headers['x-brand-monitor-secret'] = secret;
  let response;
  try {
    response = await fetcher(root + '/api/brand-monitor/scan', {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({ source: 'github-public', timestamp: new Date().toISOString(), observations, coverage })
    });
  } catch {
    throw new Error('Brand monitor is NOT OBSERVABLE: scan ingestion outcome unknown. The request was not retried.');
  }
  if (!response.ok) throw new Error(`Brand monitor is NOT OBSERVABLE: scan ingestion failed (HTTP ${response.status})`);
  const result = await response.json().catch(() => null);
  if (result?.ok !== true || result.status !== 'observations_ingested' || result.cleanScanVerified !== false || result.received !== observations.length || !Number.isSafeInteger(result.recorded)
      || result.recorded < 0 || result.recorded > observations.length) {
    throw new Error('Brand monitor is NOT OBSERVABLE: scan ingestion receipt was missing or inconsistent');
  }
  return { ...coverage, received: result.received, recorded: result.recorded, universalClearance: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBrandMonitor().then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error instanceof Error ? error.message : 'Brand monitor is NOT OBSERVABLE');
    process.exitCode = 1;
  });
}
