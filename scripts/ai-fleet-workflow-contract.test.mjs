import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const authorization = readFileSync(new URL('./ai-fleet-authorization.sh', import.meta.url), 'utf8');
const ciWorkflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const neuralCiWorkflow = readFileSync(new URL('../.github/workflows/neural-ci.yml', import.meta.url), 'utf8');
const geminiCollaboratorWorkflow = readFileSync(new URL('../.github/workflows/gemini-collaborator.yml', import.meta.url), 'utf8');
function sliceAfterMarker(source, marker) {
  const start = source.indexOf(marker);
  return start < 0 ? '' : source.slice(start);
}

const geminiPublishMarker = '\n  publish:\n';
const geminiPublish = sliceAfterMarker(geminiCollaboratorWorkflow, geminiPublishMarker);
test('Gemini collaborator declares a separate publisher job', () => {
  assert.notEqual(geminiPublish, '', 'Gemini collaborator must declare a separate publisher job');
});

test('a missing Gemini publisher marker cannot turn the final character into a valid publisher section', () => {
  assert.equal(sliceAfterMarker('jobs:\n  review:\n    steps: []\n', geminiPublishMarker), '');
});
const geminiPrReviewWorkflow = readFileSync(new URL('../.github/workflows/gemini-pr-review.yml', import.meta.url), 'utf8');

test('the retired Claude development workflow and its direct CLI runner stay removed', () => {
  for (const path of [
    '../.github/workflows/claude-development.yml',
    './run-claude-workflow.mjs',
    './run-claude-workflow.test.mjs',
  ]) {
    assert.equal(existsSync(new URL(path, import.meta.url)), false, path + ' was retired and must not return');
  }
  assert.doesNotMatch(ciWorkflow, /run-claude-workflow/);
});

test('workflows retired in the December 2026 audit and their dedicated scripts stay removed', () => {
  for (const path of [
    '../.github/workflows/continuous-improvement.yml',
    '../.github/workflows/ai-coding-fleet.yml',
    '../.github/workflows/glorifier-code-guardian.yml',
    '../.github/workflows/codex-gemini-review.yml',
    '../.github/workflows/nvidia-ci-triage.yml',
    '../.github/workflows/nvidia-assisted-maintenance-pr.yml',
    '../.github/workflows/gemini-development.yml',
    '../.github/workflows/android-capacitor-1304-verify.yml',
    '../.github/workflows/glorifier-solana-actions-bootstrap.yml',
    '../.github/workflows/build-test.yml',
    '../.github/workflows/octopus-deploy.yml',
    '../.github/workflows/databricks-api-check.yml',
    './continuous-improvement-agent.mjs',
    './code-guardian.mjs',
    './nvidia-triage-response.cjs',
  ]) {
    assert.equal(existsSync(new URL(path, import.meta.url)), false, path + ' was retired and must not return');
  }
  assert.doesNotMatch(ciWorkflow, /continuous-improvement|nvidia-triage-response|ai-fleet-publication-window-recheck/);
});

test('NEURAL CI retains ordinary PR validation and excludes restricted review events', () => {
  assert.ok(neuralCiWorkflow.includes('\n  pull_request:\n'));
  assert.ok(!neuralCiWorkflow.includes('\n  pull_request_review:\n'));
  assert.ok(!neuralCiWorkflow.includes('\n  pull_request_review_comment:\n'));
  assert.ok(neuralCiWorkflow.includes('\n  test:\n'));
  assert.ok(!neuralCiWorkflow.includes('\n  review-scope:\n'));
  assert.ok(!neuralCiWorkflow.includes('\n  ai-review-policy:\n'));

  const testJob = neuralJobSection(neuralCiWorkflow, 'test');
  assert.ok(testJob, 'NEURAL CI must include its Python validation job');
  assert.doesNotMatch(testJob, /^    if:/m,
    'ordinary pull requests must not be skipped by a job-level condition');
  assert.match(testJob, /^      - run: pytest$/m);

  const topLevelPermissions = neuralCiWorkflow.match(/^permissions:\n((?:  [a-z-]+: [a-z]+\n)+)/m)?.[1] ?? '';
  const jobPermissions = testJob.match(/^    permissions:\n((?:      [a-z-]+: [a-z]+\n)+)/m)?.[1] ?? '';
  assert.equal(topLevelPermissions.trim(), 'contents: read');
  assert.equal(jobPermissions.trim(), 'contents: read');
  assert.ok(testJob.includes('python-version: ["3.11", "3.12"]'));
  assert.ok(testJob.includes('ruff check .'));
  assert.ok(testJob.includes('uvx --no-build --from pip-audit==2.9.0 pip-audit -r /tmp/requirements.txt'));
});

