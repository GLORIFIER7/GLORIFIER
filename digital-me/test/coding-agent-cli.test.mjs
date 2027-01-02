import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {readJob} from '../src/coding-agent/job.mjs';
import {openWorkspace} from '../src/coding-agent/workspace.mjs';
import {grantFor} from './fixtures/coding-agent-grant.mjs';
import {call, startModelStub} from './fixtures/coding-agent-model-stub.mjs';
import {makeRepository} from './fixtures/coding-agent-repository.mjs';

const sealed = spawnSync('bwrap', ['--unshare-all', '--unshare-user', '--ro-bind', '/', '/', 'true']).status === 0;
const cli = fileURLToPath(new URL('../src/coding-agent/cli.mjs', import.meta.url));
const valid = {id: 'mission-coding-1', kind: 'fix', goal: 'pageCount(11, 5) must be 3.'};

test('accepts only a complete and plain job', () => {
  assert.deepEqual(readJob(valid), {...valid, checks: [], base: null, issue: null});
  assert.deepEqual(readJob({...valid, checks: ['npm run test:architecture', 'node --test src/a.test.mjs']}).checks.length, 2);
  for (const change of [{id: '../x'}, {kind: 'deploy'}, {goal: 'short'}, {goal: 'x'.repeat(4001)}, {goal: 'with \u0000 inside it'}, {checks: ['curl example.com']},
    {checks: ['npm run test && rm -rf /']}, {checks: Array(4).fill('npm run lint')}, {base: 'main'}, {issue: '5'}, {extra: true}]) {
    assert.throws(() => readJob({...valid, ...change}), /job/i, JSON.stringify(change));
  }
});

test('does a job from the command line and leaves the evidence', {skip: sealed ? false : 'bubblewrap is not available on this machine'}, async t => {
  const root = makeRepository(t, {
    'src/pages.mjs': 'export const pageCount = (total, size) => Math.floor(total / size);\n',
    'src/pages.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {pageCount} from './pages.mjs';\ntest('counts', () => assert.equal(pageCount(10, 5), 2));\n",
  });
  const {endpoint} = await startModelStub(t, [
    call('read_file', {path: 'src/pages.mjs'}),
    call('edit_file', {path: 'src/pages.mjs', old_text: 'Math.floor', new_text: 'Math.ceil'}),
    call('edit_file', {path: 'src/pages.test.mjs', old_text: 'assert.equal(pageCount(10, 5), 2)', new_text: 'assert.equal(pageCount(11, 5), 3)'}),
    call('run_command', {command: 'node --test src/pages.test.mjs'}),
    call('finish', {title: 'Count a partly filled page', summary: 'pageCount rounds up now.'}),
  ]);
  const folder = mkdtempSync(join(tmpdir(), 'coding-agent-cli-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  writeFileSync(join(folder, 'job.json'), JSON.stringify(valid));
  writeFileSync(join(folder, 'grant.json'), JSON.stringify(grantFor(valid, openWorkspace(root).base)));
  const run = await new Promise(resolve => {
    const child = spawn(process.execPath, [cli, '--job', join(folder, 'job.json'), '--grant', join(folder, 'grant.json'), '--repository', root, '--model', endpoint, '--out', join(folder, 'out')]);
    let stdout = '', stderr = '';
    child.stdout.on('data', part => { stdout += part; });
    child.stderr.on('data', part => { stderr += part; });
    child.on('close', code => resolve({code, stdout, stderr}));
  });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(readdirSync(join(folder, 'out')).sort(), ['candidate.json', 'change.diff', 'journal.jsonl', 'report.md', 'result.json']);
  const result = JSON.parse(readFileSync(join(folder, 'out/result.json'), 'utf8'));
  assert.equal(result.status, 'ready');
  assert.equal(result.candidateSha256, JSON.parse(readFileSync(join(folder, 'out/candidate.json'), 'utf8')).sha256);
  assert.match(readFileSync(join(folder, 'out/change.diff'), 'utf8'), /^\+.*Math\.ceil/m);
  const events = run.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(({type}) => type === 'step').map(({tool}) => tool), ['read_file', 'edit_file', 'edit_file', 'run_command', 'finish']);
  assert.equal(events.at(-1).type, 'ended');
  const shown = events.filter(({type}) => type === 'change');
  assert.deepEqual(shown, [{type: 'change', sha256: result.candidateSha256, diff: readFileSync(join(folder, 'out/change.diff'), 'utf8')}], 'who reads the log sees the change before it is approved');
  assert.ok(run.stdout.trim().split('\n').every(line => line.startsWith('{')), 'no line of the change stands at the start of a line, where GitHub would read it as a command');
});

test('explains how to use the command', () => {
  const run = spawnSync(process.execPath, [cli, '--nonsense'], {encoding: 'utf8'});
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--job .*--grant .*--repository .*--model .*--out/);
});

test('refuses a limit that it cannot read, before it makes anything', t => {
  const folder = mkdtempSync(join(tmpdir(), 'coding-agent-cli-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  writeFileSync(join(folder, 'job.json'), JSON.stringify(valid));
  writeFileSync(join(folder, 'grant.json'), '{}');
  const root = makeRepository(t, {'a.mjs': 'a\n'}), out = join(folder, 'out');
  for (const limit of ['--steps=0', '--minutes=0', '--steps=ten', '--minutes=-5', '--steps=', '--minutes=10000']) {
    const run = spawnSync(process.execPath, [cli, '--job', join(folder, 'job.json'), '--grant', join(folder, 'grant.json'), '--repository', root, '--model', 'http://127.0.0.1:9', '--out', out, limit], {encoding: 'utf8'});
    assert.equal(run.status, 2, limit);
    assert.match(run.stderr, /--(?:steps|minutes) has to be a whole number from 1 to 9999/, limit);
    assert.ok(!readdirSync(folder).includes('out'), limit);
  }
});
