import {existsSync} from 'node:fs';
import {basename, join} from 'node:path';
import {reviewChange} from './policy.mjs';

// The gate at the end of a job. The harness runs it, never the model, so "done" means that these
// checks passed on the files as they are, whatever the model says about them.
const CODE = /\.(?:[cm]?[jt]sx?)$/, TEST = /\.test\.(?:[cm]?[jt]sx?)$/, SCRIPT = /\.[cm]?js$/, TYPED = /\.[cm]?tsx?$/;
const MAX_TESTS = 12;
const REASONS = {
  empty_diff: 'Nothing has changed yet.',
  too_many_files: 'The change may touch at most 20 files.',
  file_diff_too_large: 'The change may have at most 500 changed lines in one file.',
  too_many_additions: 'The change may add at most 800 lines.',
  too_many_deletions: 'The change may remove at most 800 lines.',
  protected_path_requires_human_change: 'The change touches a file that only the owner changes. Use revert_file on it.',
  binary_or_symlink_change_not_reviewable: 'The change holds a binary file or a link. Use revert_file on it.',
  credential_in_change: 'The change looks like it holds a credential.',
};

/** Leaves passing lines, colours and inner stack lines out, then keeps the start and the end. */
export function condense(output, limit = 6_000) {
  const text = output.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').split('\n')
    .filter(line => !/^\s*(?:✔ |ok \d+|# Subtest|at (?:.*\()?node:|ℹ (?:duration_ms|suites|cancelled|skipped|todo) )/.test(line))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length <= limit) return text;
  const head = Math.floor(limit / 4);
  return `${text.slice(0, head)}\n(${text.length - limit} characters are left out here)\n${text.slice(head - limit)}`;
}

/** Test files that name a changed file in an import, a require or a path. */
export function findRelatedTests(workspace, changed) {
  const names = changed.filter(path => CODE.test(path) && !TEST.test(path)).map(path => basename(path).replace(CODE, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (names.length === 0) return [];
  const mention = new RegExp(`['"\`/](?:${names.join('|')})(?:\\.[cm]?[jt]sx?)?['"\`]`);
  const imports = /(?:from\s*|import\s*\(?\s*|require\s*\(\s*|join\(.*|URL\(\s*)(['"`][^'"`\n]+['"`])/g;
  return workspace.files().filter(path => TEST.test(path)).filter(path => {
    const text = workspace.contents(path) ?? '';
    return [...text.matchAll(imports)].some(([, name]) => name.includes('/') && mention.test(name));
  });
}

const testCommand = path => `node ${TYPED.test(path) ? '--import tsx/esm ' : ''}--test ${quote(path)}`;
const quote = path => `'${path.replace(/'/g, `'\\''`)}'`;

export async function verifyChange({job, workspace, sandbox, signal}) {
  const checks = [];
  const pass = (name, detail) => { checks.push({name, outcome: 'passed', ...detail}); };
  const fail = (name, feedback, detail) => {
    checks.push({name, outcome: 'failed', ...detail});
    return {ok: false, feedback, checks};
  };

  const change = workspace.changes();
  const review = reviewChange({files: change.files, diffText: change.diff});
  if (!review.allowed) return fail('change within the limits', `${REASONS[review.reason] ?? `The change is not allowed (${review.reason}).`}${review.path ? ` File: ${review.path}` : ''}`);
  if (change.whitespace) return fail('change within the limits', `Remove the stray spaces or conflict marks:\n${change.whitespace.split('\n').slice(0, 8).join('\n')}`);
  pass('change within the limits');

  const present = change.files.filter(file => file.kind !== 'deleted').map(file => file.path);
  const scripts = present.filter(path => SCRIPT.test(path)), typed = present.filter(path => TYPED.test(path));
  if (scripts.length) {
    const result = await sandbox.run(scripts.map(path => `node --check ${quote(path)}`).join(' && '), {timeoutMs: 60_000, signal});
    if (result.exitCode !== 0) return fail('syntax', `The code does not parse:\n${condense(result.output, 2_000)}`);
    pass('syntax');
  }
  if (typed.length && existsSync(join(workspace.root, 'tsconfig.json'))) {
    const result = await sandbox.run('npx --no-install tsc --noEmit --pretty false', {timeoutMs: 600_000, signal});
    if (result.timedOut) return fail('types', 'The type check did not finish in time.');
    if (result.exitCode !== 0) return fail('types', `The type check fails:\n${condense(result.output, 3_000)}`);
    pass('types');
  }

  const ownTests = present.filter(path => TEST.test(path));
  const sources = change.files.map(file => file.path).filter(path => CODE.test(path) && !TEST.test(path));
  const behaviour = ['fix', 'feature'].includes(job.kind) && sources.length > 0;
  if (behaviour && ownTests.length === 0) {
    return fail('new tests', `Add a test that shows the new behaviour, in the style of the tests next to ${sources[0]}. Without it nobody can tell that the change works.`);
  }
  const base = new Map(change.files.filter(file => !ownTests.includes(file.path)).map(({path}) => [path, workspace.baseContents(path)]));
  const allOld = new Map(change.files.map(({path}) => [path, workspace.baseContents(path)]));
  const related = findRelatedTests(workspace, sources).filter(path => !ownTests.includes(path));
  for (const path of [...ownTests, ...related].slice(0, MAX_TESTS)) {
    const result = await sandbox.run(testCommand(path), {timeoutMs: 300_000, signal});
    if (result.exitCode === 0) { pass(path, {own: ownTests.includes(path)}); continue; }
    if (workspace.baseContents(path) !== null) {
      const before = await sandbox.run(testCommand(path), {timeoutMs: 300_000, signal, replace: allOld});
      if (before.exitCode !== 0 && !ownTests.includes(path)) { checks.push({name: path, outcome: 'failed before this change too'}); continue; }
    }
    return fail(path, `${path} fails${result.timedOut ? ' (it did not finish in time)' : ''}:\n${condense(result.output)}`);
  }
  if (related.length + ownTests.length > MAX_TESTS) checks.push({name: `${related.length + ownTests.length - MAX_TESTS} more related test files`, outcome: 'not run here'});

  if (behaviour) {
    let proven = false;
    for (const path of ownTests) proven ||= (await sandbox.run(testCommand(path), {timeoutMs: 300_000, signal, replace: base})).exitCode !== 0;
    if (!proven) return fail('new tests fail without the change', 'Your tests also pass without your change, so they do not show that it works. Test the behaviour that is new.');
    pass('new tests fail without the change');
  }
  for (const command of job.checks ?? []) {
    const result = await sandbox.run(command, {timeoutMs: 900_000, signal});
    if (result.exitCode !== 0) return fail(command, `The check "${command}" fails${result.timedOut ? ' (it did not finish in time)' : ''}:\n${condense(result.output)}`);
    pass(command);
  }
  const untested = present.filter(path => !CODE.test(path) && !/\.(?:md|txt|css|html|svg|json)$/i.test(path));
  if (untested.length) checks.push({name: untested.join(', '), outcome: 'no automatic check for this kind of file'});
  return {ok: true, feedback: '', checks};
}
