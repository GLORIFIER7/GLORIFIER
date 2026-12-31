import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import '../digital-me/test/coding-repair-workflow.test.mjs';
// Runs in CI's governance step: the full Digital Me suite and the publisher's embedded test.
import './digital-me-suite.test.mjs';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const [systemHealth, infrastructureHealth, geminiReview, ci, dockerImage, solanaReconcile, globalCollaboration, mediatorExpansion, globalResolution, codeql] = await Promise.all([
  read('../.github/workflows/system-health-guardian.yml'),
  read('../.github/workflows/infrastructure-health.yml'),
  read('../.github/workflows/gemini-pr-review.yml'),
  read('../.github/workflows/ci.yml'),
  read('../.github/workflows/docker-image.yml'),
  read('../.github/workflows/glorifier-solana-devnet-reconcile.yml'),
  read('../.github/workflows/global-collaboration.yml'),
  read('../.github/workflows/mediator-expansion.yml'),
  read('../.github/workflows/global-resolution.yml'),
  read('../.github/workflows/codeql.yml'),
]);
function sliceBetweenMarkers(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start,
    'expected ordered workflow markers: ' + startMarker + ' -> ' + endMarker);
  return source.slice(start, end);
}

function extractStepEnv(source, stepName) {
  const startMarker = '      - name: ' + stepName;
  const start = source.indexOf(startMarker);
  if (start < 0) return null;

  // Every YAML step is a sibling, including unnamed steps that begin with "- uses:".
  const end = source.indexOf('\n      - ', start + startMarker.length);
  const step = source.slice(start, end < 0 ? undefined : end);
  const lines = step.split('\n');
  const envIndex = lines.findIndex((line) => line === '        env:');
  if (envIndex < 0) return null;

  const envLines = [];
  for (const line of lines.slice(envIndex + 1)) {
    if (line.trim() && !line.startsWith('          ')) break;
    envLines.push(line);
  }
  return envLines.join('\n');
}

test('workflow slice helper fails closed when a required marker is missing', () => {
  assert.throws(
    () => sliceBetweenMarkers(
      '      - id: guardian\\n      - run: test\\n',
      '      - id: guardian',
      '      - name: Report paid-inference authorization state',
    ),
    /expected ordered workflow markers/,
  );
});

test('rapid health keeps five-minute liveness/auth coverage with hourly exact-count readiness', () => {
  assert.match(systemHealth, /cron:\s*"17 \* \* \* \*"/);
  const schedules = [...infrastructureHealth.matchAll(/^    - cron: "([^"\n]+)"$/gm)].map((match) => match[1]);
  assert.deepEqual(schedules, ['5-55/5 * * * *', '0 * * * *']);
  assert.match(infrastructureHealth, /^  workflow_dispatch:/m);
  const liveness = sliceBetweenMarkers(infrastructureHealth, '      - name: Check Cloudflare Worker liveness', '      - name: Check Worker, assets, and Neon Hyperdrive operational readiness');
  assert.match(liveness, /^        if: \$\{\{ !cancelled\(\) \}\}$/m);
  const runtime = sliceBetweenMarkers(infrastructureHealth, '      - name: Check Worker, assets, and Neon Hyperdrive operational readiness', '      - name: Check unauthenticated access');
  assert.ok(runtime.includes("if: ${{ !cancelled() && (github.event_name == 'workflow_dispatch' || github.event.schedule == '0 * * * *') }}"));
  assert.match(runtime, /test "\$status" = "200"/);
  assert.match(runtime, /data\.checks\?\.database\?\.ok !== true/);
  assert.doesNotMatch(runtime, /continue-on-error:/);
  const auth = sliceBetweenMarkers(infrastructureHealth, '      - name: Check unauthenticated access', '      - name: Check configured application health endpoint');
  assert.match(auth, /^        if: \$\{\{ !cancelled\(\) \}\}$/m);
  assert.match(auth, /401\)/);
  const guardianRuntime = sliceBetweenMarkers(systemHealth, '      - name: Verify Cloudflare Worker and Neon Hyperdrive runtime state', '      - name: Enforce diagnostic-only remediation boundary');
  assert.doesNotMatch(guardianRuntime, /^        if:/m);
  assert.match(guardianRuntime, /body\?\.checks\?\.database\?\.ok !== true/);
  const notice = sliceBetweenMarkers(infrastructureHealth, '      - name: Report optional application endpoint is not configured', '      - name: Open recovery issue on failure');
  assert.doesNotMatch(notice, /Neon Hyperdrive operational readiness were verified/);
  assert.match(notice, /Runtime readiness was not probed on this rapid run/);
  assert.doesNotMatch(infrastructureHealth, /^concurrency:/m);
  assert.match(infrastructureHealth, /group: glorifier-infrastructure-health-\$\{\{ github.event.schedule == '5-55\/5 \* \* \* \*' && 'rapid' \|\| 'full' \}\}/);
  assert.match(infrastructureHealth, /cancel-in-progress: \$\{\{ github.event.schedule == '5-55\/5 \* \* \* \*' \}\}/);
  const configured = sliceBetweenMarkers(infrastructureHealth, '      - name: Check configured application health endpoint', '      - name: Report optional application endpoint is not configured');
  assert.ok(configured.includes("if: ${{ !cancelled() && env.GLORIFIER_HEALTH_URL != '' }}"));
  assert.ok(notice.includes("if: ${{ !cancelled() && env.GLORIFIER_HEALTH_URL == '' }}"));
  assert.ok(notice.includes("if: ${{ !cancelled() && github.event_name == 'schedule'"));
  const recovery = infrastructureHealth.slice(infrastructureHealth.indexOf('  recovery:\n'));
  assert.ok(recovery.startsWith('  recovery:\n'));
  assert.match(recovery, /^    needs: health$/m);
  assert.ok(recovery.includes("if: ${{ !cancelled() && needs.health.result == 'failure' }}"));
  assert.match(recovery, /^      group: glorifier-infrastructure-health-recovery$/m);
  assert.match(recovery, /^      cancel-in-progress: false$/m);
  assert.match(recovery, /^      - name: Open recovery issue on failure$/m);
  assert.match(recovery, /set -euo pipefail/);
  assert.match(recovery, /gh api --paginate/);
  assert.doesNotMatch(recovery, /gh issue list.*--search/);
  assert.match(recovery, /select\(\.pull_request == null and \.title == "Infrastructure health failure"\)/);
  assert.doesNotMatch(infrastructureHealth, /continue-on-error:/);
});

