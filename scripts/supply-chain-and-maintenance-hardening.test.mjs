import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { applyUnifiedDiff } from './apply-unified-diff.mjs';
import './package-metadata-validation.test.mjs';
import './run-gemini-collaboration.test.mjs';

const agaveSources = [
  readFileSync(new URL('../.github/workflows/glorifier-solana-devnet-reconcile.yml', import.meta.url), 'utf8'),
  readFileSync(new URL('../.github/workflows/glorifier-solana-devnet-resume.yml', import.meta.url), 'utf8'),
  readFileSync(new URL('../.github/workflows/glorifier-solana-devnet.yml', import.meta.url), 'utf8'),
  readFileSync(new URL('../.github/workflows/glorifier-solana-mainnet-release.yml', import.meta.url), 'utf8'),
];
const agaveSha256 = '5fc8684f7430038105fde953d4308ed56addf627f658daa61709f345448247ee';

function installerSteps(source) {
  return source.split(/\n(?= {6}- )/).filter(step => /^ {6}- name: Install Solana CLI\s*$/m.test(step));
}

function assertArchiveVerified(step) {
  assert.ok(step.includes(`ARCHIVE_SHA256="${agaveSha256}"`));
  assert.match(step, /curl --fail --show-error --silent --location --proto '=https' --tlsv1\.2/);
  assert.ok(step.includes('"$ARCHIVE_URL" --output "$ARCHIVE"'));
  const verifyArchive = "printf '%s  %s\\n' \"$ARCHIVE_SHA256\" \"$ARCHIVE\" | sha256sum --check --strict";
  assert.ok(step.split(/\r?\n/).some(line => line.trim() === verifyArchive));
  const downloadIndex = step.indexOf('"$ARCHIVE_URL" --output "$ARCHIVE"');
  const checksumIndex = step.indexOf(verifyArchive);
  const extractionIndex = step.indexOf('tar -xjf "$ARCHIVE"');
  assert.ok(downloadIndex >= 0 && checksumIndex > downloadIndex && extractionIndex > checksumIndex,
    'each installer must download, verify and extract in that order');
}

for (const [index, source] of agaveSources.entries()) {
  test('Agave workflow ' + (index + 1) + ' verifies every downloaded archive before extraction', () => {
    const installs = installerSteps(source);
    assert.equal(installs.length, index === 3 ? 3 : 1);
    for (const install of installs) assertArchiveVerified(install);
    assert.doesNotMatch(source, /release\.anza\.xyz/, 'an installer script must not be piped into a shell');
  });

  test('Agave workflow ' + (index + 1) + ' uses step-scoped wallet and private RPC environment variables', () => {
    // For these checked-in files, job-level env entries have six spaces and step env entries ten.
    for (const line of source.split(/\r?\n/).filter(text => /secrets\.(?:[A-Z_]*KEYPAIR|SOLANA_MAINNET_RPC_URL)/.test(text))) {
      assert.match(line, /^ {10}\S/, 'wallet/RPC secret must not be supplied to the whole job: ' + line.trim());
    }
  });
}

test('each Mainnet install is checked individually, not just the first', () => {
  for (const step of installerSteps(agaveSources.at(-1))) {
    assert.throws(() => assertArchiveVerified(step.replace(agaveSha256, '0'.repeat(64))));
    assert.throws(() => assertArchiveVerified(step.replace('sha256sum --check --strict', 'true')));
    assert.throws(() => assertArchiveVerified(step.replace('"$ARCHIVE_SHA256" "$ARCHIVE"', '"$ARCHIVE_SHA256" "$OTHER_ARCHIVE"')));
    assert.throws(() => assertArchiveVerified(step.replace('"$ARCHIVE_SHA256" "$ARCHIVE"', '"$OTHER_DIGEST" "$ARCHIVE"')));
    assert.throws(() => assertArchiveVerified(step.replace('tar -xjf "$ARCHIVE"', 'true')));
  }
});

