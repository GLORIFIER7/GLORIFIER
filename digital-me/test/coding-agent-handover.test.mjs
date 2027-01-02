import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {openWorkspace} from '../src/coding-agent/workspace.mjs';
import {ROOT} from './fixtures/coding-agent-github-stub.mjs';
import {grantFor} from './fixtures/coding-agent-grant.mjs';
import {call, startModelStub} from './fixtures/coding-agent-model-stub.mjs';
import {makeRepository} from './fixtures/coding-agent-repository.mjs';

// The way of a change through the workflow. The steps of the code job are taken word for word from
// digital-me-coding-agent.yml. They leave a folder and two outputs; the publish job gets a copy of
// the folder and the digest from the outputs. The model and GitHub are stubs, the key is made for the test.
const sealed = spawnSync('bwrap', ['--unshare-all', '--unshare-user', '--ro-bind', '/', '/', 'true']).status === 0;
const needs = {skip: sealed ? false : 'bubblewrap is not available on this machine', timeout: 180_000};
const program = name => fileURLToPath(new URL(`../src/coding-agent/${name}.mjs`, import.meta.url));
const preload = new URL('./fixtures/coding-agent-github-preload.mjs', import.meta.url).href;
const key = generateKeyPairSync('rsa', {modulusLength: 2048, privateKeyEncoding: {type: 'pkcs1', format: 'pem'}, publicKeyEncoding: {type: 'spki', format: 'pem'}}).privateKey;
const job = {id: 'mission-coding-1', kind: 'fix', goal: 'pageCount(11, 5) must be 3.'};
const files = {
  'src/pages.mjs': 'export const pageCount = (total, size) => Math.floor(total / size);\n',
  'src/pages.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {pageCount} from './pages.mjs';\ntest('counts', () => assert.equal(pageCount(10, 5), 2));\n",
};
const answers = [
  call('edit_file', {path: 'src/pages.mjs', old_text: 'Math.floor', new_text: 'Math.ceil'}),
  call('edit_file', {path: 'src/pages.test.mjs', old_text: 'assert.equal(pageCount(10, 5), 2)', new_text: 'assert.equal(pageCount(11, 5), 3)'}),
  call('finish', {title: 'Count a partly filled page', summary: 'pageCount rounds up now.'}),
  call('finish', {title: 'Count a partly filled page', summary: 'pageCount rounds up now.'}),
];
const json = path => JSON.parse(readFileSync(path, 'utf8'));
function start(command, args, {env = {}, cwd} = {}) {
  const child = spawn(command, args, {cwd, detached: true, env: {PATH: `${dirname(process.execPath)}:${process.env.PATH}`, TMPDIR: tmpdir(), ...env}});
  let said = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', part => { said += part; });
  return {child, said: () => said, ended: new Promise(resolve => { child.on('close', code => resolve({code, said})); })};
}
/** What is left of a program and of everything that it started. */
function kill({child}, signal = 'SIGKILL') { try { process.kill(-child.pid, signal); } catch { /* it has ended */ } }
/** GitHub's way to cancel a step: it speaks to the shell only, and after ten seconds it ends everything. */
async function cancel(run) {
  const gone = ms => Promise.race([run.ended.then(() => true), new Promise(resolve => { setTimeout(resolve, ms, false).unref(); })]);
  run.child.kill('SIGINT');
  if (await gone(7_500)) return;
  run.child.kill('SIGTERM');
  if (!await gone(2_500)) kill(run);
}
const workflow = readFileSync(new URL('../../.github/workflows/digital-me-coding-agent.yml', import.meta.url), 'utf8');
const linesOf = name => workflow.split(`- name: ${name}\n`)[1].split('\n        run: |\n')[1].split(/\n {0,8}\S/)[0].replace(/^ {10}/gm, '');
function place(t) {
  const folder = mkdtempSync(join(tmpdir(), 'coding-agent-handover-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const root = makeRepository(t, files);
  cpSync(root, join(folder, 'clean'), {recursive: true});
  writeFileSync(join(folder, 'job.json'), JSON.stringify(job));
  writeFileSync(join(folder, 'grant.json'), JSON.stringify(grantFor(job, openWorkspace(root).base)));
  const cwd = join(folder, 'runner');
  mkdirSync(cwd);
  symlinkSync(fileURLToPath(new URL('../..', import.meta.url)), join(cwd, 'agent'));
  symlinkSync(root, join(cwd, 'work'));
  const env = {RUNNER_TEMP: folder, GITHUB_STEP_SUMMARY: join(folder, 'summary.md'), GITHUB_OUTPUT: join(folder, 'output')};
  return {t, folder, root, cwd, env, out: join(folder, 'coding-job')};
}
function step({t, folder, cwd, env}, name, change = lines => lines) {
  const file = join(folder, 'step.sh');
  writeFileSync(file, change(linesOf(name)));
  const run = start('bash', ['-e', file], {cwd, env});
  t.after(() => kill(run));
  return run;
}
const codeJob = (at, endpoint, more = []) => step(at, 'Do the job', lines => [lines.trimEnd().replace('http://127.0.0.1:8080', endpoint), ...more].join(' '));
/** What the code job hands to the next ones, from the step after the work. */
async function outputsOf(at) {
  const {code, said} = await step(at, 'Say how the job ended').ended;
  assert.equal(code, 0, said);
  return Object.fromEntries(readFileSync(at.env.GITHUB_OUTPUT, 'utf8').trimEnd().split('\n').map(line => line.split('=')));
}

/** The publish step on a copy of the folder. `alter` changes the copy first. */
async function publishJob({folder, out}, {alter = () => {}, expected = json(join(out, 'result.json')).candidateSha256, changes = {}} = {}) {
  const at = mkdtempSync(join(folder, 'publish-')), copy = join(at, 'coding-job'), log = join(at, 'calls'), stub = join(at, 'stub.json'), summary = join(at, 'summary.md');
  cpSync(out, copy, {recursive: true});
  cpSync(join(folder, 'clean'), join(at, 'work'), {recursive: true});
  const checked = json(join(out, 'candidate.json'));
  writeFileSync(stub, JSON.stringify({checked, base: checked.base, log, changes}));
  writeFileSync(log, '');
  alter(copy);
  const {code, said} = await start(process.execPath, ['--import', preload, program('publish-entry'), join(folder, 'job.json'), copy, join(at, 'work')],
    {env: {EXPECTED_CANDIDATE: expected, DIGITAL_ME_APP_PRIVATE_KEY: key, CODING_AGENT_GITHUB_STUB: stub, GITHUB_STEP_SUMMARY: summary}}).ended;
  assert.ok(!said.includes('PRIVATE KEY'), 'the key is never shown');
  const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return {code, said, calls, writes: calls.filter(({method, path}) => method === 'POST' && !path.startsWith('/app/')), summary: existsSync(summary) ? readFileSync(summary, 'utf8') : ''};
}

test('the change that the code job checked is the one that goes into the signed draft', needs, async t => {
  const at = place(t), {endpoint} = await startModelStub(t, answers);
  const coded = await codeJob(at, endpoint).ended;
  assert.equal(coded.code, 0, coded.said);
  const candidate = json(join(at.out, 'candidate.json'));
  assert.deepEqual(await outputsOf(at), {status: 'ready', candidate: candidate.sha256});

  const {code, said, calls, writes, summary} = await publishJob(at);
  assert.equal(code, 0, said);
  assert.deepEqual(writes.map(({path}) => path), [`${ROOT}/git/refs`, '/graphql', `${ROOT}/pulls`]);
  const {input} = writes[1].sent.variables;
  assert.equal(input.expectedHeadOid, candidate.base);
  assert.deepEqual(input.fileChanges, {additions: candidate.files.map(({path, contents}) => ({path, contents})), deletions: []});
  assert.match(Buffer.from(input.fileChanges.additions[0].contents, 'base64').toString(), /Math\.ceil/);
  assert.ok(input.message.body.includes(candidate.sha256));
  assert.equal(writes[2].sent.draft, true);
  assert.ok(writes.every(({scoped}) => scoped), 'only the token for this one repository writes');
  assert.deepEqual([calls.at(-1).method, calls.at(-1).path], ['DELETE', '/installation/token'], 'the token is given back');
  assert.match(summary, /The draft is open/);

  await t.test('a changed, swapped, foreign or missing folder opens nothing', async () => {
    const edit = (name, change) => copy => { const value = json(join(copy, name)); change(value); writeFileSync(join(copy, name), JSON.stringify(value)); };
    const swapped = Buffer.from('export const pageCount = () => 42;\n');
    const cases = {
      'other contents': {alter: edit('candidate.json', value => { value.files[0].contents = swapped.toString('base64'); })},
      'another digest in the folder': {alter: edit('candidate.json', value => { value.sha256 = 'f'.repeat(64); })},
      'a whole other change': {alter: copy => {
        // Everything in the folder fits together. Only the digest from the job's output tells.
        const work = mkdtempSync(join(at.folder, 'other-'));
        cpSync(join(at.folder, 'clean'), work, {recursive: true});
        const other = openWorkspace(work);
        writeFileSync(join(work, 'src/pages.mjs'), swapped);
        const whole = other.candidate();
        writeFileSync(join(copy, 'candidate.json'), JSON.stringify(whole));
        edit('result.json', value => { value.candidateSha256 = whole.sha256; })(copy);
      }},
      'the folder of another job': {alter: edit('result.json', value => { value.job.id = 'mission-coding-2'; })},
      'a job that did not end well': {alter: edit('result.json', value => { value.status = 'stopped'; })},
      'no change in the folder': {alter: copy => rmSync(join(copy, 'candidate.json'))},
      'no folder': {alter: copy => rmSync(copy, {recursive: true})},
      'no digest from the job': {expected: ''},
      'the digest of another run': {expected: 'e'.repeat(64)},
    };
    for (const [name, options] of Object.entries(cases)) {
      const refused = await publishJob(at, options);
      assert.equal(refused.code, 1, name);
      assert.deepEqual(refused.writes, [], name);
      assert.match(refused.said, /No draft was opened: /, name);
      assert.match(refused.summary, /No draft was opened/, name);
    }
  });

  await t.test('a commit that GitHub did not sign, and a publication that breaks off, leave a report and no draft', async () => {
    for (const changes of [{commit: {commit: {verification: {verified: false, reason: 'unsigned'}}}}, {cutOff: true}]) {
      const stopped = await publishJob(at, {changes});
      assert.equal(stopped.code, 1);
      assert.match(stopped.summary, /No draft was opened[\s\S]*digital-me\/code-/);
      assert.equal(stopped.calls.at(-1).path, '/installation/token');
    }
  });
});

test('a job that goes wrong leaves its report and nothing that could be published', needs, async t => {
  const ends = {
    'no model server': {endpoint: 'http://127.0.0.1:9', reason: /model server does not answer/},
    'an answer that nobody can read': {script: () => ({body: 'not an answer', status: 200}), reason: /model|answer/i},
    'a model that only talks': {script: () => ({text: 'I would change the file.'}), reason: /no tool call/},
    'too many steps': {script: (_, at) => call('search', {text: `word ${at}`}), more: ['--steps', '3'], reason: /within 3 steps/},
    'a run that is cancelled': {script: () => ({text: 'x', hang: true}), cancelled: true, reason: /stopped/},
  };
  for (const [name, {endpoint, script, more, cancelled, reason}] of Object.entries(ends)) {
    const at = place(t), run = codeJob(at, endpoint ?? (await startModelStub(t, script)).endpoint, more);
    if (cancelled) {
      for (let waited = 0; !run.said().includes('"type":"box"'); waited += 1) {
        assert.ok(run.child.exitCode === null && run.child.signalCode === null && waited < 1_500, `the job did not start: ${run.said()}`);
        await new Promise(resolve => { setTimeout(resolve, 20); });
      }
      await cancel(run);
    }
    const {code, said} = await run.ended;
    assert.equal(code, 1, `${name}: ${said}`);
    assert.deepEqual(readdirSync(at.out).sort(), ['journal.jsonl', 'report.md', 'result.json'], name);
    const result = json(join(at.out, 'result.json'));
    assert.equal(result.status, 'stopped', name);
    assert.match(result.reason, reason, name);
    assert.equal(result.candidateSha256, null, name);
    assert.deepEqual(await outputsOf(at), {status: 'stopped', candidate: ''}, name);
    assert.match(readFileSync(at.env.GITHUB_STEP_SUMMARY, 'utf8'), /^## The job stopped/, name);
  }
});