test('Gemini PR review is manual-only and retains its owner and free-tier gate', () => {
  const events = geminiReview.match(/^on:\n([\s\S]*?)^permissions:/m)?.[1] ?? '';
  assert.match(events, /workflow_dispatch:/);
  assert.doesNotMatch(events, /pull_request/);
  assert.match(geminiReview, /github\.event_name == 'workflow_dispatch'/);
  assert.match(geminiReview, /vars\.GLORIFIER_GEMINI_FREE_TIER_CONFIRMED == 'true'/);
  assert.ok(geminiReview.includes("github.ref == 'refs/heads/main'"));
  assert.doesNotMatch(geminiReview, /GLORIFIER_GEMINI_PAID_INFERENCE_AUTHORIZED/);
  assert.match(geminiReview, /github\.actor_id == '32674233'/);
  assert.match(geminiReview, /github\.run_attempt == 1/);
});

test('Docker publication and Solana reconciliation workflow_run listeners are limited to main', () => {
  assert.match(
    dockerImage,
    /workflow_run:\s*\n\s+workflows: \["GLORIFIER CI"\]\s*\n\s+types: \[completed\]\s*\n\s+branches: \[main\]/,
  );
  assert.match(
    solanaReconcile,
    /workflow_run:\s*\n\s+workflows:\s*\n\s+- "GLORIFIER Solana Devnet Deployment"\s*\n\s+types:\s*\n\s+- completed\s*\n\s+branches:\s*\n\s+- main/,
  );
});

test('GitHub Actions governance tests are required by GLORIFIER CI', () => {
  assert.match(ci, /node --test scripts\/github-actions-governance\.test\.mjs/);
});

test('A2A machine authentication tests are mandatory after the Express endpoint tests', () => {
  const build = sliceBetweenMarkers(ci, '\n  build:\n', '\n  agent-state-postgres-integration:\n');
  const steps = build.split(/\n {6}- /);
  const expressIndex = steps.findIndex((step) => step.startsWith('name: A2A 1.0 Express endpoint tests\n'));
  assert.ok(expressIndex >= 0, 'the Express endpoint test step must exist');
  assert.equal(
    steps[expressIndex + 1]?.trimEnd(),
    'name: A2A machine authentication regression tests\n        run: npm run test:a2a-machine-auth',
    'the next CI step must run the machine authentication suite without any overrides',
  );
});


test('CodeQL PR checkout uses the native test-merge commit without retaining credentials', () => {
  const checkout = codeql.split('      - name: Checkout\n')[1]?.split('      - name: Initialize CodeQL')[0] ?? '';
  assert.match(checkout, /persist-credentials:\s*false/);
  assert.doesNotMatch(checkout, /^\s*ref:/m, 'a PR head override skips the test merge');
});

