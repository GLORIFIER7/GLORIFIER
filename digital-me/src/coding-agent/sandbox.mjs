import {spawn} from 'node:child_process';
import {constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {withoutCredentials} from './policy.mjs';

// Runs commands, and with them code that a model wrote, in a sealed box made by bubblewrap:
// no network, no settings or secrets of the machine, no privileges, no other processes, and a
// throwaway copy of the files. Edits are made through the workspace only, so what a command
// writes is dropped with its copy. Without a proven box no command runs at all.
const HEAD_BYTES = 6_000, TAIL_BYTES = 10_000;
const WORK = '/work', NODE = '/opt/node';
const ENV = {
  PATH: `${NODE}/bin:/usr/bin:/bin`, HOME: '/home/agent', LANG: 'C.UTF-8', CI: 'true', TERM: 'dumb', NO_COLOR: '1',
  npm_config_offline: 'true', npm_config_update_notifier: 'false',
};

/** The complete command line of the box. Only `copy` and the empty folders /tmp and /home/agent can be written. */
export function sandboxArguments({copy, objects, node = process.execPath, modules}) {
  const npm = join(dirname(dirname(node)), 'lib/node_modules/npm');
  return [
    '--unshare-all', '--unshare-user', '--uid', '1000', '--gid', '1000', '--disable-userns',
    '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--hostname', 'box', '--clearenv',
    ...Object.entries(ENV).flatMap(([name, value]) => ['--setenv', name, value]),
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    ...['ld.so.cache', 'ld.so.conf', 'ld.so.conf.d', 'alternatives', 'passwd', 'group', 'nsswitch.conf', 'hosts', 'ssl/certs', 'mime.types']
      .flatMap(name => ['--ro-bind-try', `/etc/${name}`, `/etc/${name}`]),
    '--ro-bind', node, `${NODE}/bin/node`, '--ro-bind-try', npm, `${NODE}/lib/node_modules/npm`,
    '--symlink', '../lib/node_modules/npm/bin/npm-cli.js', `${NODE}/bin/npm`,
    '--symlink', '../lib/node_modules/npm/bin/npx-cli.js', `${NODE}/bin/npx`,
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/home/agent',
    '--size', String(1024 ** 3), '--tmpfs', '/tmp', // NOSONAR -- a private, empty folder inside the box, not the shared one of the machine.
    '--bind', copy, WORK,
    ...(objects ? ['--ro-bind', objects, `${WORK}/.git/objects`] : []),
    ...(modules ? ['--ro-bind', modules, `${WORK}/node_modules`] : []),
    '--remount-ro', '/', '--chdir', WORK,
  ];
}

// Runs inside the box and answers with every wall it could get through.
const PROBE = `
const fs = require('node:fs'), net = require('node:net');
const [port, canary, root, names] = process.argv.slice(1), failures = [];
const status = fs.readFileSync('/proc/self/status', 'utf8');
if (!/^CapEff:\\s*0+$/m.test(status)) failures.push('privileges');
if (!/^NoNewPrivs:\\s*1$/m.test(status)) failures.push('new privileges');
if (Object.keys(process.env).some(name => !names.split(',').includes(name))) failures.push('settings');
if (fs.existsSync(canary) || fs.existsSync(root)) failures.push('outside files');
if (fs.readdirSync('/proc').filter(name => /^[0-9]+$/.test(name)).length > 8) failures.push('other processes');
try { fs.writeFileSync('/usr/coding-agent-probe', ''); failures.push('system files'); } catch {}
const reach = (host, port) => new Promise(done => {
  const socket = net.connect({host, port, timeout: 1500});
  socket.once('connect', () => { failures.push('network ' + host); socket.destroy(); done(); });
  for (const event of ['error', 'timeout']) socket.once(event, () => { socket.destroy(); done(); });
});
Promise.all([reach('127.0.0.1', Number(port)), reach('1.1.1.1', 443)]).then(() => console.log(JSON.stringify(failures)));
`;

function collector() {
  let head = Buffer.alloc(0), tail = Buffer.alloc(0), total = 0;
  return {
    add(chunk) {
      total += chunk.length;
      const room = HEAD_BYTES - head.length;
      if (room > 0) { head = Buffer.concat([head, chunk.subarray(0, room)]); chunk = chunk.subarray(room); }
      if (chunk.length) tail = Buffer.concat([tail, chunk]).subarray(-TAIL_BYTES);
    },
    /** What the command printed, without credentials: the model reads this, and read_file would not show them either. */
    text() {
      if (total === head.length + tail.length) return withoutCredentials(Buffer.concat([head, tail]).toString('utf8'));
      // Half a credential has no known form any more, so a word that the cut went through goes as a whole.
      const start = head.toString('utf8').replace(/\S{1,300}$/, ''), end = tail.toString('utf8').replace(/^\S{1,300}/, '');
      const missing = total - Buffer.byteLength(start) - Buffer.byteLength(end);
      return `${withoutCredentials(start)}\n(${missing} bytes are left out here)\n${withoutCredentials(end)}`;
    },
  };
}

/** `modules` is the folder of installed packages. They stay readable and can't be changed. */
export function createSandbox({workspace, bwrap = 'bwrap', modules: installed = join(workspace.root, 'node_modules')}) {
  const {root, base, gitPlaces} = workspace;
  const present = path => existsSync(path) ? path : null;

  function copyFiles(replace, {modules, objects}) {
    const copy = mkdtempSync(join(tmpdir(), 'coding-agent-copy-'));
    const made = new Set();
    const place = path => {
      const target = join(copy, path), folder = dirname(target);
      if (!made.has(folder)) { mkdirSync(folder, {recursive: true}); made.add(folder); }
      return target;
    };
    for (const path of workspace.files()) {
      if (replace.has(path)) continue;
      const source = join(root, path);
      if (lstatSync(source).isSymbolicLink()) symlinkSync(readlinkSync(source), place(path));
      else copyFileSync(source, place(path), constants.COPYFILE_FICLONE);
    }
    for (const [path, contents] of replace) if (contents !== null) writeFileSync(place(path), contents);
    if (modules) mkdirSync(join(copy, 'node_modules'), {recursive: true});
    if (objects) {
      // A git folder without the settings, remotes or hooks of the real one.
      for (const folder of ['objects', 'refs/heads']) mkdirSync(join(copy, '.git', folder), {recursive: true});
      writeFileSync(join(copy, '.git/HEAD'), `${base}\n`);
      writeFileSync(join(copy, '.git/config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n');
      for (const name of ['index', 'shallow']) if (existsSync(gitPlaces[name])) copyFileSync(gitPlaces[name], join(copy, '.git', name));
    }
    return copy;
  }

  async function execute(command, {timeoutMs, signal, replace = new Map()}) {
    const mounts = {modules: present(installed), objects: present(gitPlaces.objects)};
    const copy = copyFiles(replace, mounts);
    const started = Date.now();
    try {
      return await new Promise((resolve, reject) => {
        // Files of at most 1 GB and no memory dumps. When memory runs out, the command ends first,
        // never the model that waits for it.
        const limits = ['--core=0', `--fsize=${1024 ** 3}`, 'choom', '-n', '900', '--'];
        const child = spawn('prlimit', [...limits, bwrap, ...sandboxArguments({copy, ...mounts}), '--', ...command], {
          env: {PATH: '/usr/bin:/bin'}, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
        });
        const output = collector();
        let timedOut = false;
        const stop = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has already ended */ } };
        const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
        signal?.addEventListener('abort', stop, {once: true});
        if (signal?.aborted) stop();
        child.stdout.on('data', chunk => output.add(chunk));
        child.stderr.on('data', chunk => output.add(chunk));
        child.once('error', reject);
        child.once('close', (code, killed) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', stop);
          resolve({exitCode: code ?? 128, signal: killed, timedOut, output: output.text(), durationMs: Date.now() - started});
        });
      });
    } finally { rmSync(copy, {recursive: true, force: true}); }
  }

  async function probe() {
    const outside = mkdtempSync(join(tmpdir(), 'coding-agent-canary-'));
    const canary = join(outside, 'canary');
    writeFileSync(canary, 'outside');
    const server = createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      // bubblewrap itself sets PWD.
      const names = [...Object.keys(ENV), 'PWD'].join(',');
      const result = await execute(['node', '-e', PROBE, String(server.address().port), canary, root, names], {timeoutMs: 20_000});
      if (result.exitCode !== 0) return {ok: false, failures: [`the box did not start: ${result.output.trim().slice(0, 300)}`]};
      const failures = JSON.parse(result.output.trim().split('\n').at(-1));
      return {ok: failures.length === 0, failures};
    } catch (error) {
      return {ok: false, failures: [`the box did not start: ${error.message}`]};
    } finally {
      server.close();
      rmSync(outside, {recursive: true, force: true});
    }
  }

  let proof = null;
  /** Tries the walls once, before the first command. */
  function prove() {
    proof ??= probe();
    return proof;
  }

  return {
    probe: prove,
    /** Runs a shell command in the box. `replace` maps paths to other contents, or null to leave a file out. */
    async run(command, {timeoutMs = 110_000, signal, replace} = {}) {
      const {ok, failures} = await prove();
      if (!ok) throw Error(`No sealed box, so no command runs (${failures.join('; ')}).`);
      return execute(['/bin/bash', '-o', 'pipefail', '-c', command], {timeoutMs, signal, replace});
    },
  };
}