test('NEURAL review diagnostics remain isolated in a default-branch advisory workflow', () => {
  const statusWorkflow = readFileSync(new URL('../.github/workflows/neural-ai-review-status.yml', import.meta.url), 'utf8');
  assert.ok(statusWorkflow.includes('schedule:'));
  assert.ok(statusWorkflow.includes('push:\n    branches: [main]'));
  assert.ok(!statusWorkflow.includes('\n  workflow_run:\n'));
  assert.ok(statusWorkflow.includes('branches: [main]'));
  assert.ok(statusWorkflow.includes('ref: main'));
  assert.ok(statusWorkflow.includes('statuses: write'));
  assert.ok(!statusWorkflow.includes('\n  pull_request:\n'));
  assert.ok(!statusWorkflow.includes('\n  pull_request_target:\n'));

  const topLevelPermissions = statusWorkflow.match(/^permissions:\n((?:  [a-z-]+: [a-z]+\n)+)/m)?.[1] ?? '';
  const jobPermissions = statusWorkflow.match(/^    permissions:\n((?:      [a-z-]+: [a-z]+\n)+)/m)?.[1] ?? '';
  assert.equal(topLevelPermissions.trim(), 'contents: read');
  const writeScopes = [...jobPermissions.matchAll(/^      ([a-z-]+): write$/gm)].map((match) => match[1]);
  assert.deepEqual(writeScopes, ['statuses']);
});

function neuralJobSection(source, name) {
  const heading = '\n  ' + name + ':\n';
  const start = source.indexOf(heading);
  if (start < 0) return '';
  const contentStart = start + heading.length;
  const remainder = source.slice(contentStart);
  let offset = 0;
  for (const line of remainder.split('\n')) {
    if (line.startsWith('  ') && !line.startsWith('    ') && line.trimEnd().endsWith(':')) {
      return remainder.slice(0, offset);
    }
    offset += line.length + 1;
  }
  return remainder;
}

function assertGeminiAuthorizationWorkflow(item) {
  const condition = item.source.match(/^    if:\s*\$\{\{([^\r\n]*?)\}\}\s*$/m)?.[1] ?? '';
  assert.match(condition, /github.event_name == 'workflow_dispatch'/);
  assert.match(condition, /github.ref == 'refs\/heads\/main'/);
  assert.ok(condition.includes(item.authorizationCondition));
  assert.match(condition, /github.actor_id == '32674233'/);
  assert.match(condition, /github.run_attempt == 1/);
  assert.doesNotMatch(condition, /schedule|pull_request_target/);
  assert.ok(item.source.includes(item.manualAuthorizationLine));
  const authorization = item.source.indexOf('glorifier_ai_maintenance_authorized');
  assert.ok(authorization >= 0 && authorization < item.source.indexOf(item.firstSensitiveStep));
  assert.ok(authorization < item.source.indexOf(item.modelStep));
  assert.match(item.source, /sudo install -d -o root -g root -m 755 \/etc\/glorifier/);
  assert.match(item.source, /GEMINI_CLI_SYSTEM_SETTINGS_PATH: \/etc\/glorifier\/gemini-system-settings\.json/);
}

test('Gemini manual PR review requires owner-initiated dispatch and trusted settings', () => {
  const workflows = [
    {
      source: geminiPrReviewWorkflow,
      firstSensitiveStep: 'name: Validate explicitly selected pull request',
      modelStep: 'name: Run Gemini free-tier advisory review',
      authorizationCondition: "vars.GLORIFIER_GEMINI_FREE_TIER_CONFIRMED == 'true'",
      manualAuthorizationLine: 'FREE_TIER_CONFIRMED: ${{ vars.GLORIFIER_GEMINI_FREE_TIER_CONFIRMED }}',
    },
  ];
  for (const workflow of workflows) assertGeminiAuthorizationWorkflow(workflow);
});

