import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyGithubToolResult } from './autopilot-evidence-verifier.ts';

test('GitHub source-readback verifier confirms repository identity through a fresh GitHub REST read', async () => {
  const result = await verifyGithubToolResult(
    'github_get_repository',
    {},
    { id: 1377237797, full_name: 'GLORIFIER7/GLORIFIER', default_branch: 'main' },
    async (input) => {
      assert.equal(String(input), 'https://api.github.com/repos/GLORIFIER7/GLORIFIER');
      return Response.json({
        id: 1377237797,
        full_name: 'GLORIFIER7/GLORIFIER',
        default_branch: 'main',
      });
    },
  );
  assert.equal(result.verified, true);
  assert.equal(result.verifierId, 'github-rest-source-readback-v1');
  assert.match(result.sourceSha256, /^[a-f0-9]{64}$/);
});

test('GitHub source-readback verifier rejects repository results that do not match the source read', async () => {
  const result = await verifyGithubToolResult(
    'github_get_repository',
    {},
    { id: 1, full_name: 'attacker/other', default_branch: 'main' },
    async () => Response.json({
      id: 1377237797,
      full_name: 'GLORIFIER7/GLORIFIER',
      default_branch: 'main',
    }),
  );
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'github-source-readback-mismatch');
});

test('GitHub source-readback verifier checks file content rather than trusting the executor artifact', async () => {
  const expected = 'safe public README content\n';
  const result = await verifyGithubToolResult(
    'github_read_file',
    { path: 'README.md', ref: 'main' },
    { path: 'README.md', ref: 'main', content: expected },
    async (input) => {
      assert.equal(String(input), 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/contents/README.md?ref=main');
      return Response.json({
        path: 'README.md',
        encoding: 'base64',
        content: btoa(expected),
      });
    },
  );
  assert.equal(result.verified, true);
});


test('GitHub source-readback verifier confirms a newly created branch from a fresh GitHub ref read', async () => {
  const result = await verifyGithubToolResult(
    'github_create_branch',
    { branch: 'autopilot/mission-123', base_ref: 'main' },
    { ref: 'refs/heads/autopilot/mission-123', sha: 'a'.repeat(40), idempotent: false },
    async (input) => {
      assert.equal(String(input), 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/git/ref/heads/autopilot/mission-123');
      return Response.json({
        ref: 'refs/heads/autopilot/mission-123',
        object: { sha: 'a'.repeat(40) },
      });
    },
  );
  assert.equal(result.verified, true);
});

test('GitHub source-readback verifier rejects file update evidence when branch content SHA differs', async () => {
  const result = await verifyGithubToolResult(
    'github_update_file',
    { branch: 'autopilot/mission-123', path: 'src/lib/fix.ts' },
    { content: { path: 'src/lib/fix.ts', sha: 'b'.repeat(40) }, commit: { sha: 'c'.repeat(40) } },
    async (input) => {
      assert.equal(String(input), 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/contents/src/lib/fix.ts?ref=autopilot%2Fmission-123');
      return Response.json({ path: 'src/lib/fix.ts', sha: 'd'.repeat(40) });
    },
  );
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'github-source-readback-mismatch');
});

test('GitHub source-readback verifier confirms a draft PR targets main and uses the expected maintenance branch', async () => {
  const result = await verifyGithubToolResult(
    'github_create_pull_request',
    { branch: 'autopilot/mission-123' },
    {
      number: 91, title: 'Autopilot repair', state: 'open', draft: true,
      url: 'https://github.com/GLORIFIER7/GLORIFIER/pull/91',
      head: { ref: 'autopilot/mission-123' }, base: { ref: 'main' },
      idempotent: false,
    },
    async (input) => {
      assert.equal(String(input), 'https://api.github.com/repos/GLORIFIER7/GLORIFIER/pulls/91');
      return Response.json({
        number: 91, title: 'Autopilot repair', state: 'open', draft: true,
        html_url: 'https://github.com/GLORIFIER7/GLORIFIER/pull/91',
        head: { ref: 'autopilot/mission-123' }, base: { ref: 'main' },
      });
    },
  );
  assert.equal(result.verified, true);
});


test('matching malformed readback cannot prove repository, PR or workflow evidence', async () => {
  const wrong = { id: 2, full_name: 'other/repo', default_branch: 'main' };
  const malformed: Array<[string, unknown]> = [
    ['github_get_repository', {}],
    ['github_get_repository', wrong],
    ['github_list_open_pull_requests', [{}]],
    ['github_list_workflow_runs', { workflow_runs: [{}] }],
  ];
  for (const [name, payload] of malformed) {
    await assert.rejects(verifyGithubToolResult(name, {}, payload, async () => Response.json(payload)));
  }
});

test('file evidence rejects wrong path, noncanonical Base64 and invalid UTF-8', async () => {
  const cases: Array<[string, string, string]> = [
    ['other.md', 'c2FmZQ==', 'safe'],
    ['README.md', '%%%%', ''],
    ['README.md', '/w==', '\uFFFD'],
  ];
  for (const [path, content, executorText] of cases) {
    await assert.rejects(verifyGithubToolResult('github_read_file', { path: 'README.md', ref: 'main' },
      { path: 'README.md', ref: 'main', content: executorText },
      async () => Response.json({ path, content, encoding: 'base64' })));
  }
});

test('valid empty collections, queued runs and exact UTF-8 file contents still verify', async () => {
  const queued = { workflow_runs: [{ id: 1, name: 'CI', head_sha: 'a'.repeat(40),
    status: 'queued', conclusion: null, updated_at: '2026-01-01T00:00:00Z' }] };
  const pr = [{ number: 9, title: 'fixture', state: 'open', updated_at: '2026-01-01T00:00:00Z',
    head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) } }];
  const valid: Array<[string, unknown]> = [['github_list_open_pull_requests', []],
    ['github_list_open_pull_requests', pr], ['github_list_workflow_runs', { workflow_runs: [] }],
    ['github_list_workflow_runs', queued]];
  for (const [name, payload] of valid) {
    assert.equal((await verifyGithubToolResult(name, {}, payload, async () => Response.json(payload))).verified, true);
  }
  for (const content of ['', '\uFEFFsafe']) {
    const result = await verifyGithubToolResult('github_read_file', { path: 'README.md', ref: 'main' },
      { path: 'README.md', ref: 'main', content }, async () => Response.json({ path: 'README.md',
        encoding: 'base64', content: Buffer.from(content).toString('base64') }));
    assert.equal(result.verified, true);
  }
});