test('CodeQL analysis and legacy SARIF upload share the native tested merge identity', () => {
  const analyze = codeql.split('      - name: Analyze\n')[1]?.split('      # GitHub still has a pre-matrix')[0] ?? '';
  assert.doesNotMatch(analyze, /^\s*(ref|sha):/m, 'the CodeQL action should use the native GitHub ref and SHA');
  const upload = codeql.split('      - name: Upload legacy CodeQL configuration')[1]?.split('      # Read-only inspection.')[0] ?? '';
  assert.match(upload, /ref: \$\{\{ github\.ref \}\}/);
  assert.match(upload, /sha: \$\{\{ github\.sha \}\}/);
});

test('live PostgreSQL maintenance workflows explicitly enable verified production TLS', () => {
  const cases = [
    ['global collaboration', globalCollaboration, 'Run global collaboration and resolution cycle'],
    ['mediator expansion', mediatorExpansion, 'Refresh mediator registry snapshot'],
    ['global resolution', globalResolution, 'Discover and queue global resolution candidates'],
  ];

  for (const [label, workflow, stepName] of cases) {
    const env = extractStepEnv(workflow, stepName);
    assert.ok(env !== null, label + ' task step must define its own env block');
    assert.match(
      env,
      /^          DATABASE_URL:\s*\$\{\{\s*secrets\.DATABASE_URL\s*\}\}\s*$/m,
      label + ' must use the repository DATABASE_URL secret in its own env block',
    );
    assert.match(
      env,
      /^          NODE_ENV:\s*production\s*$/m,
      label + ' must set NODE_ENV to the exact production value in its own env block',
    );
  }
});

test('PostgreSQL TLS assertions reject sibling-step and non-exact production decoys', () => {
  const siblingStepDecoy = [
    '      - name: database task',
    '        run: ./run-database-task.sh',
    '        env:',
    '          NODE_ENV: staging',
    '      - uses: actions/setup-node@v7',
    '        env:',
    '          NODE_ENV: production',
  ].join('\n');
  const siblingEnv = extractStepEnv(siblingStepDecoy, 'database task');
  assert.ok(siblingEnv !== null);
  assert.doesNotMatch(siblingEnv, /^          NODE_ENV:\s*production\s*$/m);

  const nonExactProduction = [
    '      - name: database task',
    '        run: ./run-database-task.sh',
    '        env:',
    '          NODE_ENV: production-debug',
  ].join('\n');
  const debugEnv = extractStepEnv(nonExactProduction, 'database task');
  assert.ok(debugEnv !== null);
  assert.doesNotMatch(debugEnv, /^          NODE_ENV:\s*production\s*$/m);
});

test('main branch protection has one always-present aggregate CI check', () => {
  const requiredCi = ci.split('\n  required-ci:\n')[1] ?? '';
  assert.ok(requiredCi, 'CI workflow must publish a required-ci job');
  assert.ok(requiredCi.includes('    name: Required CI'));
  assert.ok(requiredCi.includes('    if: ${{ always() }}'));
  assert.ok(requiredCi.includes([
    '      - build',
    '      - agent-state-postgres-integration',
    '      - supabase-default-privileges-integration',
  ].join('\n')));
  assert.ok(requiredCi.includes('BUILD_RESULT: ${{ needs.build.result }}'));
  assert.ok(requiredCi.includes('AGENT_STATE_POSTGRES_RESULT: ${{ needs.agent-state-postgres-integration.result }}'));
  assert.ok(requiredCi.includes('SUPABASE_DEFAULT_PRIVILEGES_RESULT: ${{ needs.supabase-default-privileges-integration.result }}'));
  assert.ok(requiredCi.includes('[[ "$BUILD_RESULT" == "success" ]]'));
  assert.ok(requiredCi.includes('[[ "$AGENT_STATE_POSTGRES_RESULT" == "success" ]]'));
  assert.ok(requiredCi.includes('[[ "$SUPABASE_DEFAULT_PRIVILEGES_RESULT" == "success" ]]'));
});