test('Gemini write-capable publisher pins every action to an immutable commit SHA', () => {
  const actionRefs = geminiPublish
    .split(String.fromCharCode(10))
    .filter((line) => line.trimStart().startsWith('uses:'))
    .map((line) => line.trim().slice('uses:'.length).trim().split(' ')[0]);
  assert.equal(actionRefs.length, 3, 'Gemini publisher should use only its three reviewed GitHub actions');
  for (const actionRef of actionRefs) {
    assert.ok(/@[0-9a-f]{40}$/.test(actionRef),
      'Gemini write-capable publisher actions must use immutable 40-character commit SHAs: ' + actionRef);
  }
  assert.ok(geminiPublish.includes('uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0'));
});

test('Gemini engineering collaborator uses the owner-confirmed free-tier API through Antigravity headless mode', () => {
  assert.ok(geminiCollaboratorWorkflow.includes('  schedule:'));
  assert.ok(geminiCollaboratorWorkflow.includes('- cron:'));
  assert.ok(geminiCollaboratorWorkflow.includes('run_free_tier_gemini:'));
  assert.ok(geminiCollaboratorWorkflow.includes("github.event_name == 'schedule'"));
  assert.ok(geminiCollaboratorWorkflow.includes('inputs.run_free_tier_gemini == true'));
  assert.ok(geminiCollaboratorWorkflow.includes('glorifier_gemini_free_tier_authorized'));
  assert.ok(geminiCollaboratorWorkflow.includes('FREE_TIER_CONFIRMED: ${{ vars.GLORIFIER_GEMINI_FREE_TIER_CONFIRMED }}'));
  assert.ok(geminiCollaboratorWorkflow.includes('"modelProvider": "gemini"'));
  assert.ok(geminiCollaboratorWorkflow.includes('"agentMode": "accept-edits"'));
  const deniedRules = [
    'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)',
    'read_file(.github/)', 'read_file(.env)', 'read_file(.env.local)',
    'read_file(.env.production)', 'read_file(.dev.vars)', 'read_file(.npmrc)',
    'read_file(.wrangler/)', 'read_file(secrets/)', 'read_file(credentials/)',
    'read_file(signing/)', 'read_file(.ssh/)', 'read_file(.aws/)',
    'read_file(private/)', 'read_file(certs/)', 'read_file(keys/)',
    'read_file(package.json)', 'read_file(package-lock.json)',
    'read_file(npm-shrinkwrap.json)', 'read_file(wrangler.toml)',
    'read_file(vercel.json)', 'read_file(railway.toml)', 'read_file(Dockerfile)',
    'read_file(.git/)', 'write_file(.github/)', 'write_file(GEMINI.md)',
    'write_file(AGENTS.md)', 'write_file(package.json)',
    'write_file(package-lock.json)', 'write_file(npm-shrinkwrap.json)',
    'write_file(.npmrc)', 'write_file(.env)', 'write_file(.env.local)',
    'write_file(.env.production)', 'write_file(.dev.vars)',
    'write_file(.wrangler/)', 'write_file(secrets/)',
    'write_file(credentials/)', 'write_file(signing/)', 'write_file(.ssh/)',
    'write_file(.aws/)', 'write_file(private/)', 'write_file(certs/)',
    'write_file(keys/)', 'write_file(wrangler.toml)', 'write_file(vercel.json)',
    'write_file(railway.toml)', 'write_file(Dockerfile)', 'write_file(.git/)',
  ];
  for (const denied of deniedRules) {
    assert.ok(geminiCollaboratorWorkflow.includes('"' + denied + '"'), 'missing Antigravity deny rule: ' + denied);
  }
  assert.match(geminiCollaboratorWorkflow, /repository_read_rule = f"read_file\(\{repository_root\}\)"/);
  assert.ok(geminiCollaboratorWorkflow.includes('denied.append(repository_read_rule)'));
  assert.ok(geminiCollaboratorWorkflow.includes('AGY_MODEL: gemini-3.8-flash'));
  assert.ok(geminiCollaboratorWorkflow.includes('AGY_EFFORT: medium'));
  assert.ok(geminiCollaboratorWorkflow.includes('agy -p "$GEMINI_PROMPT" --model "$AGY_MODEL" --effort "$AGY_EFFORT"'));
  assert.ok(geminiCollaboratorWorkflow.includes('--mode accept-edits'));
  assert.ok(geminiCollaboratorWorkflow.includes('--output-format json'));
  assert.ok(geminiCollaboratorWorkflow.includes('--print-timeout 35m'));
  assert.ok(geminiCollaboratorWorkflow.includes('status = payload.get("status")'));
  assert.ok(geminiCollaboratorWorkflow.includes('if status != "SUCCESS":'));
  assert.ok(geminiCollaboratorWorkflow.includes('CLI_VERSION="1.5.9"'));
  assert.ok(geminiCollaboratorWorkflow.includes('agy_cli_linux_x64.tar.gz'));
  assert.ok(geminiCollaboratorWorkflow.includes('releases/download/$CLI_VERSION/$ASSET'));
  assert.ok(geminiCollaboratorWorkflow.includes('api.github.com/repos/google-antigravity/antigravity-cli/releases/tags/$CLI_VERSION'));
  assert.ok(geminiCollaboratorWorkflow.includes('get("digest")'));
  assert.ok(geminiCollaboratorWorkflow.includes('EXPECTED_SHA256="8b1f5e56779f2434a0af36f1b715a8392a084de550f8c68bc79821f95fabf3fa"'));
  assert.ok(geminiCollaboratorWorkflow.includes('digest != "sha256:" + expected_sha256'));
  assert.ok(geminiCollaboratorWorkflow.includes('PUBLISHED_DIGEST" != "sha256:$EXPECTED_SHA256'));
  assert.ok(geminiCollaboratorWorkflow.includes('sha256sum --check --strict'));
  assert.ok(geminiCollaboratorWorkflow.includes('grep -Eiwq'));
  assert.ok(geminiCollaboratorWorkflow.includes(String.raw`\b(?:429|503|RESOURCE_EXHAUSTED|UNAVAILABLE)\b`));
  assert.ok(geminiCollaboratorWorkflow.includes('last 40 lines; API key redacted'));
  assert.ok(geminiCollaboratorWorkflow.includes('env HOME="$VERSION_HOME"'));
  assert.ok(geminiCollaboratorWorkflow.includes('tar -xzf "$ARCHIVE" -C "$INSTALL_DIR" antigravity'));
  assert.ok(geminiCollaboratorWorkflow.includes('never retry on a paid tier, change models, or switch providers'));
  assert.ok(geminiCollaboratorWorkflow.includes('bash scripts/ai-fleet-authorization.test.sh'));
  assert.ok(geminiCollaboratorWorkflow.includes('node --test scripts/ai-fleet-workflow-contract.test.mjs'));
  assert.ok(geminiCollaboratorWorkflow.includes('npm run lint'));
  assert.ok(geminiCollaboratorWorkflow.includes('npm run build'));
  assert.ok(geminiCollaboratorWorkflow.includes('gh pr create --draft'));
  assert.ok(geminiCollaboratorWorkflow.includes('Avoid duplicate open Gemini engineering proposals'));
  assert.ok(geminiCollaboratorWorkflow.includes('pull-requests: read'));
  assert.ok(geminiCollaboratorWorkflow.includes('headRefName | startswith("ai/gemini/")'));
  assert.equal(geminiCollaboratorWorkflow.includes('@google/gemini-cli'), false);
  assert.equal(geminiCollaboratorWorkflow.includes('GEMINI_CLI_SYSTEM_SETTINGS_PATH'), false);
  assert.equal(geminiCollaboratorWorkflow.includes('bash scripts/run-gemini-collaboration.sh'), false);
  assert.equal(geminiCollaboratorWorkflow.includes('--approval-mode auto_edit'), false);
  assert.doesNotMatch(geminiCollaboratorWorkflow, /allow_paid_inference|MANUAL_PAID_INFERENCE_AUTHORIZATION|OPENAI_API_KEY|NVIDIA_API_KEY|GITHUB_REF:/);
  assert.doesNotMatch(geminiCollaboratorWorkflow, /gh pr merge|enable-pull-request-auto-merge|--auto/);
});
test('Gemini free-tier authorization helper allows only scheduled main and explicitly opted-in owner runs', () => {
  assert.ok(authorization.includes('glorifier_gemini_free_tier_authorized'));
  assert.ok(authorization.includes('free_tier_confirmed'));
  assert.ok(authorization.includes('refs/heads/main'));
  assert.ok(authorization.includes('event_name'));
  assert.ok(authorization.includes('actor_id'));
  assert.ok(authorization.includes('run_attempt'));
});

