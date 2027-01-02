import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const workflow = readFileSync(new URL('../../.github/workflows/digital-me-coding-agent.yml', import.meta.url), 'utf8');
const intake = readFileSync(new URL('../../.github/workflows/digital-me-coding-intake.yml', import.meta.url), 'utf8');
const jobOf = (text, name) => text.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[a-z][\w-]*:\n/)[0] ?? '';

test('the coding agent starts only from an admitted command and only when the owner switched it on', () => {
  assert.match(workflow, /^on:\n {2}workflow_call:/m);
  assert.doesNotMatch(workflow, /^ {2}(?:push|pull_request|pull_request_target|schedule|workflow_dispatch|issue_comment):/m);
  const caller = jobOf(intake, 'code');
  for (const guard of ['needs: admit', "github.actor_id == '32674233'", "vars.DIGITAL_ME_CODING_AGENT_ENABLED == 'true'", '!github.event.issue.pull_request', 'github.run_attempt == 1']) assert.ok(caller.includes(guard), guard);
  assert.deepEqual(caller.match(/secrets\.\w+|secrets: inherit/g), ['secrets.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY'], 'one secret is named, and no other is passed on');
  assert.doesNotMatch(caller, /: write|steps:|run:/);
  for (const name of ['authorize', 'code']) assert.match(jobOf(workflow, name), /vars\.DIGITAL_ME_CODING_AGENT_ENABLED == 'true'/);
});

test('the permission to run comes from the ledger through the job that checks the command again', () => {
  const admit = jobOf(intake, 'admit');
  assert.match(admit, /outputs:\n {6}mission: \$\{\{ steps\.admission\.outputs\.mission \}\}/);
  assert.match(admit, /id: admission\n[\s\S]*set -euo pipefail\n[\s\S]*select\(\.status == "ADMITTED_BLOCKED"\)/);
  assert.match(jobOf(intake, 'code'), /mission: \$\{\{ needs\.admit\.outputs\.mission \}\}/);
  const authorize = jobOf(workflow, 'authorize'), code = jobOf(workflow, 'code');
  assert.match(authorize, /ADMITTED_MISSION: \$\{\{ inputs\.mission \}\}/);
  assert.match(authorize, /run: node digital-me\/src\/coding-agent\/grant\.mjs\n/);
  assert.match(code, /needs: authorize\n/);
  assert.match(code, /GRANT: \$\{\{ needs\.authorize\.outputs\.grant \}\}[\s\S]*--grant "\$RUNNER_TEMP\/grant\.json"/);
});