test('CodeQL retains the legacy main scan configuration with genuine analyzed SARIF', () => {
  const generate = sliceBetweenMarkers(codeql, '      - name: Rebuild legacy CodeQL category from analyzed SARIF', '      - name: Upload legacy CodeQL configuration');
  assert.match(generate, /matrix\.language == 'javascript-typescript'/);
  assert.match(generate, /test -s "\$source"/);
  assert.match(generate, /jq --arg category '\.github\/workflows\/codeql\.yml:analyze\/'/);
  assert.match(generate, /\.automationDetails = \(\(\.automationDetails \/\/ \{\}\) \+ \{id: \$category\}\)/);
  const upload = codeql.split('      - name: Upload legacy CodeQL configuration')[1] ?? '';
  assert.match(upload, /github\/codeql-action\/upload-sarif@/);
  assert.match(upload, /sarif_file: \$\{\{ runner\.temp \}\}\/codeql-legacy\/legacy\.sarif/);
  assert.match(upload, /category: "\.github\/workflows\/codeql\.yml:analyze\/"/);
  assert.match(upload, /matrix: '\{\}'/);
  assert.match(upload, /ref: \$\{\{ github\.ref \}\}/);
  assert.match(upload, /sha: \$\{\{ github\.sha \}\}/);
});

test('CodeQL diagnostic compares authenticated read-only main and PR analysis identities', () => {
  const diagnostic = codeql.split('      - name: Inspect CodeQL analysis identities (read-only)')[1] ?? '';
  assert.ok(diagnostic.length > 0, 'missing read-only scan configuration diagnostic');
  assert.match(diagnostic, /github\.event_name == 'pull_request'/);
  assert.match(diagnostic, /matrix\.language == 'javascript-typescript'/);
  assert.match(diagnostic, /refs\/heads\/main/);
  assert.match(diagnostic, /refs\/pull\/\$\{PR_NUMBER\}\/head/);
  assert.match(diagnostic, /refs\/pull\/\$\{PR_NUMBER\}\/merge/);
  assert.match(diagnostic, /code-scanning\/analyses/);
  assert.match(diagnostic, /\.analysis_key/);
  assert.match(diagnostic, /\.category/);
  assert.match(diagnostic, /github\.token/);
  assert.doesNotMatch(diagnostic, /curl[^\n]*\s-X\s+(?:POST|PUT|DELETE|PATCH)/);
  assert.match(diagnostic, /existing scan enforcement is unchanged/);
});

test('CodeQL analysis identity report is small, read-only and retrievable as an artifact', () => {
  const diagnosis = codeql.split('      - name: Inspect CodeQL analysis identities (read-only)')[1]?.split('      - name: Upload read-only CodeQL identity report')[0] ?? '';
  const artifact = codeql.split('      - name: Upload read-only CodeQL identity report')[1] ?? '';
  assert.match(diagnosis, /codeql-analysis-identities\.tsv/);
  assert.match(diagnosis, /tee -a "\$report"/);
  assert.match(diagnosis, /QUERY_FAILED/);
  assert.match(artifact, /actions\/upload-artifact@v7/);
  assert.match(artifact, /codeql-analysis-identities/);
  assert.match(artifact, /if-no-files-found: error/);
  assert.match(artifact, /retention-days: 2/);
});

test('CodeQL identity inventory pages over historical baseline configurations without changing scan policy', () => {
  const diagnostics = codeql.split('      - name: Inspect CodeQL analysis identities (read-only)')[1] ?? '';
  assert.match(diagnostics, /for page in \$\(seq 1 15\)/);
  assert.match(diagnostics, /&page=\$\{page\}/);
  assert.match(diagnostics, /count=\$\(jq 'length'/);
  assert.match(diagnostics, /if \(\( count < 100 \)\); then/);
  assert.doesNotMatch(diagnostics, /curl[^\n]*\s-X\s+(?:POST|PUT|DELETE|PATCH)/);
});

test('legacy CodeQL SARIF ID parses to the exact protected main category', () => {
  const category = '.github/workflows/codeql.yml:analyze';
  const sarifAutomationId = category + '/';
  // GitHub SARIF parsing uses everything before the final slash as category.
  const parsedCategory = sarifAutomationId.slice(0, sarifAutomationId.lastIndexOf('/'));
  assert.equal(parsedCategory, category);
  const generate = sliceBetweenMarkers(codeql,
    '      - name: Rebuild legacy CodeQL category from analyzed SARIF',
    '      - name: Upload legacy CodeQL configuration');
  assert.match(generate, /\.github\/workflows\/codeql\.yml:analyze\//);
  const upload = codeql.split('      - name: Upload legacy CodeQL configuration')[1] ?? '';
  assert.match(upload, /category: "\.github\/workflows\/codeql\.yml:analyze\/"/);
});

test('Specialist Council provider and provenance regression tests are required by GLORIFIER CI', () => {
  const councilStep = sliceBetweenMarkers(
    ci,
    '      - name: Specialist Council provider and provenance regression tests',
    '      - name: OpenAI-compatible provider abort tests',
  );
  assert.match(councilStep, /^        run: npm run test:specialist-council\s*$/m);
});

test('an expected refusal of the Devnet identity check stays out of the CI log, and only its own reason counts', () => {
  const calls = ci.split('\n').filter((line) => /^\s*if bash solana\/validate-devnet-identity-contract\.sh /.test(line));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call, / > "\$\{temp_identity\}\.log" 2>&1; then$/, 'GitHub shows a printed ::error:: line as an error of the run');
    const next = ci.slice(ci.indexOf(call)).split('\n').slice(4, 5)[0];
    assert.match(next, /grep -qF "\$refusal" "\$\{temp_identity\}\.log" \|\| \{ echo "ERROR: .+" >&2; exit 1; \}$/);
  }
});