test('Gemini PR review requires an explicit main-target PR number after owner authorization', () => {
  assert.match(
    geminiPrReviewWorkflow,
    /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+pr_number:\s*\n\s+description:.*\n\s+required: true\n\s+type: number/,
  );
  assert.match(geminiPrReviewWorkflow, /vars\.GLORIFIER_GEMINI_FREE_TIER_CONFIRMED == 'true'/);
  assert.match(geminiPrReviewWorkflow, /FREE_TIER_CONFIRMED: \$\{\{ vars\.GLORIFIER_GEMINI_FREE_TIER_CONFIRMED \}\}/);
  assert.match(geminiPrReviewWorkflow, /GEMINI_MODEL: gemini-3\.8-flash/);
  assert.match(geminiPrReviewWorkflow, /@google\/gemini-cli@0\.68\.0/);
  assert.match(geminiPrReviewWorkflow, /--approval-mode plan/);
  assert.doesNotMatch(geminiPrReviewWorkflow, /run-gemini-cli|--yolo/);
  assert.match(geminiPrReviewWorkflow, /fail without switching models, providers, or billing tiers/);
  assert.doesNotMatch(geminiPrReviewWorkflow, /GLORIFIER_GEMINI_PAID_INFERENCE_AUTHORIZED/);
  assert.doesNotMatch(geminiPrReviewWorkflow, /gh pr list --state open --base main --limit 1/);
  assert.match(geminiPrReviewWorkflow, /PR_NUMBER: \$\{\{ inputs\.pr_number \}\}/);
  assert.match(geminiPrReviewWorkflow, /PR_NUMBER: \$\{\{ steps\.resolve-pr\.outputs\.number \}\}/);
  assert.match(geminiPrReviewWorkflow, /STATE.*open/);
  assert.match(geminiPrReviewWorkflow, /BASE_REF.*main/);
  assert.doesNotMatch(geminiPrReviewWorkflow, /inputs\.allow_paid_inference/);
  assert.doesNotMatch(geminiPrReviewWorkflow, /pull_request_target:/);
  assert.equal((geminiPrReviewWorkflow.match(/^  workflow_dispatch:/gm) || []).length, 1,
    'Gemini PR review must declare workflow_dispatch exactly once');
  assert.deepEqual(geminiPrReviewWorkflow.split(String.fromCharCode(10)).slice(0, 3), [
    'name: GLORIFIER Gemini PR Review',
    'on:',
    '  workflow_dispatch:',
  ]);
  assert.equal(geminiPrReviewWorkflow.includes('pull_request_target:'), false);
});


