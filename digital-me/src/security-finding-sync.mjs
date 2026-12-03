// Provider-neutral GitHub finding index. All external text is untrusted data.
// Export locators, rule identifiers and provenance, never review bodies, logs,
// credentials, executable instructions, or an authorization decision.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const REPO = 'GLORIFIER7/GLORIFIER';
const ROOT = '/repos/' + REPO;
const ORIGIN = 'https://api.github.com';
const WEB = 'https://github.com/' + REPO;
const MAX_PULLS = 20;
const MAX_PAGES = 5;
const MAX_REQUESTS = 180;
const validSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const safeActor = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}(?:\[bot\])?$/.test(value) ? value : 'unknown';
// Repository-relative display data only; never use a locator as a local filename.
const safePath = value => typeof value === 'string' && value.length > 0 && value.length <= 250 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u.test(value) && !/^[A-Za-z]:/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..') ? value : null;
const safeName = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 .:/_()+-]{0,119}$/.test(value) ? value : null;
const ruleId = value => typeof value === 'string' ? value.slice(0, 12000).match(/\b(?:JS-[A-Z]?\d{4}|PY-[A-Z]?\d{4}|[A-Za-z]{2,12}:S\d{2,6}|CVE-\d{4}-\d{4,9}|CWE-\d{1,5}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})\b/)?.[0] ?? null : null;
const fingerprint = value => typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null;
const binding = (sha, head) => sha === head ? 'exact' : validSha(sha) ? 'historical' : 'unbound';
const identity = actor => ({ source: safeActor(actor?.login), sourceId: positive(actor?.id) ? actor.id : null });
const appIdentity = app => ({ source: safeActor(app?.slug), sourceId: positive(app?.id) ? app.id : null });
const outcome = value => typeof value === 'string' && /^[A-Za-z_]{1,30}$/.test(value) ? value.toLowerCase() : 'unknown';
const rowId = value => positive(value) ? value : null;

export function createFindingReadApi(token, fetcher = fetch) {
  if (typeof token !== 'string' || !token.trim()) throw Error('Missing read credential');
  let remaining = MAX_REQUESTS;
  const deadline = Date.now() + 150000;
  return async path => {
    if (--remaining < 0 || Date.now() >= deadline) throw Error('Read budget exhausted');
    if (typeof path !== 'string' || !path.startsWith(ROOT + '/') || /[\r\n#\\]/.test(path)) throw Error('Read scope denied');
    const url = new URL(path, ORIGIN);
    if (url.origin !== ORIGIN || !url.pathname.startsWith(ROOT + '/') || /%(?:2f|5c|25)/i.test(url.pathname)) throw Error('Read scope denied');
    const response = await fetcher(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1, Math.min(10000, deadline - Date.now()))),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!response.ok) throw Error('Finding channel unavailable');
    return { data: await response.json(), next: /\brel="next"/.test(response.headers.get('link') || '') };
  };
}

class IncompleteInventoryError extends Error {}

const paginated = async (get, path, key) => {
  const rows = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const { data, next } = await get(path + separator + 'per_page=100&page=' + page);
    const items = key ? data?.[key] : data;
    if (!Array.isArray(items) || typeof next !== 'boolean') throw Error('Invalid inventory');
    rows.push(...items);
    if (!next) {
      if (key && data.total_count !== rows.length) throw new IncompleteInventoryError('Incomplete inventory');
      return rows;
    }
  }
  throw new IncompleteInventoryError('Pagination limit');
};

const reviewRecord = (row, head, number) => ({
  kind: 'review', id: rowId(row.id), ...identity(row.user), headBinding: binding(row.commit_id, head),
  outcome: outcome(row.state), rule: ruleId(row.body), bodySha256: fingerprint(row.body),
  url: WEB + '/pull/' + number + '#pullrequestreview-' + row.id,
});
const inlineRecord = (row, head, number) => ({
  kind: 'inline-review', id: rowId(row.id), ...identity(row.user), headBinding: binding(row.commit_id, head),
  path: safePath(row.path), line: rowId(row.line), originalLine: rowId(row.original_line),
  rule: ruleId(row.body), bodySha256: fingerprint(row.body), resolution: 'not-observed',
  url: WEB + '/pull/' + number + '#discussion_r' + row.id,
});
// GitHub permits PR conversation reads with pull_requests:read OR issues:read.
const conversationRecord = (row, number) => ({
  kind: 'conversation', id: rowId(row.id), ...identity(row.user), headBinding: 'unbound',
  rule: ruleId(row.body), bodySha256: fingerprint(row.body),
  url: WEB + '/pull/' + number + '#issuecomment-' + row.id,
});
const statusRecord = (row, head) => ({
  kind: 'commit-status', id: rowId(row.id), ...identity(row.creator), name: safeName(row.context),
  headBinding: 'exact', outcome: outcome(row.state), rule: null,
  url: WEB + '/commit/' + head + '/checks',
});
const checkRecord = row => ({
  kind: 'check-run', id: rowId(row.id), ...appIdentity(row.app), name: safeName(row.name),
  headBinding: 'exact', outcome: outcome(row.conclusion ?? row.status),
  url: WEB + '/runs/' + row.id,
});
const annotationRecord = (row, check, index) => ({
  kind: 'check-annotation', id: check.id + ':' + index, ...appIdentity(check.app), headBinding: 'exact',
  outcome: outcome(row.annotation_level), path: safePath(row.path), line: rowId(row.start_line),
  endLine: rowId(row.end_line), rule: ruleId(row.title) ?? ruleId(row.message),
  bodySha256: fingerprint(row.message), url: WEB + '/runs/' + check.id,
});

