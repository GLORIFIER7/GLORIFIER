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
  assert.match(jobOf(workflow, 'code'), /vars\.DIGITAL_ME_CODING_AGENT_ENABLED == 'true'/);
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