test('one native SDK run needs one Mac, and a failing test on it does not stop the others', async () => {
  const workflow = await read('../.github/workflows/polyglot-sdk.yml');
  assert.equal(workflow.match(/^[^#\n]*(?:runs-on: |os: \[.*)macos-\d+/gm).length, 1);
  const shared = sliceBetweenMarkers(workflow, '\n  swift:\n', '\n  dart:\n');
  const probes = [
    'cargo test --manifest-path sdk/rust/Cargo.toml --all-targets', 'python -m unittest -v test_glorifier_neural_client.py',
    'python -m unittest -v test_interoperability_fixtures.py', 'go test -count=1 ./...', 'go vet ./...', 'npm --prefix sdk/javascript test',
  ];
  const [, checkout, swift, ...rest] = shared.split('\n      - ');
  assert.match(checkout, /^uses: actions\/checkout@/);
  assert.match(swift, /run: swift test --package-path sdk\/swift$/);
  for (const probe of probes) assert.equal(rest.filter((step) => step.includes(`run: ${probe}`)).length, 1, probe);
  for (const step of rest) assert.match(step, /^ {8}if: \$\{\{ !cancelled\(\) \}\}$/m);
});

test('the brand scan runs on time only when the owner switched it on, and always when started by hand', async () => {
  const workflow = await read('../.github/workflows/brand-web-monitor.yml');
  assert.match(workflow, /\non:\n  schedule:\n    - cron: '\*\/30 \* \* \* \*'\n  workflow_dispatch:\n/);
  assert.match(workflow, /\n    if: \$\{\{ github\.event_name == 'workflow_dispatch' \|\| vars\.BRAND_MONITOR_ENABLED == 'true' \}\}\n/);
  assert.doesNotMatch(workflow, /continue-on-error|\|\| true/);
});

test('a comment starts one workflow only, because the Actions rule turns each comment of a review bot into a red run', async () => {
  const folder = new URL('../.github/workflows/', import.meta.url);
  const files = (await readdir(folder)).filter((file) => /\.ya?ml$/.test(file));
  const listening = [];
  for (const file of files) {
    if (/^ {2}(?:issue_comment|pull_request_review|pull_request_review_comment):|^on:.*\b(?:issue_comment|pull_request_review)/m
      .test(await readFile(new URL(file, folder), 'utf8'))) listening.push(file);
  }
  assert.deepEqual(listening, ['digital-me-coding-intake.yml']);
  const publisher = await read('../.github/workflows/gcef-reviewed-repair.yml');
  assert.match(publisher, /\n  schedule:\n    - cron: "17 \* \* \* \*"\n  workflow_dispatch:\n/);
  assert.match(publisher, /\n    if: .*github\.event_name == 'schedule' && vars\.DIGITAL_ME_AUTO_DISPATCH == 'true'\)\)\n/);
});

test('scheduled readiness guards must prove the exact Neon probe and a safe count', () => {
  const infrastructure = sliceBetweenMarkers(infrastructureHealth, '      - name: Check Worker, assets, and Neon', '      - name: Check unauthenticated');
  const guardian = sliceBetweenMarkers(systemHealth, '      - name: Verify Cloudflare Worker and Neon', '      - name: Enforce diagnostic-only');
  for (const step of [infrastructure, guardian]) {
    assert.match(step, /worker\?\.ok !== true/);
    assert.match(step, /assets\?\.ok !== true/);
    assert.match(step, /database\.source !== "neon-hyperdrive"/);
    assert.match(step, /database\.probe !== "fixed-operational-exact-count-query"/);
    assert.match(step, /!Number\.isSafeInteger\(database\.connectionRegistryRows\)/);
    assert.match(step, /database\.connectionRegistryRows < 0/);
  }
  const auth = sliceBetweenMarkers(infrastructureHealth, '      - name: Check unauthenticated access', '      - name: Check configured application');
  assert.match(auth, /AUTHENTICATION_REQUIRED/);
});