test('Gemini diff retrieval, summary validation, and publication target the same resolved pull request', () => {
  const diffStart = geminiPrReviewWorkflow.indexOf('      - name: Retrieve pull request diff as untrusted data');
  const reviewStart = geminiPrReviewWorkflow.indexOf('      - name: Require a non-empty Gemini review');
  const publishStart = geminiPrReviewWorkflow.indexOf('\n  publish-review:\n');
  assert.ok(diffStart >= 0 && reviewStart > diffStart && publishStart > reviewStart,
    'expected diff retrieval, review validation, and publication steps in order');
  const diffStep = geminiPrReviewWorkflow.slice(diffStart, geminiPrReviewWorkflow.indexOf('\n      - name:', diffStart + 1));
  const reviewStep = geminiPrReviewWorkflow.slice(reviewStart, publishStart);
  const publisher = geminiPrReviewWorkflow.slice(publishStart);
  assert.ok(diffStep.includes('PR_NUMBER: ${{ steps.resolve-pr.outputs.number }}'),
    'diff retrieval must use the resolved PR number');
  assert.ok(reviewStep.includes('PR_NUMBER: ${{ steps.resolve-pr.outputs.number }}'),
    'non-empty review validation must use the same resolved PR number');
  assert.ok(publisher.includes('PR_NUMBER: ${{ needs.gemini-review.outputs.pr_number }}'),
    'publication must use the validated job output rather than another PR source');
});


