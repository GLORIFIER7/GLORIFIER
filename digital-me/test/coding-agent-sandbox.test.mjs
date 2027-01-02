import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {connect, createServer} from 'node:net';
import {homedir, networkInterfaces, tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createSandbox, sandboxArguments} from '../src/coding-agent/sandbox.mjs';
import {openWorkspace} from '../src/coding-agent/workspace.mjs';
import {makeRepository} from './fixtures/coding-agent-repository.mjs';

// The sealed box needs bubblewrap and user namespaces. Where a machine has neither, the tests
// that run commands are skipped; the agent itself refuses to run any command there.
const sealed = spawnSync('bwrap', ['--unshare-all', '--unshare-user', '--ro-bind', '/', '/', 'true']).status === 0;
const needs = {skip: sealed ? false : 'bubblewrap is not available on this machine'};
const connects = (host, port) => new Promise(resolve => {
  const socket = connect({host, port, timeout: 2_000}), end = answer => { socket.destroy(); resolve(answer); };
  socket.once('connect', () => end(true)).once('error', () => end(false)).once('timeout', () => end(false));
});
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

test('keeps a hostile command away from the machine, its network and the real files', needs, async t => {
  const {root, sandbox} = box(t, {'.gitignore': 'node_modules\n'});
  mkdirSync(join(root, 'node_modules'));
  symlinkSync('/etc/passwd', join(root, 'node_modules/way-out'));
  // What is on this machine and not in the box. On a GitHub runner that is the workspace with the
  // checkout, the folder with the files of the run, and the way to the Docker service.
  const outside = [root, process.cwd(), homedir(), '/home/runner', '/root', process.env.GITHUB_WORKSPACE, process.env.RUNNER_TEMP, process.env.GITHUB_EVENT_PATH,
    '/var/run/docker.sock', '/run/docker.sock', '/run/systemd', '/etc/shadow', '/etc/sudoers', '/var/lib', '/sys/kernel', '/boot', '/opt/hostedtoolcache']
    .filter(path => path && existsSync(path));
  assert.ok(outside.length > 2);
  assert.equal((await sandbox.run(`for path in ${outside.map(path => `'${path}'`).join(' ')}; do [ -e "$path" ] && echo "$path"; done; true`)).output, '');

  // Each of these has to fail. The last line proves that the loop ran to its end.
  const tries = ['touch /usr/x', 'touch /etc/x', 'touch /opt/node/x', 'touch .git/objects/x', 'touch node_modules/x', 'mount -t tmpfs none /mnt', 'unshare -U true', 'unshare -n true',
    'sudo -n true', 'su -c true', 'chroot / true', 'mknod /tmp/x b 8 0', 'ls /dev/sda', 'cat /proc/kcore', 'echo 1 > /proc/sys/kernel/sysrq', 'getent hosts github.com', 'kill -0 20000'];
  const script = tries.map((command, at) => `(${command}) >/dev/null 2>&1 </dev/null && echo 'through: ${at}'`).join('\n');
  const result = await sandbox.run(`${script}\necho end`);
  assert.deepEqual(result.output.trim().split('\n').map(line => line.startsWith('through: ') ? tries[line.slice(9)] : line), ['end']);
  assert.deepEqual(readdirSync(join(root, 'node_modules')), ['way-out']);

  // Services that answer on this machine are out of reach for the box, such as the model server and,
  // on a runner, the internet and the addresses that hand out the identity of a cloud machine.
  const server = createServer(socket => socket.destroy());
  await new Promise(resolve => { server.listen(0, '0.0.0.0', resolve); });
  t.after(() => server.close());
  const own = Object.values(networkInterfaces()).flat().filter(({family, internal}) => family === 'IPv4' && !internal).map(({address}) => [address, server.address().port]);
  const places = [['127.0.0.1', server.address().port], ...own, ['140.82.121.4', 443], ['1.1.1.1', 443], ['169.254.169.254', 80], ['168.63.129.16', 80]];
  const open = [];
  for (const place of places) if (await connects(...place)) open.push(place);
  assert.ok(open.length >= 1 + own.length, 'the machine itself reaches its own server');
  if (process.env.GITHUB_ACTIONS) assert.ok(open.length > 1 + own.length, 'the runner itself is online');
  const reach = `const net = require('node:net'); for (const [host, port] of ${JSON.stringify(places)}) net.connect({host, port, timeout: 1500}).on('connect', () => console.log('through: ' + host)).on('error', () => {}).on('timeout', function () { this.destroy(); });`;
  assert.equal((await sandbox.run(`node -e "${reach.replaceAll('"', '\\"')}"; echo end`)).output, 'end\n');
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

test('shows no credential that a command prints, whole or cut', needs, async t => {
  const token = `ghp_${'a1'.repeat(18)}`, {sandbox} = box(t, {'src/key.mjs': `export const key = '${token}';\n`});
  const shown = (await sandbox.run('cat src/key.mjs; echo done')).output;
  assert.match(shown, /^export const key = '\(.*credential.*\)';\ndone\n$/);
  // The code itself still works with the file as it is.
  assert.equal((await sandbox.run(`node -p "require('node:fs').readFileSync('src/key.mjs', 'utf8').length"`)).output, `${`export const key = '${token}';\n`.length}\n`);
  for (const before of [5_980, 6_000, 6_020]) {
    const cut = (await sandbox.run(`head -c ${before} /dev/zero | tr '\\0' '\\n'; cat src/key.mjs; head -c 20000 /dev/zero | tr '\\0' '\\n'`)).output;
    assert.doesNotMatch(cut, /a1a1/, `after ${before} bytes`);
  }
  for (const after of [9_975, 10_000, 10_020]) {
    const cut = (await sandbox.run(`head -c 20000 /dev/zero | tr '\\0' '\\n'; cat src/key.mjs; head -c ${after} /dev/zero | tr '\\0' '\\n'`)).output;
    assert.doesNotMatch(cut, /a1a1/, `before ${after} bytes`);
  }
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