test('the place that runs the model holds no secret and can write nothing', () => {
  const code = jobOf(workflow, 'code');
  assert.match(code, /permissions:\n {6}contents: read\n {4}runs-on/);
  assert.doesNotMatch(code, /secrets\.|github\.token|GITHUB_TOKEN|GH_TOKEN|environment:|: write/);
  assert.equal(code.match(/uses: actions\/checkout@/g).length, code.match(/persist-credentials: false/g).length);
  assert.match(code, /MODEL_SHA256: [0-9a-f]{64}\n/);
  assert.match(code, /LLAMA_SHA256: [0-9a-f]{64}\n/);
  assert.match(code, /resolve\/[0-9a-f]{40}\//, 'the model is pinned to one revision');
});

test('a change leaves only after an independent approval, and only the last job holds the key', () => {
  assert.match(jobOf(workflow, 'publication-approval'), /environment: digital-me-publication-approval\n {4}permissions: \{\}/);
  assert.match(jobOf(workflow, 'publication-gate'), /node digital-me\/src\/publication-gate-entry\.mjs/);
  const publish = jobOf(workflow, 'publish');
  assert.match(publish, /needs: \[code, publication-gate\]/);
  assert.match(publish, /environment: digital-me-publish\n/);
  assert.deepEqual(workflow.match(/secrets\.\w+/g), ['secrets.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY'], 'the called jobs name one secret, once');
  assert.ok(publish.includes('secrets.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY'));
  assert.doesNotMatch(publish, /npm |bwrap|llama/, 'nothing of the change is installed or run beside the key');
  assert.doesNotMatch(workflow, /: write\b|gh pr merge|pulls\/.*\/merge/);
  for (const [, pin] of workflow.matchAll(/uses: (?!\.\/)(\S+)/g)) assert.match(pin, /@[0-9a-f]{40}$/);
});

/** Which jobs of the workflow run, by GitHub's rules: every needed job succeeded and the condition holds. */
function jobsThatRun(context, outcomes = {}) {
  const needs = {}, condition = text => text.replace(/\s+/g, ' ').trim().split(' && ').every(term => {
    const [, name, wanted] = /^([\w.-]+) == '?([^']*?)'?$/.exec(term) ?? assert.fail(`this test can't read ${term}`);
    const value = name.startsWith('needs.') ? name.slice(6).split('.').reduce((at, part) => at?.[part], needs) : context[name];
    return String(value ?? '') === wanted;
  });
  for (const name of ['authorize', 'code', 'publication-approval', 'publication-gate', 'publish']) {
    const text = jobOf(workflow, name);
    const needed = (/^ {4}needs: \[?([^\]\n]+)/m.exec(text)?.[1] ?? '').split(', ').filter(Boolean);
    const rule = /^ {4}if: (?:>-\n((?: {6}.*\n)+)|(.*)\n)/m.exec(text);
    const runs = needed.every(other => needs[other].result === 'success') && (!rule || condition(rule[1] ?? rule[2]));
    needs[name] = {result: runs ? outcomes[name] ?? 'success' : 'skipped', outputs: {status: 'ready', ...(name === 'code' ? outcomes.outputs : {})}};
  }
  return Object.entries(needs).filter(([, {result}]) => result !== 'skipped').map(([name]) => name);
}
const admitted = {'github.repository': 'GLORIFIER7/GLORIFIER', 'github.ref': 'refs/heads/main', 'github.event_name': 'issue_comment', 'github.actor_id': 32674233, 'github.run_attempt': 1, 'vars.DIGITAL_ME_CODING_AGENT_ENABLED': 'true'};

test('the job with the key runs only when everything before it went well, in the first try of an admitted run', () => {
  assert.deepEqual(jobsThatRun(admitted), ['authorize', 'code', 'publication-approval', 'publication-gate', 'publish']);
  const stops = {
    'there was no permission': [{}, {authorize: 'failure'}], 'the code job failed': [{}, {code: 'failure'}], 'the code job ran out of time': [{}, {code: 'cancelled'}],
    'the job ended without a change': [{}, {outputs: {status: 'stopped'}}], 'the code job said nothing': [{}, {outputs: {status: ''}}],
    'the reviewer refused, or nobody answered': [{}, {'publication-approval': 'failure'}], 'the run was cancelled while it waited': [{}, {'publication-approval': 'cancelled'}],
    'the gate refused the approval': [{}, {'publication-gate': 'failure'}],
    'a second try of the run': [{'github.run_attempt': 2}], 'another person': [{'github.actor_id': 7}], 'another branch': [{'github.ref': 'refs/heads/other'}],
    'a fork': [{'github.repository': 'someone/GLORIFIER'}], 'another event': [{'github.event_name': 'pull_request'}], 'the switch is off': [{'vars.DIGITAL_ME_CODING_AGENT_ENABLED': ''}],
  };
  for (const [name, [change, outcomes]] of Object.entries(stops)) assert.ok(!jobsThatRun({...admitted, ...change}, outcomes).includes('publish'), name);
  // GitHub can run only the failed jobs again and keeps the results of the others. The key job asks for the first try itself.
  assert.match(jobOf(workflow, 'publish'), /github\.run_attempt == 1/);
});

test('a job that waits for another one keeps its place in line', () => {
  const groups = name => /^ {4}concurrency:\n((?: {6}.*\n)+)/m.exec(jobOf(workflow, name))[1].replace(/ *#.*\n/g, '').trim().split(/\n */);
  // GitHub keeps one waiting job for a group and drops it when a third one comes, unless the group asks for a queue.
  assert.deepEqual(groups('code'), ['group: glorifier-coding-agent', 'cancel-in-progress: false', 'queue: max']);
  assert.deepEqual(groups('publish'), ['group: glorifier-coding-agent-publication', 'cancel-in-progress: false', 'queue: max']);
  const scheduler = readFileSync(new URL('../../.github/workflows/digital-me-dispatcher-scheduler.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(scheduler, /group: glorifier-coding-agent/, 'the two can\'t push each other out');
});

test('each job can do only what it needs', () => {
  const rights = {
    authorize: {token: true, secret: false, permissions: ['contents: read', 'issues: read'], environment: null},
    code: {token: false, secret: false, permissions: ['contents: read'], environment: null},
    'publication-approval': {token: false, secret: false, permissions: [], environment: 'digital-me-publication-approval'},
    'publication-gate': {token: true, secret: false, permissions: ['actions: read', 'contents: read'], environment: null},
    publish: {token: false, secret: true, permissions: ['actions: read', 'contents: read'], environment: 'digital-me-publish'},
  };
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.deepEqual(workflow.split('\njobs:\n')[1].match(/^ {2}[a-z][\w-]*(?=:$)/gm).map(name => name.trim()), Object.keys(rights), 'a new job needs a line here');
  for (const [name, {token, secret, permissions, environment}] of Object.entries(rights)) {
    const text = jobOf(workflow, name);
    assert.equal(/github\.token|GITHUB_TOKEN|GH_TOKEN/.test(text), token, name);
    assert.equal(/\bsecrets\b/.test(text), secret, name);
    assert.deepEqual(/^ {4}permissions:(?: \{\}\n|\n((?: {6}.*\n)+))/m.exec(text)[1]?.trim().split(/\n\s*/) ?? [], permissions, name);
    assert.equal(/^ {4}environment: (.*)$/m.exec(text)?.[1] ?? null, environment, name);
  }
});

test('the sealed box is tested on the machine and in the way that the agent uses it', () => {
  const boxed = readFileSync(new URL('../../.github/workflows/digital-me-coding-sandbox.yml', import.meta.url), 'utf8');
  const code = jobOf(workflow, 'code'), same = jobOf(boxed, 'sealed-box');
  for (const line of ['runs-on: ubuntu-24.04', 'sudo apt-get install -y -qq bubblewrap >/dev/null', 'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0']) {
    assert.ok(code.includes(line) && same.includes(line), line);
  }
  assert.doesNotMatch(boxed, /secrets\.|github\.token|: write|environment:|pull_request_target|continue-on-error/);
  for (const [, pin] of boxed.matchAll(/uses: (\S+)/g)) assert.match(pin, /@[0-9a-f]{40}$/);
});

test('the publisher says why it stopped and never shows the key', () => {
  const entry = fileURLToPath(new URL('../src/coding-agent/publish-entry.mjs', import.meta.url));
  const without = spawnSync(process.execPath, [entry, 'job.json', 'out', 'work'], {encoding: 'utf8', env: {PATH: process.env.PATH}});
  assert.equal(without.status, 1);
  assert.match(without.stderr, /app key is not available/);
  const key = 'stays hidden '.repeat(3);
  const wrong = spawnSync(process.execPath, [entry, '/nonexistent/job.json', 'out', 'work'], {encoding: 'utf8', env: {PATH: process.env.PATH, DIGITAL_ME_APP_PRIVATE_KEY: key}});
  assert.equal(wrong.status, 1);
  assert.ok(!(wrong.stdout + wrong.stderr).includes('stays hidden'));
});