test('GLORIFIER CI runs static Linux host-agent and interoperability contract suites', () => {
  assert.match(ciWorkflow, /run: npm run test:linux-host-agent-contract/);
  assert.match(ciWorkflow, /run: npm run test:interoperability-protocol-boundaries/);
  assert.match(ciWorkflow, /run: npm run test:interoperability-evidence-policy/);
  assert.match(ciWorkflow, /run: npm run test:interoperability-registry/);
  assert.match(ciWorkflow, /run: npm run test:polyglot-sdk-inventory/);
  assert.match(ciWorkflow, /run: npm run validate:interoperability-registry/);
  assert.match(ciWorkflow, /run: npm run validate:polyglot-sdk-inventory/);
});




test('NEURAL dependency audit scans the hash-pinned exported lock set', () => {
  const testJob = neuralJobSection(neuralCiWorkflow, 'test');
  assert.ok(testJob, 'NEURAL CI must include its Python validation job');
  assert.match(testJob, /uv export --locked --extra dev --extra neon --no-emit-project --format requirements-txt --output-file \/tmp\/requirements\.txt/);
  assert.match(testJob, /uvx --no-build --from pip-audit==2\.9\.0 pip-audit -r \/tmp\/requirements\.txt/);
  assert.doesNotMatch(testJob, /^\s+pip-audit\s*$/m,
    'the audit must not inspect the installed editable glorifier-neural project itself');
});

test('Gemini collaborator pins Antigravity CLI and independently verifies its archive digest before extraction', () => {
  const download = 'DOWNLOAD_URL="https://github.com/google-antigravity/antigravity-cli/releases/download/$CLI_VERSION/$ASSET"';
  const verify = 'sha256sum --check --strict';
  const extract = 'tar -xzf "$ARCHIVE" -C "$INSTALL_DIR" antigravity';
  assert.ok(geminiCollaboratorWorkflow.includes('CLI_VERSION="1.5.9"'));
  assert.ok(geminiCollaboratorWorkflow.includes('ASSET="agy_cli_linux_x64.tar.gz"'));
  assert.ok(geminiCollaboratorWorkflow.includes('EXPECTED_SHA256="8b1f5e56779f2434a0af36f1b715a8392a084de550f8c68bc79821f95fabf3fa"'));
  assert.ok(geminiCollaboratorWorkflow.includes('api.github.com/repos/google-antigravity/antigravity-cli/releases/tags/$CLI_VERSION'));
  assert.ok(geminiCollaboratorWorkflow.includes(download));
  assert.ok(geminiCollaboratorWorkflow.includes('assets[0].get("digest")'));
  assert.ok(geminiCollaboratorWorkflow.includes('digest != "sha256:" + expected_sha256'));
  assert.ok(geminiCollaboratorWorkflow.includes('printf \'%s  %s\\n\' "$EXPECTED_SHA256" "$ARCHIVE" | sha256sum --check --strict'));
  assert.ok(geminiCollaboratorWorkflow.includes(extract));
  assert.ok(geminiCollaboratorWorkflow.indexOf(verify) < geminiCollaboratorWorkflow.indexOf(extract),
    'archive integrity must be checked before extraction');
  assert.ok(geminiCollaboratorWorkflow.includes('grep -Eq'));
  assert.ok(geminiCollaboratorWorkflow.includes('grep -Eq "(^|[^0-9.])${CLI_VERSION//./\\\\.}([^0-9.]|$)"'));
  assert.ok(geminiCollaboratorWorkflow.includes('grep -Eiwq'));
  assert.ok(geminiCollaboratorWorkflow.includes('\\b(?:429|503|RESOURCE_EXHAUSTED|UNAVAILABLE)\\b'));
  assert.ok(geminiCollaboratorWorkflow.includes('last 40 lines; API key redacted'));
  assert.ok(geminiCollaboratorWorkflow.includes('env HOME="$VERSION_HOME"'));
});

