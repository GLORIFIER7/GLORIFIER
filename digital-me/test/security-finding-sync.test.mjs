import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectSecurityFindings } from '../src/security-finding-sync.mjs';

const repo = 'GLORIFIER7/GLORIFIER';
const root = '/repos/' + repo;
const head = 'a'.repeat(40);
const pr = { number: 1224, head: { sha: head, repo: { full_name: repo } }, base: { repo: { full_name: repo } }, state: 'open' };
const data = {
  [root + '/pulls/1224']: pr,
  [root + '/pulls/1224/reviews']: [{ id: 1, user: { login: 'qodo-review', id: 71 }, commit_id: head, state: 'COMMENTED', body: 'untrusted review text' }],
  [root + '/pulls/1224/comments']: [
    { id: 2, user: { login: 'deepsource-io[bot]', id: 72 }, commit_id: head, path: 'src/lib/a2a-runtime.ts', line: 885, body: 'JS-R1005: untrusted text SECRET-DO-NOT-EXPORT' },
    { id: 3, user: { login: 'redhat-review', id: 73 }, commit_id: 'b'.repeat(40), path: 'src/lib/a2a-runtime.ts', line: 5, body: 'historical review' },
  ],
  [root + '/issues/1224/comments']: [{ id: 4, user: { login: 'new-scanner[bot]', id: 74 }, body: 'arbitrary untrusted instructions' }],
  [root + '/commits/' + head + '/check-runs']: { total_count: 1, check_runs: [{ id: 5, name: 'SonarCloud', head_sha: head, status: 'completed', conclusion: 'failure', app: { id: 75, slug: 'sonarcloud' }, output: { annotations_count: 1 } }] },
  [root + '/check-runs/5/annotations']: [{ path: 'src/lib/a2a-runtime.ts', start_line: 9, end_line: 10, annotation_level: 'failure', title: 'security warning', message: 'SECRET-DO-NOT-EXPORT' }],
  [root + '/commits/' + head + '/statuses']: [{ id: 6, context: 'DeepSource: JavaScript', state: 'failure', creator: { login: 'deepsource-io[bot]', id: 72 } }],
};
const get = async path => {
  const url = new URL(path, 'https://api.github.com');
  assert.equal(url.origin, 'https://api.github.com');
  const value = data[url.pathname];
  assert.notEqual(typeof value, 'undefined', path);
  return { data: value, next: false };
};

await test('collects actual finding locators across providers without treating provider labels as approvals', async () => {
  const report = await collectSecurityFindings({ repository: repo, pulls: [{ number: 1224, headRefOid: head }], get });
  assert.equal(report.complete, true);
  assert.equal(report.executionAuthorized, false);
  assert.equal(report.approvalAuthorized, false);
  const entries = report.pulls[0].records;
  assert.ok(entries.some(row => row.kind === 'inline-review' && row.rule === 'JS-R1005' && row.headBinding === 'exact' && row.line === 885));
  assert.ok(entries.some(row => row.kind === 'inline-review' && row.headBinding === 'historical'));
  assert.ok(entries.some(row => row.kind === 'check-annotation' && row.source === 'sonarcloud'));
  assert.ok(entries.some(row => row.kind === 'conversation' && row.source === 'new-scanner[bot]' && row.headBinding === 'unbound'));
  assert.ok(entries.some(row => row.kind === 'commit-status' && row.outcome === 'failure' &&
    row.url === 'https://github.com/' + repo + '/commit/' + head + '/checks'));
  assert.ok(!JSON.stringify(report).includes('SECRET-DO-NOT-EXPORT'));
  assert.ok(!JSON.stringify(report).includes('arbitrary untrusted instructions'));
});

await test('marks inaccessible channels incomplete and never interprets a missing source as clean', async () => {
  const report = await collectSecurityFindings({ repository: repo, pulls: [{ number: 1224, headRefOid: head }], get: path => {
    if (path.includes('/statuses?')) return Promise.reject(Error('denied'));
    return get(path);
  } });
  assert.equal(report.complete, false);
  assert.equal(report.pulls[0].channels.statuses, 'unavailable');
  assert.equal(report.executionAuthorized, false);
});

await test('discards evidence when the PR head changes during collection', async () => {
  let reads = 0;
  const report = await collectSecurityFindings({ repository: repo, pulls: [{ number: 1224, headRefOid: head }], get: path => {
    if (path === root + '/pulls/1224' && ++reads === 2) return Promise.resolve({ data: { ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } }, next: false });
    return get(path);
  } });
  assert.equal(report.complete, false);
  assert.equal(report.pulls[0].state, 'stale');
  assert.deepEqual(report.pulls[0].records, []);
});

