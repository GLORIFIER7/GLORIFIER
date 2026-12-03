import test from 'node:test';
import assert from 'node:assert/strict';
import { runAdmission } from '../src/coding-agent-admission-actions.mjs';

const repo = 'GLORIFIER7/GLORIFIER';
const api = 'https://api.github.com/repos/' + repo;
const sha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const bot = { id: 10001, type: 'Bot', login: 'example-agent[bot]' };
const env = {
  GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: 'issue_comment', GITHUB_REF: 'refs/heads/main',
  GITHUB_ACTOR_ID: String(bot.id), GITHUB_TRIGGERING_ACTOR: bot.login, GITHUB_RUN_ATTEMPT: '1',
  GITHUB_SHA: sha, GITHUB_TOKEN: 'unit-fixture',
  DIGITAL_ME_ADMISSION_ENABLED: 'true', DIGITAL_ME_AGENT_INTAKE_ENABLED: 'true',
  DIGITAL_ME_AGENT_ALLOWED_BOT_IDS: '10001,10002',
  DIGITAL_ME_ADMISSION_DATABASE_URL: 'postgresql://example.invalid/db?sslmode=verify-full',
};
const issueUrl = api + '/issues/4';
const submittedAt = '2026-11-25T12:00:00.000Z';
const event = {
  action: 'created', repository: { full_name: repo }, sender: bot,
  issue: { number: 4, state: 'open', pull_request: {} },
  comment: { id: 123, user: bot, body: '/glorifier propose ' + headSha },
};

function fixture(overrides = {}) {
  const reads = [];
  const rows = new Map();
  let opened = 0;
  const records = {
    '/commits/main': { sha, commit: { verification: { verified: true, reason: 'valid' } } },
    '/issues/comments/123': { id: 123, issue_url: issueUrl, user: bot, body: event.comment.body,
      created_at: submittedAt, updated_at: submittedAt },
    '/pulls/4': { number: 4, user: bot, state: 'open',
      head: { sha: headSha, repo: { full_name: repo } }, base: { ref: 'main', repo: { full_name: repo } } },
    ...overrides,
  };
  return {
    reads, rows, get opened() { return opened; },
    deps: {
      fetcher: async (url, options) => {
        assert.ok(url.startsWith(api));
        assert.equal(options.method, 'GET');
        assert.equal(options.redirect, 'error');
        const path = url.slice(api.length);
        reads.push(path);
        return { ok: Object.hasOwn(records, path), json: async () => records[path] };
      },
      openStore: async () => {
        opened++;
        return { create: async mission => {
          if (!rows.has(mission.id)) rows.set(mission.id, mission);
          return rows.get(mission.id);
        } };
      },
      now: () => submittedAt,
    },
  };
}

test('authenticated agent submits an exact PR head to the existing blocked mission ledger', async () => {
  const f = fixture();
  const admitted = await runAdmission({ env, event }, f.deps);
  await runAdmission({ env, event }, f.deps);
  assert.equal(admitted.status, 'ADMITTED_BLOCKED');
  assert.equal(f.rows.size, 1);
  assert.deepEqual(f.reads.slice(0, 3), ['/commits/main', '/issues/comments/123', '/pulls/4']);
  const row = [...f.rows.values()][0];
  assert.equal(row.requester, 'github:32674233');
  assert.equal(row.title, 'GitHub proposal #4');
  assert.deepEqual(row.steps, []);
  assert.deepEqual(JSON.parse(row.objective), {
    schemaVersion: 2, repository: repo, commentId: 123, intent: 'fix',
    target: { kind: 'pull_request', number: 4, headSha }, sourceSnapshotSha: sha,
    submitter: 'github:10001', executionAuthorized: false,
  });
  assert.equal(admitted.executionAuthorized, false);
  assert.equal(admitted.publicationAuthorized, false);
});

test('disabled, non-allowlisted, forged, rerun and malformed requests never open a store', async () => {
  const f = fixture();
  const cases = [
    [{ DIGITAL_ME_AGENT_INTAKE_ENABLED: 'false' }, {}],
    [{ DIGITAL_ME_AGENT_ALLOWED_BOT_IDS: '10002' }, {}],
    [{ DIGITAL_ME_AGENT_ALLOWED_BOT_IDS: '10001,10001' }, {}],
    [{ DIGITAL_ME_AGENT_ALLOWED_BOT_IDS: '10001, 10002' }, {}],
    [{ GITHUB_ACTOR_ID: '10002' }, {}],
    [{ GITHUB_TRIGGERING_ACTOR: 'other[bot]' }, {}],
    [{ GITHUB_RUN_ATTEMPT: '2' }, {}],
    [{}, { comment: { ...event.comment, body: event.comment.body + '\n' } }],
    [{}, { issue: { ...event.issue, pull_request: undefined } }],
  ];
  for (const [envPatch, eventPatch] of cases) {
    assert.deepEqual(await runAdmission({ env: { ...env, ...envPatch }, event: { ...event, ...eventPatch } }, f.deps), { status: 'IGNORED' });
  }
  assert.deepEqual(f.reads, []);
  assert.equal(f.opened, 0);
});

test('edited comments, moved heads, foreign PRs and unsigned main deny before the database', async () => {
  for (const overrides of [
    { '/commits/main': { sha, commit: { verification: { verified: false } } } },
    { '/issues/comments/123': { id: 123, issue_url: issueUrl, user: bot, body: event.comment.body,
      created_at: submittedAt, updated_at: '2026-11-25T12:01:00.000Z' } },
    { '/pulls/4': { number: 4, user: bot, state: 'open',
      head: { sha: 'c'.repeat(40), repo: { full_name: repo } }, base: { ref: 'main', repo: { full_name: repo } } } },
    { '/pulls/4': { number: 4, user: { ...bot, id: 10009 }, state: 'open',
      head: { sha: headSha, repo: { full_name: repo } }, base: { ref: 'main', repo: { full_name: repo } } } },
  ]) {
    const f = fixture(overrides);
    await assert.rejects(runAdmission({ env, event }, f.deps), /ADMISSION_TARGET_FAILED/);
    assert.equal(f.opened, 0);
  }
});

test('disabled TLS verification and a conflicting immutable ledger row fail closed', async () => {
  const f = fixture();
  await assert.rejects(runAdmission({ env: { ...env, NODE_TLS_REJECT_UNAUTHORIZED: '0' }, event }, f.deps), /ADMISSION_TLS_DISABLED/);
  assert.deepEqual(f.reads, []);
  assert.equal(f.opened, 0);
  await assert.rejects(runAdmission({ env, event }, { ...f.deps,
    openStore: async () => ({ create: async mission => ({ ...mission, objective: '{}', status: 'executing' }) }),
  }), /ADMISSION_LEDGER_READBACK_INVALID/);
});

test('the central signing bot cannot submit a proposal to itself', async () => {
  const signer = { ...bot, login: 'glorifier-digital-me[bot]' };
  const f = fixture();
  const result = await runAdmission({
    env: { ...env, GITHUB_TRIGGERING_ACTOR: signer.login },
    event: { ...event, sender: signer, comment: { ...event.comment, user: signer } },
  }, f.deps);
  assert.deepEqual(result, { status: 'IGNORED' });
  assert.equal(f.opened, 0);
});