test('every mainnet public RPC denial explains the reason without revealing the configured URL', () => {
  const source = agaveSources.at(-1);
  const denials = source.split(/\r?\n/).filter(line => line.includes('case "$SOLANA_RPC_URL" in https://api.mainnet.solana.com'));
  assert.equal(denials.length, 3);
  for (const line of denials) {
    assert.ok(line.includes('echo "::error::Dedicated/private mainnet RPC required."; exit 1;; esac'));
    const [, afterCondition] = line.split(' in https://');
    assert.doesNotMatch(afterCondition, /\$\{?SOLANA_RPC_URL\b/, 'no command of the denial may print or pass on the configured URL');
  }
});

test('the Mainnet wallet key and private RPC address stay out of every step that installs software', () => {
  const steps = agaveSources.at(-1).split(/\n(?= {6}- )/);
  const installing = steps.filter(step => /cargo install|apt-get install|curl [^\n]*--output/.test(step));
  assert.ok(installing.length >= 5, 'the install steps were found');
  for (const step of installing) assert.doesNotMatch(step, /secrets\./);
});

const geminiPrReviewWorkflow = readFileSync(
  new URL('../.github/workflows/gemini-pr-review.yml', import.meta.url),
  'utf8',
);
const foundryWorkflows = [
  readFileSync(new URL('../.github/workflows/glorifier-bnb-testnet-deploy.yml', import.meta.url), 'utf8'),
  readFileSync(new URL('../.github/workflows/glorifier-sepolia-rpc-check.yml', import.meta.url), 'utf8'),
  readFileSync(new URL('../.github/workflows/glorifier-testnet-deploy.yml', import.meta.url), 'utf8'),
  readFileSync(new URL('../.github/workflows/glorifier-contracts.yml', import.meta.url), 'utf8'),
];

function assertPinnedAction(source, action, sha) {
  const activeReferences = source.split(/\r?\n/).map((line) => ({ line, normalized: line.trim().replace(/^ -\s+/, '').replace(/^-\s+/, '') })).filter(({ normalized }) => normalized.startsWith('uses: ' + action + '@'));
  assert.ok(activeReferences.length > 0, 'expected an active uses: entry for ' + action);
  for (const { line, normalized } of activeReferences) {
    const actual = normalized.split(/\s+#/, 1)[0].trim();
    assert.equal(actual, 'uses: ' + action + '@' + sha, 'unexpected or mutable action reference: ' + line.trim());
  }
}


test('Gemini PR review workflow retains its bounded legacy CLI mode', () => {
  const workflows = [
    { name: 'PR review', source: geminiPrReviewWorkflow, mode: 'plan' },
  ];
  for (const { name, source, mode } of workflows) {
    assert.ok(source.includes('"disableYoloMode": true'), name + ' must retain the administrator no-YOLO policy');
    assert.ok(
      source.includes('gemini --model "$GEMINI_MODEL" --approval-mode ' + mode + ' --prompt "$GEMINI_PROMPT" --output-format json'),
      name + ' must use its explicit bounded approval mode',
    );
    assert.ok(
      source.includes('npm install --global --ignore-scripts --silent --no-audit --prefer-offline "@google/gemini-cli@0.68.0"'),
      name + ' must install the pinned Gemini CLI version',
    );
    assert.doesNotMatch(source, /run-gemini-cli|--yolo/,
      name + ' must not use a third-party YOLO action or unrestricted mode');
  }
});
test('required CI checkout and Node setup actions use immutable commit references', () => {
  const source = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const refs = Array.from(source.matchAll(/^\s*(?:-\s+)?uses\s*:\s*['"]?(actions\/(?:checkout|setup-node))@([^'"\s#]+)/gim));
  for (const action of ['actions/checkout', 'actions/setup-node']) {
    const matches = refs.filter(([, name]) => name.toLowerCase() === action);
    assert.ok(matches.length > 0, 'expected active uses entries for ' + action);
    for (const [ref, , revision] of matches) {
      assert.match(revision, /^[a-f0-9]{40}$/, 'unexpected or mutable action reference: ' + ref.trim());
    }
  }
});

test('all four Foundry workflow actions are pinned to the reviewed immutable commit', () => {
  for (const source of foundryWorkflows) {
    assertPinnedAction(source, 'foundry-rs/foundry-toolchain', 'dba66c27052e63476d886f22216e119ba7e615bf');
  }
});


const tokenSources = [
  readFileSync(new URL('../solana/revoke-token2022-metadata-authority.mjs', import.meta.url), 'utf8'),
  readFileSync(new URL('../solana/revoke-token2022-metadata-pointer.mjs', import.meta.url), 'utf8'),
];

for (const source of tokenSources) {
  test('Token-2022 revocation script resolves modules through the workflow-provided NODE_PATH', () => {
    assert.match(source, /createRequire\(import\.meta\.url\)/);
    assert.doesNotMatch(source, /GLORIFIER_TOKEN2022_NODE_MODULES_DIR/);
    assert.doesNotMatch(source, /\/tmp\/glorifier-token2022-js/);
  });
}

test('Mainnet Token-2022 runner provides NODE_PATH from its private dependency directory', () => {
  const source = readFileSync(new URL('../solana/deploy-token2022-mainnet.sh', import.meta.url), 'utf8');
  assert.match(source, /mktemp -d/);
  assert.match(source, /chmod 700/);
  assert.match(source, /export GLORIFIER_TOKEN2022_NODE_MODULES_DIR/);
  assert.match(source, /export NODE_PATH="\$GLORIFIER_TOKEN2022_NODE_MODULES_DIR\/node_modules"/);
  assert.match(source, /trap .*rm -rf.*GLORIFIER_TOKEN2022_NODE_MODULES_DIR.* EXIT/);
  assert.match(source, /npm install --prefix "\$GLORIFIER_TOKEN2022_NODE_MODULES_DIR"/);
  assert.doesNotMatch(source, /npm install --prefix \/tmp\/glorifier-token2022-js/);
});

test('applyUnifiedDiff forwards a validated diff over stdin without creating files', () => {
  const patch = 'diff --git a/src/example.ts b/src/example.ts\n';
  let invocation;
  const expected = { ok: true, output: '' };
  const result = applyUnifiedDiff(patch, (command, args, options) => {
    invocation = { command, args, options };
    return expected;
  });

  assert.equal(result, expected);
  assert.equal(invocation.command, 'git');
  assert.deepEqual(invocation.args, ['apply', '--whitespace=fix', '--recount']);
  assert.equal(invocation.options.input, patch);
});

test('applyUnifiedDiff returns a failed git-apply result unchanged', () => {
  const failed = { ok: false, output: 'patch rejected' };
  const result = applyUnifiedDiff(
    'diff --git a/src/example.ts b/src/example.ts\n',
    () => failed,
  );
  assert.equal(result, failed);
});

test('applyUnifiedDiff rejects missing patches and invalid executors', () => {
  assert.throws(() => applyUnifiedDiff('', () => ({ ok: true })), /non-empty unified diff/);
  assert.throws(() => applyUnifiedDiff('diff --git a/a b/a\n', null), /executor function/);
});

test('Node loads the isolated module directory from NODE_PATH at process startup', () => {
  const probePath = '/private-runner-temp/node_modules';
  const result = execFileSync(
    process.execPath,
    ['-e', 'const Module = require("node:module"); process.stdout.write(Module.globalPaths.includes(process.env.NODE_PATH) ? "ok" : "missing");'],
    { encoding: 'utf8', env: { ...process.env, NODE_PATH: probePath } },
  );
  assert.equal(result, 'ok');
});


const geminiReviewWorkflow = readFileSync(
  new URL('../.github/workflows/gemini-pr-review.yml', import.meta.url),
  'utf8',
);

function readGeminiSystemSettings(source) {
  const antigravitySettings = source.match(
    /cat > "\$HOME\/\.gemini\/antigravity-cli\/settings\.json" <<'JSON'\r?\n([\s\S]*?)\r?\n[ \t]*JSON/,
  );
  if (antigravitySettings) {
    assert.match(source, /install -d -m 700 "\$HOME\/\.gemini\/antigravity-cli"/);
    assert.match(source, /chmod 600 "\$HOME\/\.gemini\/antigravity-cli\/settings\.json"/);
    return JSON.parse(antigravitySettings[1]);
  }
  const rootOwnedSettings = source.match(
    /sudo tee \/etc\/glorifier\/gemini-system-settings\.json >\/dev\/null <<'JSON'\r?\n([\s\S]*?)\r?\n[ \t]*JSON/,
  );
  assert.ok(rootOwnedSettings, 'Gemini workflow must create its system settings in a trusted settings path');
  assert.match(source, /sudo install -d -o root -g root -m 755 \/etc\/glorifier/);
  assert.match(source, /sudo chown root:root \/etc\/glorifier\/gemini-system-settings\.json/);
  assert.match(source, /sudo chmod 644 \/etc\/glorifier\/gemini-system-settings\.json/);
  return JSON.parse(rootOwnedSettings[1]);
}
function jobSection(source, jobName, nextJobName) {
  const start = source.indexOf('  ' + jobName + ':');
  assert.ok(start >= 0, 'missing ' + jobName + ' job');
  const end = nextJobName ? source.indexOf('  ' + nextJobName + ':', start + 1) : source.length;
  return source.slice(start, end < 0 ? source.length : end);
}

test('Gemini PR review is read-only, uses untrusted PR diffs as data, and can only publish a comment', () => {
  const modelJob = jobSection(geminiReviewWorkflow, 'gemini-review', 'publish-review');
  const publisherJob = jobSection(geminiReviewWorkflow, 'publish-review', null);
  const settings = readGeminiSystemSettings(geminiReviewWorkflow);

  assert.match(
    geminiReviewWorkflow,
    /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+pr_number:\s*\n\s+description:.*\n\s+required: true\n\s+type: number/,
  );
  assert.doesNotMatch(geminiReviewWorkflow, /pull_request_target:/);
  assert.match(geminiReviewWorkflow, /vars\.GLORIFIER_GEMINI_FREE_TIER_CONFIRMED == 'true'/);
  assert.doesNotMatch(geminiReviewWorkflow, /GLORIFIER_GEMINI_PAID_INFERENCE_AUTHORIZED/);
  assert.match(modelJob, /GEMINI_MODEL: gemini-3\.8-flash/);
  assert.match(modelJob, /--approval-mode plan/);
  assert.doesNotMatch(modelJob, /--yolo/);
  assert.match(geminiReviewWorkflow, /fail without switching models, providers, or billing tiers/);
  assert.deepEqual(geminiReviewWorkflow.split(String.fromCharCode(10)).slice(0, 3), [
    'name: GLORIFIER Gemini PR Review',
    'on:',
    '  workflow_dispatch:',
  ]);
  assert.equal((geminiReviewWorkflow.match(/^  workflow_dispatch:/gm) || []).length, 1,
    'Gemini PR review must declare workflow_dispatch exactly once');
  assert.equal(geminiReviewWorkflow.includes('pull_request_target:'), false);
  assert.match(geminiReviewWorkflow, /contents:\s*read/);
  assert.match(modelJob, /pull-requests:\s*read/);
  assert.doesNotMatch(modelJob, /contents:\s*write|pull-requests:\s*write|issues:\s*write/);
  assert.doesNotMatch(modelJob, /pull_request\.head\.sha/);
  assert.match(modelJob, /pulls\/\$\{PR_NUMBER\}/);
  assert.deepEqual(settings.tools.core, [
    'read_file',
    'glob',
    'grep_search',
    'list_directory',
    'read_many_files',
  ]);
  assert.equal(settings.general.defaultApprovalMode, 'plan');
  assert.equal(settings.security.disableYoloMode, true);
  assert.equal(settings.security.environmentVariableRedaction.enabled, true);
  assert.equal(settings.security.enableConseca, true);
  assert.doesNotMatch(JSON.stringify(settings.tools.core), /write_file|replace|run_shell_command/);
  assert.match(publisherJob, /pull-requests:\s*write/);
  assert.doesNotMatch(publisherJob, /contents:\s*write/);
  assert.match(publisherJob, /event:\s*"COMMENT"/);
  assert.doesNotMatch(publisherJob, /event:\s*"(?:APPROVE|REQUEST_CHANGES)"/);
  assert.doesNotMatch(publisherJob, /merge_pull_request|gh pr merge|git push/);
});

test('Gemini PR review requires an explicit target PR and a pinned CLI release', () => {
  const dispatchStart = geminiReviewWorkflow.indexOf('  workflow_dispatch:');
  const permissionsStart = geminiReviewWorkflow.indexOf('\npermissions:', dispatchStart);
  const dispatch = geminiReviewWorkflow.slice(dispatchStart, permissionsStart);

  assert.match(
    dispatch,
    /inputs:\s*\n\s+pr_number:\s*\n\s+description:.*\n\s+required: true\n\s+type: number/,
  );
  assert.match(geminiReviewWorkflow, /PR_NUMBER: \$\{\{ inputs\.pr_number \}\}/);
  assert.doesNotMatch(geminiReviewWorkflow, /gh pr list --state open --base main --limit 1/);
  assert.match(geminiReviewWorkflow, /@google\/gemini-cli@0\.68\.0/);
  assert.match(geminiReviewWorkflow, /--approval-mode plan/);
  assert.doesNotMatch(geminiReviewWorkflow, /run-gemini-cli|--yolo/);
});

test('Gemini PR review fails visibly when the Gemini credential is unavailable', () => {
  assert.match(geminiReviewWorkflow, /HAS_GEMINI_API_KEY/);
  assert.match(geminiReviewWorkflow, /GEMINI_API_KEY is unavailable/);
  assert.match(geminiReviewWorkflow, /exit 1/);
});


test('Gemini manual review pins a numeric CLI semver accepted by the npm installer', () => {
  const version = geminiReviewWorkflow.match(/@google\/gemini-cli@(\d+\.\d+\.\d+)/)?.[1];
  assert.equal(version, '0.68.0');
  assert.match(version ?? '', /^\d+\.\d+\.\d+$/);
});


function geminiWorkflowStep(source, stepName) {
  const marker = '      - name: ' + stepName;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, 'missing Gemini workflow step: ' + stepName);
  const next = source.indexOf('\n      - name:', start + marker.length);
  return source.slice(start, next < 0 ? source.length : next);
}

test('Gemini CLI installation is isolated from every provider-credential-bearing step', () => {
  const workflows = [
    {
      name: 'PR review',
      source: geminiPrReviewWorkflow,
      install: 'Install pinned Gemini CLI without provider credentials',
      inference: 'Run Gemini free-tier advisory review',
    },
  ];

  for (const workflow of workflows) {
    const install = geminiWorkflowStep(workflow.source, workflow.install);
    const inference = geminiWorkflowStep(workflow.source, workflow.inference);
    assert.ok(
      workflow.source.indexOf(workflow.install) < workflow.source.indexOf(workflow.inference),
      workflow.name + ' must install the pinned CLI before credential-bearing inference',
    );
    assert.match(install, /npm install --global --ignore-scripts --silent --no-audit --prefer-offline "@google\/gemini-cli@0\.68\.0"/);
    assert.match(install, /gemini --version/);
    assert.doesNotMatch(install, /secrets\.GEMINI_API_KEY/,
      workflow.name + ' installation must not receive the provider secret');
    assert.doesNotMatch(install, /^\s+GEMINI_API_KEY:/m,
      workflow.name + ' installation must not define a provider-key environment variable');
    assert.doesNotMatch(inference, /npm install --global|gemini --version|agy --version/,
      workflow.name + ' inference must not install or bootstrap executable code');
    assert.ok(inference.includes('GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}'),
      workflow.name + ' must scope the provider credential to the inference step');
  }
});

test('Gemini workflow summaries use collision-checked multiline GITHUB_OUTPUT delimiters', () => {
  const workflows = [
    { name: 'PR review', source: geminiPrReviewWorkflow, step: 'Run Gemini free-tier advisory review' },
  ];
  for (const workflow of workflows) {
    const inference = geminiWorkflowStep(workflow.source, workflow.step);
    assert.match(inference, /import secrets/,
      workflow.name + ' must generate a fresh output delimiter');
    assert.match(inference, /delimiter = "GEMINI_" \+ secrets\.token_hex\(16\)/,
      workflow.name + ' must use an unpredictable delimiter');
    assert.match(inference, /while delimiter in response:/,
      workflow.name + ' must reject delimiter collisions with the model response');
    assert.match(inference, /handle\.write\(f"summary<<\{delimiter\}\\n"\)/,
      workflow.name + ' must start a GitHub multiline output');
    assert.match(inference, /handle\.write\(response\)/,
      workflow.name + ' must preserve the complete model response');
    assert.match(inference, /handle\.write\(f"\\n\{delimiter\}\\n"\)/,
      workflow.name + ' must terminate the GitHub multiline output');
    assert.doesNotMatch(inference, /response\.replace\("%", "%25"\)/);
    assert.doesNotMatch(inference, /response\.replace\("\\n", "%0A"\)/);
  }
});

test('Dependabot moves every Capacitor package together for all version updates', () => {
  const dependabot = readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8');
  const group = dependabot.match(/^ {6}capacitor:\n([\s\S]*?)(?=^ {6}\S|^ {2}- |(?![\s\S]))/m)?.[1];
  assert.ok(group, 'npm updates must define one Capacitor group');
  assert.match(group, /applies-to: version-updates/);
  for (const name of ['android', 'cli', 'core', 'device']) {
    assert.ok(group.includes('- "@capacitor/' + name + '"'), 'Capacitor group must include @capacitor/' + name);
  }
  // @capacitor/android 9.1.1 requires @capacitor/core ^9.1.0, so a lone minor or patch
  // bump fails npm ci with ERESOLVE (PR 1415); every update type must stay grouped.
  for (const type of ['major', 'minor', 'patch']) {
    assert.match(group, new RegExp('^ {10}- ' + type + '$', 'm'), 'Capacitor group must cover ' + type + ' updates');
  }
  assert.doesNotMatch(dependabot, /capacitor-major:/, 'the major-only Capacitor group must not split minor bumps');
});
