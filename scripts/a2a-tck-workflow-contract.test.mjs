import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../.github/workflows/a2a-tck-conformance.yml', import.meta.url), 'utf8');
const adapter = readFileSync(new URL('./glorifier_a2a_access.py', import.meta.url), 'utf8');

test('A2A TCK is owner-dispatched from main only and has read-only repository permissions', () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^  (?:push|pull_request|schedule):/m);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /github\.actor_id == '32674233'/);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.doesNotMatch(workflow, /contents: write|pull-requests: write|actions: write/);
  assert.match(workflow, /environment: a2a-tck-staging/);
});

function assertPinnedUpstreamRevision(source) {
  // Official upstream #276 corrects the unsupported-media expected error.
  const expected = '5e6f37c2d38eb3d7684686243c34d365c83df49b';
  const checkout = [...source.matchAll(/^ +ref: ([0-9a-f]{40})$/gm)].map(match => match[1]);
  const runtime = [...source.matchAll(/git rev-parse HEAD\)" = ([0-9a-f]{40})/g)].map(match => match[1]);
  assert.deepEqual(checkout, [expected], 'exactly one checkout uses the reviewed commit');
  assert.deepEqual(runtime, [expected], 'exactly one runner check verifies the reviewed commit');
}

test('A2A TCK pin guard rejects a conflicting second checkout or runner check', () => {
  const wrong = '0'.repeat(40);
  assert.throws(() => assertPinnedUpstreamRevision(workflow + '\n          ref: ' + wrong + '\n'),
    /exactly one checkout/);
  assert.throws(() => assertPinnedUpstreamRevision(workflow + '\n          test "$(git rev-parse HEAD)" = ' + wrong + '\n'),
    /exactly one runner check/);
});

test('A2A TCK pins upstream and runs the advertised JSON-RPC binding without modifying upstream tests', () => {
  assert.match(workflow, /a2aproject\/a2a-tck/);
  assertPinnedUpstreamRevision(workflow);
  assert.match(workflow, /python-version: ['"]?3\.15/);
  assert.match(workflow, /astral-sh\/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951/);
  assert.match(workflow, /--transport jsonrpc/);
  assert.match(workflow, /run_tck\.py/);
  assert.match(workflow, /git rev-parse HEAD/);
  assert.match(workflow, /not an unmodified upstream client/);
  assert.doesNotMatch(workflow, /git apply|git am|pytest_args:|--level |--deselect/);
});

test('A2A TCK requires exact staging origin and isolated bearer and Access credentials', () => {
  assert.match(workflow, /GLORIFIER_A2A_TCK_STAGING_HOST/);
  assert.match(workflow, /GLORIFIER_A2A_TCK_STAGING_BEARER_TOKEN/);
  assert.match(workflow, /GLORIFIER_A2A_TCK_CF_ACCESS_CLIENT_ID/);
  assert.match(workflow, /GLORIFIER_A2A_TCK_CF_ACCESS_CLIENT_SECRET/);
  assert.match(workflow, /allowed_host != "glorifier-a2a-staging\.glorifier\.workers\.dev"/);
  assert.match(workflow, /scheme != ['"]https['"]/);
  assert.match(workflow, /parsed\.hostname\.lower\(\) != allowed_host\.lower\(\)/);
  assert.match(workflow, /A2A_AUTH_TYPE: bearer/);
  assert.match(workflow, /A2A_AUTH_TOKEN:/);
  assert.match(workflow, /\.well-known\/agent-card\.json/);
  assert.match(workflow, /securitySchemes/);
  assert.match(workflow, /supportedInterfaces/);
  assert.match(workflow, /JSONRPC/);
  assert.doesNotMatch(workflow, /GLORIFIER_API_TOKEN|GLORIFIER_INTERNAL_SERVICE_TOKEN/);
  assert.match(workflow, /RejectRedirects/);
  assert.match(workflow, /item\.get\("url"\) != rpc/);
});

test('A2A TCK requires actual negative and positive bearer checks before the adapted runner', () => {
  assert.match(workflow, /\(\("missing", None\), \("incorrect", "invalid"\)\)/);
  assert.match(workflow, /status != 401/);
  assert.match(workflow, /"method": "ListTasks"/);
  assert.match(workflow, /call\(rpc, "POST", payload, token\)/);
  assert.match(workflow, /result\.get\("id"\) != "auth-preflight"/);
  assert.match(workflow, /Verify expected pinned upstream transport contract/);
  assert.match(workflow, /tck\/transport\/jsonrpc_client\.py/);
  assert.match(workflow, /PYTEST_ADDOPTS: '-p glorifier_a2a_access'/);
  assert.match(workflow, /GLORIFIER_TCK_ADAPTER_ENABLED: 'true'/);
  assert.ok(workflow.indexOf('Verify scoped transport adapter') < workflow.indexOf('Run full declared JSON-RPC transport conformance'));
  assert.match(adapter, /url\.host != HOST/);
  assert.match(adapter, /url\.scheme != 'https'/);
  assert.match(adapter, /'authorization' not in request\.headers/);
  assert.match(adapter, /kwargs\['follow_redirects'\] = False/);
  assert.match(adapter, /pytest_unconfigure/);
});

test('A2A TCK publishes reports only after credential confidentiality gate', () => {
  assert.match(workflow, /actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9/);
  assert.match(workflow, /if: always\(\)/);
  assert.match(workflow, /steps\.report_gate\.outputs\.safe == 'true'/);
  assert.match(workflow, /Potential credential in report; artifact withheld/);
  assert.match(workflow, /reports\//);
  assert.match(workflow, /persist-credentials: false/);
});

test('A2A TCK installs only from the reviewed lockfile tied to the pinned revision', () => {
  const lockfile = readFileSync(new URL('./lockfiles/a2a-tck-uv.lock', import.meta.url), 'utf8');
  const steps = workflow.split(/^      - name: /m).slice(1);
  const project = steps.findIndex(step => step.includes('uses: actions/checkout@') && !step.includes('repository:'));
  const upstream = steps.findIndex(step => step.includes('repository: a2aproject/a2a-tck'));
  const install = steps.findIndex(step => step.includes('uv sync --locked'));
  assert.ok(project >= 0 && project < upstream && upstream < install);
  assert.match(steps[project], /ref: \$\{\{ github\.sha \}\}/);
  assert.match(steps[project], /sparse-checkout: \|\n\s+scripts\/lockfiles\/a2a-tck-uv\.lock/);
  assert.match(steps[project], /sparse-checkout-cone-mode: false/);
  assert.match(steps[project], /persist-credentials: false/);
  assert.doesNotMatch(steps[project], /^ +path:/m);
  assert.match(steps[upstream], /path: \.a2a-tck/);
  assert.match(steps[install], /working-directory: \.a2a-tck/);
  assert.match(steps[install], /cp "\$GITHUB_WORKSPACE\/scripts\/lockfiles\/a2a-tck-uv\.lock" uv\.lock[\s\S]*uv sync --locked/);
  assert.ok(workflow.includes('uv sync --locked --no-dev --no-install-project --no-build'));
  assert.equal(workflow.includes('uv pip install'), false);
  assert.ok(lockfile.includes('name = "a2a-tck"'));
  assert.ok(lockfile.includes('requires-python = ">=3.15"'));
  assert.ok(lockfile.includes('source = { editable = "." }'));
});
