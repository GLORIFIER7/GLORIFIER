import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createSandbox, sandboxArguments} from '../src/coding-agent/sandbox.mjs';
import {openWorkspace} from '../src/coding-agent/workspace.mjs';
import {makeRepository} from './fixtures/coding-agent-repository.mjs';

// The sealed box needs bubblewrap and user namespaces. Where a machine has neither, the tests
// that run commands are skipped; the agent itself refuses to run any command there.
const sealed = spawnSync('bwrap', ['--unshare-all', '--unshare-user', '--ro-bind', '/', '/', 'true']).status === 0;
const needs = {skip: sealed ? false : 'bubblewrap is not available on this machine'};
function box(t, files = {}) {
  const root = makeRepository(t, {'a.txt': 'one\n', ...files});
  const workspace = openWorkspace(root);
  return {root, workspace, sandbox: createSandbox({workspace})};
}

test('seals a command off from the network, other processes, settings and privileges', () => {
  const args = sandboxArguments({copy: '/tmp/copy', objects: '/repo/.git/objects', node: '/opt/tools/bin/node', modules: '/repo/node_modules'});
  for (const flag of ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--clearenv']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--cap-drop') + 1], 'ALL');
  assert.ok(!args.includes('--share-net'));
  const mounts = args.flatMap((arg, at) => /^--(?:dev-|ro-)?bind(?:-try)?$/.test(arg) ? [[arg, args[at + 1]]] : []);
  assert.deepEqual(mounts.filter(([kind]) => kind === '--bind'), [['--bind', '/tmp/copy']], 'only the copy can be written');
  for (const [, source] of mounts) assert.ok(!/^\/(?:home|root|run|var|proc|sys)?$/.test(source), `mounts ${source}`);
});

test('runs a command on a copy, so the workspace never changes', needs, async t => {
  const {root, sandbox} = box(t);
  const result = await sandbox.run('cat a.txt; echo two > a.txt; cat a.txt; echo err >&2; exit 3');
  assert.equal(result.exitCode, 3);
  assert.equal((await sandbox.run('false | tail -1')).exitCode, 1, 'a pipe does not hide a failure');
  assert.equal(result.timedOut, false);
  assert.match(result.output, /^one\ntwo\nerr\n$/);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\n');
});

test('shows the command what the job changed, and can swap in other contents', needs, async t => {
  const {workspace, sandbox} = box(t, {'src/b.txt': 'b\n'});
  workspace.edit({path: 'a.txt', old_text: 'one', new_text: 'new'});
  assert.equal((await sandbox.run('cat a.txt')).output, 'new\n');
  const swapped = await sandbox.run('cat a.txt; ls src; git status --short | wc -l', {replace: new Map([['a.txt', Buffer.from('one\n')], ['src/b.txt', null]])});
  assert.match(swapped.output, /^one\n/);
  assert.doesNotMatch(swapped.output, /b\.txt/);
});

test('proves the walls before any command runs, and finds no way out', needs, async t => {
  const {sandbox} = box(t);
  process.env.CODING_AGENT_CANARY = 'must-not-pass';
  t.after(() => delete process.env.CODING_AGENT_CANARY);
  assert.deepEqual(await sandbox.probe(), {ok: true, failures: []});
  const look = await sandbox.run('env; id -u; ls /home /root /run 2>&1; cat /proc/net/route | wc -l');
  assert.doesNotMatch(look.output, /CANARY|must-not-pass/);
});

test('stops a command that runs too long, with everything it started', needs, async t => {
  const {sandbox} = box(t);
  const mark = `coding-agent-${process.pid}-${Date.now()}`;
  const result = await sandbox.run(`(exec -a ${mark} sleep 30) & echo started; sleep 30`, {timeoutMs: 700});
  assert.equal(result.timedOut, true);
  assert.match(result.output, /started/);
  const running = readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).map(pid => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { return ''; } });
  assert.ok(!running.some(line => line.startsWith(mark)));
});

test('keeps the start and the end of a long output and leaves nothing behind', needs, async t => {
  const {sandbox} = box(t);
  const own = mkdtempSync(join(tmpdir(), 'coding-agent-own-')), shared = process.env.TMPDIR;
  process.env.TMPDIR = own;
  t.after(() => {
    if (shared === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = shared;
    rmSync(own, {recursive: true, force: true});
  });
  const result = await sandbox.run('echo first; seq 1 200000; echo last');
  assert.ok(result.output.length < 20_000);
  assert.match(result.output, /^first\n1\n2\n[\s\S]*left out[\s\S]*200000\nlast\n$/);
  assert.deepEqual(readdirSync(own), []);
});

test('links installed packages read-only', needs, async t => {
  const {root, sandbox} = box(t, {'.gitignore': 'node_modules\n'});
  mkdirSync(join(root, 'node_modules/tiny'), {recursive: true});
  writeFileSync(join(root, 'node_modules/tiny/index.js'), 'module.exports = 42;\n');
  const result = await sandbox.run('node -p "require(\'tiny\')"; touch node_modules/tiny/x 2>/dev/null || echo closed');
  assert.match(result.output, /^42\nclosed\n$/);
});

test('fails closed without the sealed box', async t => {
  const {workspace} = box(t);
  const sandbox = createSandbox({workspace, bwrap: '/nonexistent/bwrap'});
  const probe = await sandbox.probe();
  assert.equal(probe.ok, false);
  await assert.rejects(sandbox.run('echo hi'), /sealed box/);
  assert.equal(existsSync(join(workspace.root, 'hi')), false);
});