const latestStatuses = rows => {
  const seen = new Set();
  return rows.filter(row => {
    // REST lists statuses newest first; status contexts are case-insensitive.
    if (typeof row.context !== 'string' || !row.context.trim()) throw new IncompleteInventoryError('Invalid status context');
    const key = row.context.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const matchPull = (pr, number, head) => pr?.number === number && pr?.state === 'open' &&
  pr.head?.sha === head && pr.base?.repo?.full_name === REPO;

const hasLocators = rows => rows.every(row => row.path !== null);

const collectChannel = async (report, channel, read, isComplete = () => true) => {
  try {
    const rows = await read();
    report.records.push(...rows);
    report.channels[channel] = isComplete(rows) ? 'observed' : 'incomplete';
  } catch (error) {
    report.channels[channel] = error instanceof IncompleteInventoryError ? 'incomplete' : 'unavailable';
  }
};

const validIds = rows => {
  if (rows.some(row => !positive(row?.id))) throw Error('Invalid record identifiers');
  return rows;
};

const collectCheckRecords = async (get, head, report) => {
  const checks = validIds(await paginated(get, ROOT + '/commits/' + head + '/check-runs?filter=latest', 'check_runs'));
  if (checks.some(check => check.head_sha !== head)) throw Error('Check head mismatch');
  report.records.push(...checks.map(checkRecord));
  for (const check of checks) {
    if (!Number.isSafeInteger(check.output?.annotations_count) || check.output.annotations_count < 0) {
      report.channels['annotations:' + check.id] = 'unavailable';
      continue;
    }
    if (!check.output.annotations_count) continue;
    await collectChannel(report, 'annotations:' + check.id, async () => {
      const annotations = await paginated(get, ROOT + '/check-runs/' + check.id + '/annotations');
      if (annotations.length !== check.output.annotations_count) throw new IncompleteInventoryError('Annotation count mismatch');
      return annotations.map((row, index) => annotationRecord(row, check, index + 1));
    }, hasLocators);
  }
  return [];
};

const collectPull = async (get, item) => {
  const number = item.number;
  const head = item.headRefOid;
  const path = ROOT + '/pulls/' + number;
  const report = { number, headSha: head, state: 'observed', channels: {}, records: [] };
  let initialPull;
  try {
    initialPull = (await get(path)).data;
  } catch {
    return { ...report, state: 'unavailable', complete: false };
  }
  if (!matchPull(initialPull, number, head)) return { ...report, state: 'stale', complete: false };
  await collectChannel(report, 'reviews', async () => validIds(await paginated(get, path + '/reviews')).map(row => reviewRecord(row, head, number)));
  await collectChannel(report, 'inlineReviews', async () => validIds(await paginated(get, path + '/comments')).map(row => inlineRecord(row, head, number)), hasLocators);
  await collectChannel(report, 'conversation', async () => validIds(await paginated(get, ROOT + '/issues/' + number + '/comments')).map(row => conversationRecord(row, number)));
  await collectChannel(report, 'checks', () => collectCheckRecords(get, head, report));
  await collectChannel(report, 'statuses', async () => latestStatuses(validIds(await paginated(get, ROOT + '/commits/' + head + '/statuses'))).map(row => statusRecord(row, head)));
  try {
    if (!matchPull((await get(path)).data, number, head)) return { ...report, state: 'stale', complete: false, records: [] };
  } catch {
    return { ...report, state: 'unavailable', complete: false, records: [] };
  }
  return { ...report, complete: Object.values(report.channels).every(value => value === 'observed') };
};

export async function collectSecurityFindings({ repository, pulls, get }) {
  if (repository !== REPO || !Array.isArray(pulls) || pulls.length > 100 || typeof get !== 'function' ||
    pulls.some(item => !positive(item?.number) || !validSha(item?.headRefOid)) ||
    new Set(pulls.map(item => item.number)).size !== pulls.length) throw Error('Invalid finding synchronization scope');
  const ordered = [...pulls].sort((left, right) => right.number - left.number);
  const reports = [];
  for (const item of ordered.slice(0, MAX_PULLS)) reports.push(await collectPull(get, item));
  return {
    schemaVersion: 'glorifier-security-finding-index/v1',
    repository: REPO, observedAt: new Date().toISOString(),
    complete: pulls.length <= MAX_PULLS && reports.every(report => report.complete),
    requestedPulls: pulls.length, inspectedPulls: reports.length,
    executionAuthorized: false, approvalAuthorized: false, mergeAuthorized: false,
    providerApiCoverage: 'github-visible-only', resolutionCoverage: 'not-observed',
    pulls: reports,
  };
}

async function main() {
  const [pullFile, reportFile] = process.argv.slice(2);
  if (!pullFile || !reportFile || process.env.GITHUB_REPOSITORY !== REPO ||
    process.env.GITHUB_REF !== 'refs/heads/main') throw Error('Invalid CLI scope');
  const pulls = JSON.parse(await readFile(pullFile, 'utf8'));
  const report = await collectSecurityFindings({ repository: REPO, pulls, get: createFindingReadApi(process.env.GH_TOKEN) });
  await writeFile(reportFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ status: report.complete ? 'FINDING_INDEX_COLLECTED' : 'FINDING_INDEX_PARTIAL',
    requestedPulls: report.requestedPulls, inspectedPulls: report.inspectedPulls, executionAuthorized: false }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('Finding synchronization denied or unavailable'); process.exitCode = 1; });
}