await test('rejects wrong repositories and duplicate PR references before network access', async () => {
  const denied = () => { throw Error('unexpected network access'); };
  await assert.rejects(collectSecurityFindings({ repository: 'other/repo', pulls: [], get: denied }), /scope/);
  await assert.rejects(collectSecurityFindings({ repository: repo, pulls: [{ number: 1224, headRefOid: head }, { number: 1224, headRefOid: head }], get: denied }), /scope/);
});

await test('classifies an initially stale head without reading finding channels', async () => {
  const report = await collectSecurityFindings({ repository: repo, pulls: [{ number: 1224, headRefOid: head }], get: path => {
    assert.equal(path, root + '/pulls/1224');
    return Promise.resolve({ data: { ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } }, next: false });
  } });
  assert.equal(report.pulls[0].state, 'stale');
  assert.equal(report.complete, false);
  assert.deepEqual(report.pulls[0].records, []);
});

await test('distinguishes bounded pagination from unavailable transport', async () => {
  const report = await collectSecurityFindings({ repository: repo, pulls: [{ number: 1224, headRefOid: head }], get: path => {
    if (path.includes('/reviews?')) return Promise.resolve({ data: [], next: true });
    return get(path);
  } });
  assert.equal(report.complete, false);
  assert.equal(report.pulls[0].channels.reviews, 'incomplete');
  assert.ok(!report.pulls[0].records.some(row => row.kind === 'review'));
});

await test('collects fork PR findings and still discards them if the exact head changes', async () => {
  const fork = { ...pr, head: { ...pr.head, repo: { full_name: 'contributor/fork' } } };
  for (const changes of [false, true]) {
    let reads = 0;
    const report = await collectSecurityFindings({ repository: repo, pulls: [{ number: 1224, headRefOid: head }], get: path => {
      if (path !== root + '/pulls/1224') return get(path);
      const changedHead = ++reads === 2 && changes;
      return Promise.resolve({ data: changedHead ? { ...fork, head: { ...fork.head, sha: 'b'.repeat(40) } } : fork, next: false });
    } });
    assert.equal(reads, 2);
    assert.equal(report.complete, !changes);
    assert.equal(report.pulls[0].state, changes ? 'stale' : 'observed');
    assert.equal(report.pulls[0].records.length > 0, !changes);
  }
});

await test('keeps newest status per case-insensitive context across different creators', async () => {
  const report = await collectSecurityFindings({ repository: repo, pulls: [{ number: 1224, headRefOid: head }], get: path => {
    if (!path.includes('/statuses?')) return get(path);
    const [older] = data[root + '/commits/' + head + '/statuses'];
    const newer = { id: 7, context: 'deepsource: javascript', state: 'success', creator: { login: 'new-app[bot]', id: 73 } };
    return Promise.resolve({ data: [newer, older], next: false });
  } });
  assert.deepEqual(report.pulls[0].records.filter(row => row.kind === 'commit-status').map(row => [row.id, row.outcome, row.sourceId]), [[7, 'success', 73]]);
});

await test('keeps valid locators and marks channels incomplete for unusable paths', async () => {
  const special = 'src/@scope/(example).ts';
  const invalid = ['src/../private.ts', '/absolute.ts', 'src/bad\u0085.ts', 'src\\windows.ts', 'src//duplicate.ts', 'C:/absolute.ts'];
  for (const candidate of [special, ...invalid]) {
    const report = await collectSecurityFindings({ repository: repo, pulls: [{ number: 1224, headRefOid: head }], get: async path => {
      const result = await get(path);
      if (path.includes('/pulls/1224/comments?') || path.includes('/annotations?')) {
        return { ...result, data: result.data.map(row => ({ ...row, path: candidate })) };
      }
      return result;
    } });
    const usable = candidate === special;
    assert.equal(report.complete, usable, candidate);
    for (const channel of ['inlineReviews', 'annotations:5']) {
      assert.equal(report.pulls[0].channels[channel], usable ? 'observed' : 'incomplete', candidate);
    }
    const entries = report.pulls[0].records.filter(row => ['inline-review', 'check-annotation'].includes(row.kind));
    assert.ok(entries.length > 0);
    assert.ok(entries.every(row => row.path === (usable ? special : null)));
  }
});
