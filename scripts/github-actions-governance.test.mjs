import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import '../digital-me/test/coding-repair-workflow.test.mjs';
// Runs in CI's governance step: the full Digital Me suite and the publisher's embedded test.
import './digital-me-suite.test.mjs';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const [guardian, systemHealth, infrastructureHealth, geminiReview, bootstrap, ci, dockerImage, solanaReconcile, globalCollaboration, mediatorExpansion, globalResolution, codeql] = await Promise.all([
  read('../.github/workflows/glorifier-code-guardian.yml'),
  read('../.github/workflows/system-health-guardian.yml'),
  read('../.github/workflows/infrastructure-health.yml'),
  read('../.github/workflows/gemini-pr-review.yml'),
  read('../.github/workflows/glorifier-solana-actions-bootstrap.yml'),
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

test('Code Guardian calls paid providers only after shared owner-authorized manual dispatch', () => {
  assert.match(guardian, /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+allow_paid_inference:[\s\S]*?default:\s*false[\s\S]*?type:\s*boolean/);
  assert.match(guardian, /source scripts\/ai-fleet-authorization\.sh/);
  assert.match(guardian, /glorifier_ai_maintenance_authorized "\$EVENT_NAME" "\$MANUAL_PAID_INFERENCE_AUTHORIZATION" "\$OWNER_ACTOR_ID" "\$RUN_ATTEMPT"/);
  assert.match(guardian, /EVENT_NAME:\s*\$\{\{\s*github\.event_name\s*\}\}/);
  assert.match(guardian, /MANUAL_PAID_INFERENCE_AUTHORIZATION:\s*\$\{\{\s*inputs\.allow_paid_inference\s*\}\}/);
  assert.match(guardian, /OWNER_ACTOR_ID:\s*\$\{\{\s*github\.actor_id\s*\}\}/);
  assert.match(guardian, /RUN_ATTEMPT:\s*\$\{\{\s*github\.run_attempt\s*\}\}/);
  assert.match(guardian, /GUARDIAN_PROVIDER:\s*\$\{\{\s*steps\.authorization\.outputs\.enabled == 'true' && vars\.GUARDIAN_PROVIDER \|\| 'none'\s*\}\}/);
  assert.match(guardian, /OPENAI_API_KEY:\s*\$\{\{\s*steps\.authorization\.outputs\.enabled == 'true' && secrets\.OPENAI_API_KEY \|\| ''\s*\}\}/);
  assert.match(guardian, /GEMINI_API_KEY:\s*\$\{\{\s*steps\.authorization\.outputs\.enabled == 'true' && secrets\.GEMINI_API_KEY \|\| ''\s*\}\}/);
  assert.doesNotMatch(guardian, /OPENAI_API_KEY:\s*\$\{\{\s*secrets\.OPENAI_API_KEY\s*\}\}/);
  assert.doesNotMatch(guardian, /GEMINI_API_KEY:\s*\$\{\{\s*secrets\.GEMINI_API_KEY\s*\}\}/);
});

test('Code Guardian uses deterministic locked dependencies and non-persistent checkout credentials', () => {
  assert.match(guardian, /fetch-depth:\s*1[\s\S]*?persist-credentials:\s*false/);
  assert.match(guardian, /package-manager-cache:\s*false/);
  assert.match(guardian, /npm ci --ignore-scripts --no-audit --no-fund/);
  assert.doesNotMatch(guardian, /npm install --ignore-scripts/);
  const guardianStep = sliceBetweenMarkers(guardian, '      - id: guardian', '      - name: Report paid-inference authorization state');
  assert.doesNotMatch(guardianStep, /continue-on-error:\s*true/);
  assert.match(guardian, /Guardian completed in the ephemeral runner[\s\S]*?no branch, PR, repository write, or deployment was performed/);
});

test('Code Guardian contract fails closed when a required slice marker is missing', () => {
  assert.throws(
    () => sliceBetweenMarkers(
      '      - id: guardian\\n      - run: test\\n',
      '      - id: guardian',
      '      - name: Report paid-inference authorization state',
    ),
    /expected ordered workflow markers/,
  );
});

test('Code Guardian scheduled checks are throttled while push and manual checks remain available', () => {
  assert.match(guardian, /schedule:\s*\n\s+- cron:\s*"17 \*\/4 \* \* \*"/);
  assert.match(guardian, /push:\s*\n\s+branches:\s*\[main\]/);
  assert.match(guardian, /workflow_dispatch:/);
});

test('full build guardian runs hourly because infrastructure health owns rapid probes', () => {
  assert.match(systemHealth, /cron:\s*"17 \* \* \* \*"/);
  assert.match(infrastructureHealth, /cron:\s*"\*\/5 \* \* \* \*"/);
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

test('Solana workflow registration write access is main-only and owner-gated for manual dispatch', () => {
  assert.match(bootstrap, /\npermissions:\n  contents: read\n/);
  assert.doesNotMatch(bootstrap, /\npermissions:\n  actions: write/);
  assert.match(bootstrap, /push:\s*\n\s+branches:\s*\[main\]/);
  assert.ok(bootstrap.includes("github.ref == 'refs/heads/main' && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && github.actor_id == '32674233' && github.run_attempt == 1))"));
  assert.match(bootstrap, /repair:\s*\n[\s\S]*?permissions:\s*\n\s+actions:\s*write\s*\n\s+contents:\s*read/);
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
