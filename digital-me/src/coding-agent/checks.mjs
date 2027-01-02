import {existsSync} from 'node:fs';
import {basename, join} from 'node:path';
import {stripVTControlCharacters} from 'node:util';
import {TEST, homeFor, testsOnGitHub} from './ci-tests.mjs';
import {reviewChange} from './policy.mjs';

// The gate at the end of a job. The harness runs it, never the model, so "done" means that these
// checks passed on the files as they are, whatever the model says about them.
const CODE = /\.(?:[cm]?[jt]sx?)$/, SCRIPT = /\.[cm]?js$/, TYPED = /\.[cm]?tsx?$/;
const MAX_RELATED = 12;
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

const quote = path => `'${path.replace(/'/g, "'\\''")}'`;
/** Leaves passing lines, colours and inner stack lines out, then keeps the start and the end. */
export function condense(output, limit = 4_000) {
  const text = stripVTControlCharacters(output).split('\n')
    .filter(line => !/^\s*(?:✔ |ok \d+|# Subtest|at (?:.*\()?node:|ℹ (?:duration_ms|suites|cancelled|skipped|todo) )/.test(line))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length <= limit) return text;
  const head = Math.floor(limit / 4);
  return `${text.slice(0, head)}\n(${text.length - limit} characters are left out here)\n${text.slice(head - limit)}`;
}

/** Test files that name a changed file in an import, a require or a path. */
export function findRelatedTests(workspace, changed) {
  const names = new Set(changed.filter(path => CODE.test(path) && !TEST.test(path)).map(path => basename(path).replace(CODE, '')));
  if (names.size === 0) return [];
  const mentions = text => [...text.matchAll(/(['"`])([^'"`\n]{1,300})\1/g)].some(([, , literal]) => literal.includes('/') && names.has(basename(literal).replace(CODE, '')));
  return workspace.files().filter(path => TEST.test(path) && mentions(workspace.contents(path) ?? ''));
}

const testCommand = (path, written = quote(path)) => `node ${TYPED.test(path) ? '--import tsx/esm ' : ''}--test ${written}`;
/** The command that parses one file, or null when there is none for its kind here. */
export function syntaxCommand(workspace, path) {
  if (SCRIPT.test(path)) return `node --check ${quote(path)}`;
  return CODE.test(path) && existsSync(join(workspace.root, 'node_modules/.bin/esbuild')) ? `node_modules/.bin/esbuild ${quote(path)} --log-level=error > /dev/null` : null;
}
/** The start of a short test of this repository, next to a file that the job names where there is one. */
export function showTest(workspace, goal) {
  const tests = workspace.files().filter(path => TEST.test(path)).map(file => ({path: file, text: workspace.contents(file) ?? ''})).sort((a, b) => a.text.length - b.text.length);
  const named = tests.find(({path}) => goal.includes(path.replace(TEST, '.')));
  const example = named ?? tests.find(({text}) => text.includes('node:test')) ?? tests[0];
  if (!example) return '';
  return `\n\nTests here look like this one. Run it with: ${testCommand(example.path, example.path)}\n${example.text.split('\n').slice(0, 10).map(line => line.slice(0, 160)).join('\n')}`;
}

const late = result => result.timedOut ? ' (it did not finish in time)' : '';

// Each check looks at the change and returns nothing when it is fine, or {name, feedback} for the model.
function limits({change, pass}) {
  const name = 'change within the limits';
  const review = reviewChange({files: change.files, diffText: change.diff});
  if (!review.allowed) return {name, feedback: `${REASONS[review.reason] ?? `The change is not allowed (${review.reason}).`}${review.path ? ` File: ${review.path}` : ''}`};
  if (change.whitespace) return {name, feedback: `Remove the stray spaces or conflict marks:\n${change.whitespace.split('\n').slice(0, 8).join('\n')}`};
  return pass(name);
}
async function syntax({present, run, pass}) {
  const scripts = present.filter(path => SCRIPT.test(path));
  if (scripts.length === 0) return undefined;
  const result = await run(scripts.map(path => `node --check ${quote(path)}`).join(' && '), 1);
  return result.exitCode === 0 ? pass('syntax') : {name: 'syntax', feedback: `The code does not parse:\n${condense(result.output, 2_000)}`};
}
async function types({present, workspace, run, pass}) {
  if (!present.some(path => TYPED.test(path)) || !existsSync(join(workspace.root, 'tsconfig.json'))) return undefined;
  const result = await run('node_modules/.bin/tsc --noEmit --pretty false', 10);
  return result.exitCode === 0 ? pass('types') : {name: 'types', feedback: `The type check fails${late(result)}:\n${condense(result.output, 3_000)}`};
}
async function tests({workspace, change, sources, ownTests, behaviour, run, pass, note}) {
  if (behaviour && ownTests.length === 0) {
    return {name: 'new tests', feedback: `Add a test that shows the new behaviour, in the style of the tests next to ${sources[0]}. Without it nobody can tell that the change works.`};
  }
  const before = new Map(change.files.map(({path}) => [path, workspace.baseContents(path)]));
  const related = findRelatedTests(workspace, sources).filter(path => !ownTests.includes(path));
  for (const path of [...ownTests, ...related.slice(0, MAX_RELATED)]) {
    const own = ownTests.includes(path), result = await run(testCommand(path), 5);
    if (result.exitCode === 0) pass(path, {own});
    else if (!own && (await run(testCommand(path), 5, before)).exitCode !== 0) note(path, 'failed before this change too');
    else return {name: path, feedback: `${path} fails${late(result)}:\n${condense(result.output)}`};
  }
  if (related.length > MAX_RELATED) note(`${related.length - MAX_RELATED} more related test files`, 'not run here');
  return undefined;
}
/** The tests as they were say what has to stay as it is. A change of what they expect is held against the model once; after that the reviewer sees it. */
async function oldTests({workspace, change, objections, run, pass, note}) {
  const before = new Map(change.files.map(({path}) => [path, workspace.baseContents(path)]));
  for (const {path, kind} of change.files.filter(file => TEST.test(file.path) && file.kind !== 'added' && file.deletions > 0)) {
    const name = `${path} as it was before`, old = new Map([[path, workspace.baseContents(path)]]);
    const result = await run(testCommand(path), 5, old);
    if (result.exitCode === 0) pass(name);
    else if ((await run(testCommand(path), 5, before)).exitCode !== 0) note(name, 'failed before this change too');
    else if (objections.has(path)) note(name, 'fails, because the change alters what it expected: look whether the job asks for it');
    else {
      objections.add(path);
      return {name, feedback: `You ${kind === 'deleted' ? 'removed' : 'changed lines of'} ${path}${kind === 'deleted' ? '' : ' that were there before'}, and as it was it fails${late(result)}:\n${condense(result.output, 2_500)}\nIt says what has to stay as it is. Put its lines back and correct the code, unless the job asks for exactly this difference.`};
    }
  }
  return undefined;
}
async function proof({workspace, change, ownTests, behaviour, run, pass}) {
  if (!behaviour) return undefined;
  const name = 'new tests fail without the change';
  const oldCode = new Map(change.files.filter(file => !ownTests.includes(file.path)).map(({path}) => [path, workspace.baseContents(path)]));
  for (const path of ownTests) if ((await run(testCommand(path), 5, oldCode)).exitCode !== 0) return pass(name);
  return {name, feedback: 'Your tests also pass without your change, so they do not show that it works. Test the behaviour that is new.'};
}
async function jobChecks({job, run, pass}) {
  for (const command of job.checks ?? []) {
    const result = await run(command, 15);
    if (result.exitCode !== 0) return {name: command, feedback: `The check "${command}" fails${late(result)}:\n${condense(result.output)}`};
    pass(command);
  }
  return undefined;
}
/** A new test that GitHub never runs is no fault of the change, so it only leaves a note, and a hint where the test would run. */
function onGitHub({workspace, change, sources, checks, note}) {
  const added = change.files.filter(({path, kind}) => kind === 'added' && TEST.test(path)).map(({path}) => path);
  const run = added.length ? testsOnGitHub(workspace) : new Set();
  if (run.size === 0) return '';
  const passed = path => checks.some(({name, outcome}) => name === path && outcome === 'passed');
  const homes = findRelatedTests(workspace, sources).filter(path => run.has(path) && !added.includes(path) && passed(path));
  return added.filter(path => !run.has(path)).map(path => {
    note(`${path} on GitHub`, 'no workflow runs this file, so after a merge it guards nothing');
    const home = homeFor(workspace, path, homes);
    return home && `No check on GitHub runs ${path}, so after a merge it would guard nothing. Move your test into ${home}, which GitHub runs and which already tests the same code: add it there, run that file, and delete ${path}.`;
  }).filter(Boolean).join('\n');
}
function leftovers({present, note}) {
  const unknown = present.filter(path => !CODE.test(path) && !/\.(?:md|txt|css|html|svg|json)$/i.test(path));
  if (unknown.length) note(unknown.join(', '), 'no automatic check for this kind of file');
}

/** `objections` remembers between the tries of one job which old tests were already spoken of. A `hint` is for a change that passes and could still be better. */
export async function verifyChange({job, workspace, sandbox, signal, objections = new Set()}) {
  const checks = [], note = (name, outcome, detail = {}) => { checks.push({name, outcome, ...detail}); };
  const change = workspace.changes();
  const present = change.files.filter(file => file.kind !== 'deleted').map(file => file.path);
  const sources = change.files.map(file => file.path).filter(path => CODE.test(path) && !TEST.test(path));
  // A command that was broken off fails as well, and must not count as an answer.
  const goesOn = () => { if (signal?.aborted) throw Error('The checks were broken off.'); };
  async function run(command, minutes, replace) {
    const answer = await sandbox.run(command, {timeoutMs: minutes * 60_000, signal, replace});
    goesOn();
    return answer;
  }
  const context = {
    job, workspace, run, change, present, sources, objections, checks, note, pass: (name, detail) => note(name, 'passed', detail),
    ownTests: present.filter(path => TEST.test(path)), behaviour: ['fix', 'feature'].includes(job.kind) && sources.length > 0,
  };
  for (const check of [limits, syntax, types, tests, oldTests, proof, jobChecks, leftovers]) {
    const failure = await check(context);
    if (failure) {
      note(failure.name, 'failed');
      return {ok: false, feedback: failure.feedback, checks};
    }
  }
  goesOn();
  return {ok: true, feedback: '', hint: onGitHub(context), checks};
}
