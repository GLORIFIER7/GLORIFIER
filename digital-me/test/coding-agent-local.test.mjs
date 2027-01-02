import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {runCli} from '../../scripts/glorifier-cli.mjs';
import {readLocalCommand, runLocal} from '../src/coding-agent/local.mjs';
import {call, startModelStub} from './fixtures/coding-agent-model-stub.mjs';
import {makeRepository, withOtherGit} from './fixtures/coding-agent-repository.mjs';

const cli = fileURLToPath(new URL('../../scripts/glorifier-cli.mjs', import.meta.url));
const sealed = spawnSync('bwrap', ['--unshare-all', '--unshare-user', '--ro-bind', '/', '/', 'true']).status === 0;
const needs = {skip: sealed ? false : 'bubblewrap is not available on this machine'};
const files = {
  'src/pages.mjs': 'export const pageCount = (total, size) => Math.floor(total / size);\n', 'README.md': 'Pages\n', '.gitignore': 'node_modules/\n',
  'src/pages.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {one} from 'tiny';\nimport {pageCount} from './pages.mjs';\ntest('counts', () => assert.equal(pageCount(10, 5), 2 * one));\n",
};
const script = [
  call('edit_file', {path: 'src/pages.mjs', old_text: 'Math.floor', new_text: 'Math.ceil'}),
  call('edit_file', {path: 'src/pages.test.mjs', old_text: 'pageCount(10, 5), 2 * one', new_text: 'pageCount(11, 5), 3 * one'}),
  call('finish', {title: 'Count a partly filled page', summary: 'pageCount rounds up now.'}),
];
function project(t) {
  const root = makeRepository(t, files);
  mkdirSync(join(root, 'node_modules/tiny'), {recursive: true});
  writeFileSync(join(root, 'node_modules/tiny/package.json'), '{"name":"tiny","type":"module","exports":"./index.js"}');
  writeFileSync(join(root, 'node_modules/tiny/index.js'), 'export const one = 1;\n');
  return root;
}
async function start(t, root, {args = [], answer = 'n', answers = script} = {}) {
  const {endpoint} = await startModelStub(t, answers), lines = [], asked = [];
  const code = await runLocal(['fix', 'pageCount(11, 5) must be 3', '--model', endpoint, ...args], {
    cwd: join(root, 'src'), output: line => lines.push(line), error: line => lines.push(line), ask: async question => { asked.push(question); return answer; },
  });
  return {code, asked, text: lines.join('\n')};
}
const worktrees = root => execFileSync('git', ['-C', root, 'worktree', 'list'], {encoding: 'utf8'}).trim().split('\n').length;

test('reads the command and explains a wrong one', () => {
  assert.deepEqual(readLocalCommand(['fix', 'Count the last page', '--check', 'npm run lint', '--apply']),
    {kind: 'fix', goal: 'Count the last page', model: 'http://127.0.0.1:8080', checks: ['npm run lint'], apply: true, json: false});
  for (const args of [[], ['fix'], ['deploy', 'Put it live right now'], ['fix', 'a', 'b'], ['fix', 'Count the last page', '--push']]) assert.throws(() => readLocalCommand(args), /glorifier code/, args.join(' '));
});

test('shows a checked change and leaves the files alone until the person says yes', needs, async t => {
  const root = project(t);
  writeFileSync(join(root, 'README.md'), 'Pages, being edited\n');
  const {code, asked, text} = await start(t, root);
  assert.equal(code, 0, text);
  assert.match(text, /Your uncommitted changes/);
  assert.match(text, /edit_file src\/pages\.mjs/);
  assert.match(text, /\+.*Math\.ceil/);
  assert.match(text, /new tests fail without the change: passed/);
  assert.equal(asked.length, 1);
  assert.match(readFileSync(join(root, 'src/pages.mjs'), 'utf8'), /Math\.floor/);
  assert.equal(worktrees(root), 1, 'the second checkout is gone');
  const [, patch] = /kept in (\S+\.patch)/.exec(text);
  assert.ok(existsSync(patch));
});

test('puts the change into the files on a yes, beside the work of the person', needs, async t => {
  const root = project(t);
  writeFileSync(join(root, 'README.md'), 'Pages, being edited\n');
  const {code, text} = await start(t, root, {answer: 'y'});
  assert.equal(code, 0, text);
  assert.match(readFileSync(join(root, 'src/pages.mjs'), 'utf8'), /Math\.ceil/);
  assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), 'Pages, being edited\n');
  assert.equal(execFileSync('git', ['-C', root, 'log', '--oneline'], {encoding: 'utf8'}).trim().split('\n').length, 1, 'no commit was made');
});

test('changes nothing when the change no longer fits the files', needs, async t => {
  const root = project(t);
  writeFileSync(join(root, 'src/pages.mjs'), 'export const pageCount = () => 0;\n');
  const {code, text} = await start(t, root, {args: ['--apply']});
  assert.equal(code, 1);
  assert.match(text, /does not fit/);
  assert.equal(readFileSync(join(root, 'src/pages.mjs'), 'utf8'), 'export const pageCount = () => 0;\n');
  assert.match(readFileSync(join(root, 'src/pages.test.mjs'), 'utf8'), /pageCount\(10, 5\)/, 'not half of it either');
});

