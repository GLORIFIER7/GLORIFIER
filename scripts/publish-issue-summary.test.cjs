const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { buildIssueSummary } = require('./publish-issue-summary.cjs');

const validFallbackInput = {
  inferenceOutcome: 'failure',
  response: '',
  issueNumber: '616',
  serverUrl: 'https://github.com',
  repository: 'GLORIFIER7/GLORIFIER',
};

test('publishes AI output only when inference succeeds with non-empty content', () => {
  assert.equal(
    buildIssueSummary({
      ...validFallbackInput,
      inferenceOutcome: 'success',
      response: 'Objective and blockers.',
    }),
    '## AI-generated issue summary (review before reuse)\n\nObjective and blockers.\n',
  );
});

test('publishes a deterministic issue link when inference fails', () => {
  const markdown = buildIssueSummary(validFallbackInput);
  assert.match(markdown, /^## Issue summary unavailable\n\n/);
  assert.match(markdown, /\[#616\]\(https:\/\/github\.com\/GLORIFIER7\/GLORIFIER\/issues\/616\)/);
  assert.doesNotMatch(markdown, /copied secret|private payload/i);
});

test('publishes the deterministic fallback for a successful but empty response', () => {
  const markdown = buildIssueSummary({
    ...validFallbackInput,
    inferenceOutcome: 'success',
    response: '  \n  ',
  });
  assert.match(markdown, /^## Issue summary unavailable\n\n/);
});

test('the run fails when no model answered, and still links the issue', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'issue-summary-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const runs = [['success', 'Objective.', 0, /Objective\./], ['failure', '', 1, /\/issues\/616\)/], ['success', ' \n ', 1, /\/issues\/616\)/]];
  runs.forEach(([outcome, response, status, published], index) => {
    const summary = join(folder, `${index}.md`);
    const result = spawnSync(process.execPath, [require.resolve('./publish-issue-summary.cjs')], {
      encoding: 'utf8',
      env: {
        GITHUB_STEP_SUMMARY: summary, INFERENCE_OUTCOME: outcome, INFERENCE_RESPONSE: response,
        ISSUE_NUMBER: '616', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'GLORIFIER7/GLORIFIER',
      },
    });
    assert.equal(result.status, status);
    assert.equal(/^::error::.*did not answer/.test(result.stderr), status === 1);
    assert.match(readFileSync(summary, 'utf8'), published);
  });
});

test('rejects a zero, empty, or non-numeric issue number before constructing a link', () => {
  for (const issueNumber of ['', '0', '12x', '2/3', null]) {
    assert.throws(
      () => buildIssueSummary({ ...validFallbackInput, issueNumber }),
      /valid positive integer issue number/,
    );
  }
});

test('rejects malformed repository paths but accepts dot and underscore names', () => {
  for (const repository of ['owner/repo/issues/1', 'owner/..', '../repository']) {
    assert.throws(
      () => buildIssueSummary({ ...validFallbackInput, repository }),
      /valid GitHub repository identifier/,
    );
  }
  for (const repository of ['owner/.github', 'owner/_config']) {
    assert.ok(
      buildIssueSummary({ ...validFallbackInput, repository }).includes(`/${repository}/issues/616`),
    );
  }
});

test('rejects unsafe server URLs', () => {
  assert.throws(
    () => buildIssueSummary({ ...validFallbackInput, serverUrl: 'javascript:alert(1)' }),
    /HTTPS GitHub server URL/,
  );
});