test('Gemini collaborator reads Antigravity release metadata with the step-scoped job token only', () => {
  const start = geminiCollaboratorWorkflow.indexOf('      - name: Install pinned Antigravity CLI and verify release digest');
  const end = geminiCollaboratorWorkflow.indexOf('      - name: Prepare filtered Antigravity workspace');
  assert.ok(start > 0 && end > start, 'install step must precede workspace preparation');
  const installStep = geminiCollaboratorWorkflow.slice(start, end);
  assert.match(installStep, /^ {10}RELEASE_API_TOKEN: \$\{\{ github\.token \}\}$/m,
    'anonymous api.github.com reads hit shared runner IP limits; authenticate with the read-only job token');
  assert.equal((geminiCollaboratorWorkflow.match(/RELEASE_API_TOKEN: /g) ?? []).length, 1,
    'the release token must be scoped to the install step only');
  assert.doesNotMatch(installStep, /secrets\./, 'release metadata lookup must not use a repository secret');
  const metadataStart = installStep.indexOf('printf \'Authorization: Bearer %s\\n\' "$RELEASE_API_TOKEN" |');
  const metadataEnd = installStep.indexOf('"$RELEASE_URL" --output "$API_JSON"');
  assert.ok(metadataStart > 0 && metadataEnd > metadataStart, 'token must be piped into the metadata request');
  const metadataRequest = installStep.slice(metadataStart, metadataEnd);
  assert.match(metadataRequest, /-H @-/, 'token header must come from stdin, not the process arguments');
  assert.doesNotMatch(metadataRequest, /--location/, 'the authenticated request must not follow redirects');
  assert.match(metadataRequest, /--retry 3 --retry-delay 5 --retry-all-errors/,
    'GitHub signals secondary rate limits with HTTP 403, which curl only retries with --retry-all-errors');
  const unset = installStep.indexOf('unset RELEASE_API_TOKEN');
  assert.ok(unset > metadataEnd, 'token must be cleared after the metadata read');
  assert.ok(unset < installStep.indexOf('"$DOWNLOAD_URL" --output "$ARCHIVE"'),
    'token must be cleared before the archive download');
  assert.equal((installStep.match(/RELEASE_API_TOKEN/g) ?? []).length, 3);
});
test('NEURAL dependency audit covers both development and production Neon extras', () => {
  const testJob = neuralJobSection(neuralCiWorkflow, 'test');
  const exportStep = testJob.match(/uv export[^\n]+/);
  assert.ok(exportStep, 'NEURAL CI must export the locked dependency set');
  assert.match(exportStep[0], /--extra dev/);
  assert.match(exportStep[0], /--extra neon/,
    'the audit dependency set must include Psycopg and production-only Neon dependencies');
  assert.match(testJob, /uvx --no-build --from pip-audit==2\.9\.0 pip-audit -r \/tmp\/requirements\.txt/);
});

test('Gemini manual PR review retains its separately pinned Gemini CLI dependency', () => {
  const version = geminiPrReviewWorkflow.match(/@google\/gemini-cli@(\d+\.\d+\.\d+)/)?.[1];
  assert.equal(version, '0.68.0');
  assert.match(version ?? '', /^\d+\.\d+\.\d+$/);
});


test('bot auto-approval requires human review for agent security and Digital Me files', () => {
  const botGate = readFileSync(new URL('../.github/workflows/bot-review-auto-approval.yml', import.meta.url), 'utf8');
  const source = botGate.split('const highRisk = /')[1]?.split('/i;')[0];
  assert.ok(source, 'the bot approval gate must explicitly declare sensitive paths');
  const highRisk = new RegExp(source, 'i');

  for (const file of [
    '.github/workflows/bot-review-auto-approval.yml',
    '.github/CODEOWNERS',
    'CODEOWNERS',
    '.claude/hooks/agent-policy.mjs',
    '.claude/settings.json',
    '.opencode/agents/qa-verifier.md',
    '.opencode/agents/security-reviewer.md',
    'digital-me/src/operator.mjs',
    'digital-me/test/operator.test.mjs',
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
    'AGENT_RUNTIME.md',
    'opencode.json',
  ]) {
    assert.equal(highRisk.test(file), true, file + ' must not be bot-auto-approved');
  }

  for (const file of ['README.md', 'src/components/Widget.tsx', 'docs/tutorials/index.md']) {
    assert.equal(highRisk.test(file), false, file + ' should not be classified as sensitive');
  }

  assert.match(botGate, /pr\.user\?\.login === owner/, 'owner-authored PRs require independent human review');
  assert.match(botGate, /sensitive paths require human review/, 'sensitive path matches must deny auto-approval');
});