test('takes the second checkout away when it is stopped or its terminal is closed', needs, async t => {
  await Promise.all(['SIGINT', 'SIGTERM', 'SIGHUP'].map(async signal => {
    const root = project(t), {endpoint} = await startModelStub(t, [call('read_file', {path: 'README.md'}), {hang: true}]);
    const child = spawn(process.execPath, [cli, 'code', 'fix', 'pageCount(11, 5) must be 3', '--model', endpoint], {cwd: root, stdio: ['ignore', 'pipe', 'inherit']});
    child.stdout.on('data', part => { if (String(part).includes('read_file')) child.kill(signal); });
    const [code] = await once(child, 'exit');
    assert.equal(code, 1, signal);
    assert.equal(worktrees(root), 1, signal);
  }));
});

test('asks on a real terminal, and takes only a yes for a yes', {skip: needs.skip || (spawnSync('script', ['--version']).status === 0 ? false : 'script is not available on this machine')}, async t => {
  const answers = {'y\n': true, 'n\n': false, '\n': false, 'Ctrl+C': false, 'Ctrl+D': false, 'the window is closed': false};
  await Promise.all(Object.entries(answers).map(async ([answer, applied]) => {
    const root = project(t), {endpoint} = await startModelStub(t, script);
    const command = `"${process.execPath}" "${cli}" code fix "pageCount(11, 5) must be 3" --model ${endpoint}`;
    const terminal = spawn('script', ['-qec', command, '/dev/null'], {cwd: root, stdio: ['pipe', 'pipe', 'inherit']});
    let text = '', asked = false;
    terminal.stdout.on('data', part => {
      text += part;
      if (asked || !text.includes('[y/N]')) return;
      asked = true;
      if (answer === 'the window is closed') terminal.kill('SIGKILL');
      else terminal.stdin.write({'Ctrl+C': '\x03', 'Ctrl+D': '\x04'}[answer] ?? answer);
    });
    await once(terminal, 'close');
    for (let wait = 0; worktrees(root) > 1 && wait < 50; wait++) await setTimeout(100);
    assert.equal(worktrees(root), 1, `${answer}: the second checkout is gone`);
    assert.match(readFileSync(join(root, 'src/pages.mjs'), 'utf8'), applied ? /Math\.ceil/ : /Math\.floor/, answer);
    if (answer !== 'the window is closed') assert.match(text, applied ? /The change is in your files/ : /Your files are as they were\. The change is kept in /, answer);
  }));
});

test('speaks JSON lines to an editor and never asks there', needs, async t => {
  const root = project(t);
  const {code, asked, text} = await start(t, root, {args: ['--json']});
  assert.equal(code, 0, text);
  assert.equal(asked.length, 0);
  const events = text.split('\n').map(JSON.parse);
  assert.equal(events[0].type, 'started');
  const end = events.at(-1);
  assert.deepEqual([end.type, end.status, end.files], ['ended', 'ready', ['src/pages.mjs', 'src/pages.test.mjs']]);
  assert.match(readFileSync(end.patch, 'utf8'), /Math\.ceil/);
});

test('is a command of the glorifier tool, and says what is missing', async t => {
  const lines = [], take = line => lines.push(line);
  assert.equal(await runCli(['code', 'deploy', 'Put it live right now'], {}, take, take), 2);
  assert.match(lines.join('\n'), /glorifier code <fix\|feature/);
  assert.equal(await runCli(['--help'], {}, take, take), 0);
  assert.match(lines.at(-1), /glorifier code/);
  const root = project(t), silent = [];
  const code = await runLocal(['fix', 'pageCount(11, 5) must be 3', '--model', 'http://127.0.0.1:9'], {cwd: root, output: line => silent.push(line), error: line => silent.push(line), ask: async () => 'n'});
  assert.equal(code, 1);
  assert.match(silent.join('\n'), sealed ? /model server/i : /sealed box/);
  assert.equal(worktrees(root), 1);
  assert.ok(!readdirSync(root).includes('.glorifier'));
});

test('never runs a program called git that stands in front of the real one', needs, t => {
  const root = project(t), {path, ran} = withOtherGit(t);
  const {status, stderr} = spawnSync(process.execPath, [cli, 'code', 'fix', 'pageCount(11, 5) must be 3', '--model', 'http://127.0.0.1:9'], {cwd: root, encoding: 'utf8', env: {...process.env, PATH: path}});
  assert.equal(status, 1);
  assert.match(stderr, /model server/i);
  assert.ok(!ran());
});

test('says that the npm package does not hold the agent', t => {
  const folder = mkdtempSync(join(tmpdir(), 'glorifier-package-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  mkdirSync(join(folder, 'scripts'));
  copyFileSync(new URL('../../scripts/glorifier-cli.mjs', import.meta.url), join(folder, 'scripts/glorifier-cli.mjs'));
  const {status, stderr} = spawnSync(process.execPath, [join(folder, 'scripts/glorifier-cli.mjs'), 'code', 'fix', 'Count the last page'], {encoding: 'utf8'});
  assert.equal(status, 1);
  assert.match(stderr, /^glorifier code works from a checkout of the GLORIFIER repository/);
});
