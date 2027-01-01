import { spawn } from 'node:child_process';

// Used only by the reviewed recipes on disposable, trusted checkouts. The
// caller still decides which regression names and TAP results are admissible.
const proofPath = /^(?:digital-me\/test\/[a-z0-9][a-z0-9-]*|scripts\/governed-repair-intake)\.test\.mjs$/;
const failure = () => Error('REPAIR_TEST_PROCESS_FAILED');

// Detached children do not receive a signal sent to the scheduler. Keep one
// handler per signal for the lifetime of the active proofs. If the application
// has no handler, restore the default action and preserve the exit signal.
const active = new Set();
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
function interrupt(signal) {
  for (const cancel of active) cancel();
  if (process.listenerCount(signal) === 1) {
    process.off(signal, interrupt);
    process.kill(process.pid, signal);
  }
}
function watch(cancel) {
  if (!active.size) for (const signal of signals) process.prependListener(signal, interrupt);
  active.add(cancel);
}
function unwatch(cancel) {
  active.delete(cancel);
  if (!active.size) for (const signal of signals) process.off(signal, interrupt);
}

function validPaths(paths) {
  return Array.isArray(paths) && paths.length > 0 && paths.length <= 14 &&
    [...paths].every(path => typeof path === 'string' && proofPath.test(path));
}
function validLimit(value, maximum) {
  return Number.isSafeInteger(value) && value >= 1 && value <= maximum;
}
export async function runRepairTests(cwd, paths, { timeout = 90_000, maxBuffer = 1_048_576 } = {}) {
  if (!validPaths(paths) || !validLimit(timeout, 90_000) || !validLimit(maxBuffer, 4_194_304)) throw failure();
  return await executeProof(cwd, paths, timeout, maxBuffer);
}
function safePid(pid) {
  return Number.isSafeInteger(pid) && pid > 1;
}
function validExitStatus(status) {
  return Number.isSafeInteger(status) && status >= 0;
}
function executeProof(cwd, paths, timeout, maxBuffer) {
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', ...paths], {
      cwd, env: { CI: 'true' }, shell: false, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'],
    });
    // With no file handle left, Node returns a child without pipes and reports the
    // failed start as an 'error' event. That is a failed proof, never a crash here.
    const streams = [child.stdout, child.stderr].filter(Boolean);
    const chunks = [];
    let failed = false, exited = false;

    // On POSIX detached gives the test runner its own process group. Stop
    // descendants even if the leader exited cleanly and closed its pipes.
    // Never send a group signal without a successfully allocated child PID.
    function stopGroup() {
      process.kill(-child.pid, 'SIGKILL');
      failed = true; // an otherwise successful proof leaked a process
    }
    function stopChild() {
      if (!exited) child.kill('SIGKILL');
    }
    const stopProof = grouped ? stopGroup : stopChild;
    function stop() {
      if (!safePid(child.pid)) return;
      try {
        stopProof();
      } catch (error) {
        if (error.code !== 'ESRCH') failed = true;
      }
    }
    function cancel() {
      if (!failed && !exited) stop();
      failed = true;
      for (const stream of streams) stream.destroy();
    }

    const deadline = setTimeout(cancel, timeout);
    process.once('exit', stop);
    if (grouped) watch(cancel);
    function collect(stream) {
      let bytes = 0;
      stream.on('error', cancel);
      stream.on('data', chunk => {
        if (failed) return;
        bytes += chunk.length;
        if (bytes > maxBuffer) {
          cancel();
          return;
        }
        if (stream === child.stdout) chunks.push(chunk);
      });
    }
    streams.forEach(collect);
    child.once('error', cancel);
    child.once('exit', () => {
      exited = true;
      process.off('exit', stop);
      if (!failed) stop();
      if (failed) cancel();
    });
    child.once('close', (status, signal) => {
      clearTimeout(deadline);
      if (grouped) unwatch(cancel);
      process.off('exit', stop);
      if (failed || signal || !validExitStatus(status)) {
        reject(failure());
        return;
      }
      resolve({ status, stdout: Buffer.concat(chunks).toString('utf8') });
    });
  });
}
