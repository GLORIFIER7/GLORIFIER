import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {condense, findRelatedTests, verifyChange} from '../src/coding-agent/checks.mjs';
import {createSandbox} from '../src/coding-agent/sandbox.mjs';
import {openWorkspace} from '../src/coding-agent/workspace.mjs';
import {makeRepository} from './fixtures/coding-agent-repository.mjs';

const sealed = spawnSync('bwrap', ['--unshare-all', '--unshare-user', '--ro-bind', '/', '/', 'true']).status === 0;
const needs = {skip: sealed ? false : 'bubblewrap is not available on this machine'};
const pages = 'export const pageCount = (total, size) => Math.floor(total / size);\n';
const pagesTest = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {pageCount} from './pages.mjs';\ntest('counts full pages', () => assert.equal(pageCount(10, 5), 2));\n";
function start(t, files = {}) {
  const workspace = openWorkspace(makeRepository(t, {'src/pages.mjs': pages, 'src/pages.test.mjs': pagesTest, 'docs/a.md': 'a\n', ...files}));
  return {workspace, sandbox: createSandbox({workspace})};
}
const fix = workspace => workspace.edit({path: 'src/pages.mjs', old_text: 'Math.floor', new_text: 'Math.ceil'});
const proveFix = workspace => workspace.edit({path: 'src/pages.test.mjs', old_text: "test('counts full pages'", new_text: "test('counts a partly filled page', () => assert.equal(pageCount(11, 5), 3));\ntest('counts full pages'"});

test('finds the tests that import a changed file, in any of the usual spellings', t => {
  const {workspace} = start(t, {
    'src/other.test.ts': "import { pageCount } from '../src/pages';\n", 'test/far.test.mjs': "const {pageCount} = await import('../src/pages.mjs');\n",
    'test/none.test.mjs': "import '../src/web-pages.mjs';\n// pages.mjs\n", 'src/pages.ts.md': 'pages.mjs\n',
  });
  assert.deepEqual(findRelatedTests(workspace, ['src/pages.mjs']), ['src/other.test.ts', 'src/pages.test.mjs', 'test/far.test.mjs']);
});

test('accepts a fix whose new test fails without the fix', needs, async t => {
  const job = start(t);
  fix(job.workspace);
  proveFix(job.workspace);
  const verdict = await verifyChange({job: {kind: 'fix', checks: ['test -f docs/a.md']}, ...job});
  assert.equal(verdict.ok, true, verdict.feedback);
  assert.deepEqual(verdict.checks.map(({name, outcome}) => [name, outcome]), [
    ['change within the limits', 'passed'], ['syntax', 'passed'], ['src/pages.test.mjs', 'passed'],
    ['new tests fail without the change', 'passed'], ['test -f docs/a.md', 'passed'],
  ]);
});

test('runs each kind of test the way Node can read it', async t => {
  const {workspace} = start(t, {'src/a.ts': 'export const a = 1;\n', "src/it's.test.ts": "import { a } from './a';\n"}), commands = [];
  workspace.edit({path: 'src/a.ts', old_text: '1', new_text: '2'});
  workspace.write({path: 'src/a.test.mts', content: "import './a';\n"});
  const sandbox = {run: (command, {replace}) => { commands.push(command); return Promise.resolve({exitCode: replace ? 1 : 0, output: ''}); }};
  assert.equal((await verifyChange({job: {kind: 'fix'}, workspace, sandbox})).ok, true);
  assert.deepEqual([...new Set(commands)], ["node --import tsx/esm --test 'src/a.test.mts'", "node --import tsx/esm --test 'src/it'\\''s.test.ts'"]);
});

test('sends back a change without a test, and a test that proves nothing', needs, async t => {
  const job = start(t);
  fix(job.workspace);
  const bare = await verifyChange({job: {kind: 'fix'}, ...job});
  assert.equal(bare.ok, false);
  assert.match(bare.feedback, /Add a test/);
  job.workspace.edit({path: 'src/pages.test.mjs', old_text: 'counts full pages', new_text: 'counts only full pages'});
  const hollow = await verifyChange({job: {kind: 'fix'}, ...job});
  assert.equal(hollow.ok, false);
  assert.match(hollow.feedback, /also pass without your change/);
});

test('holds a change against the tests as they were, says so once, and then shows it to the reviewer', needs, async t => {
  const job = start(t), objections = new Set(), check = () => verifyChange({job: {kind: 'fix'}, ...job, objections});
  job.workspace.edit({path: 'src/pages.mjs', old_text: 'Math.floor(total / size)', new_text: 'Math.floor(total / size) + 1'});
  job.workspace.edit({path: 'src/pages.test.mjs', old_text: 'pageCount(10, 5), 2', new_text: 'pageCount(10, 5), 3'});
  const first = await check();
  assert.equal(first.ok, false);
  assert.match(first.feedback, /^You changed lines of src\/pages\.test\.mjs that were there before[\s\S]*3 !== 2[\s\S]*Put its lines back and correct the code, unless the job asks/);
  const second = await check();
  assert.equal(second.ok, true, second.feedback);
  assert.ok(second.checks.some(({name, outcome}) => name === 'src/pages.test.mjs as it was before' && /^fails.*look whether the job asks for it/.test(outcome)));
  const kept = start(t);
  fix(kept.workspace);
  proveFix(kept.workspace);
  kept.workspace.edit({path: 'src/pages.test.mjs', old_text: "'counts full pages'", new_text: "'counts whole pages'"});
  const harmless = await verifyChange({job: {kind: 'fix'}, ...kept});
  assert.equal(harmless.ok, true, harmless.feedback);
  assert.ok(harmless.checks.some(({name, outcome}) => name === 'src/pages.test.mjs as it was before' && outcome === 'passed'));
  const mended = start(t, {'src/broken.test.mjs': "throw Error('old');\n"});
  mended.workspace.edit({path: 'src/broken.test.mjs', old_text: "throw Error('old');", new_text: "import './pages.mjs';"});
  const repaired = await verifyChange({job: {kind: 'test'}, ...mended});
  assert.equal(repaired.ok, true, repaired.feedback);
  assert.ok(repaired.checks.some(({outcome}) => outcome === 'failed before this change too'));
  const gone = start(t);
  gone.workspace.edit({path: 'src/pages.mjs', old_text: 'Math.floor(total / size)', new_text: 'total'});
  gone.workspace.remove({path: 'src/pages.test.mjs'});
  assert.match((await verifyChange({job: {kind: 'refactor'}, ...gone})).feedback, /^You removed src\/pages\.test\.mjs/);
});

test('sends back failing tests with what they said, but not failures that were there before', needs, async t => {
  const broken = "import './pages.mjs';\nimport test from 'node:test';\ntest('was broken', () => { throw Error('needs a database'); });\n";
  const job = start(t, {'src/broken.test.mjs': broken});
  job.workspace.edit({path: 'src/pages.mjs', old_text: 'Math.floor(total / size)', new_text: 'total'});
  const failing = await verifyChange({job: {kind: 'refactor'}, ...job});
  assert.equal(failing.ok, false);
  assert.match(failing.feedback, /src\/pages\.test\.mjs/);
  assert.match(failing.feedback, /10 !== 2|actual/);
  assert.doesNotMatch(failing.feedback, /needs a database/);
  job.workspace.revert({path: 'src/pages.mjs'});
  job.workspace.edit({path: 'src/pages.mjs', old_text: 'Math.floor(total / size)', new_text: 'Math.trunc(total / size)'});
  const fine = await verifyChange({job: {kind: 'refactor'}, ...job});
  assert.equal(fine.ok, true, fine.feedback);
  assert.ok(fine.checks.some(({name, outcome}) => name === 'src/broken.test.mjs' && outcome === 'failed before this change too'));
});

test('stops at broken syntax, at no change and at a change over the limits', needs, async t => {
  const job = start(t);
  assert.match((await verifyChange({job: {kind: 'fix'}, ...job})).feedback, /Nothing has changed/);
  job.workspace.edit({path: 'src/pages.mjs', old_text: 'Math.floor(total / size);', new_text: 'Math.ceil(total / size;'});
  assert.match((await verifyChange({job: {kind: 'refactor'}, ...job})).feedback, /SyntaxError/);
  job.workspace.revert({path: 'src/pages.mjs'});
  job.workspace.write({path: 'docs/big.md', content: 'line\n'.repeat(600)});
  assert.match((await verifyChange({job: {kind: 'docs'}, ...job})).feedback, /at most 500 changed lines in one file/);
});

test('needs no test for a document', needs, async t => {
  const job = start(t);
  job.workspace.edit({path: 'docs/a.md', old_text: 'a', new_text: 'b'});
  const verdict = await verifyChange({job: {kind: 'fix'}, ...job});
  assert.equal(verdict.ok, true, verdict.feedback);
});

test('shortens test output to what went wrong', () => {
  const output = `${'✔ passes (1ms)\n'.repeat(400)}✖ fails (2ms)\n  AssertionError: 2 !== 3\n      at node:internal/test:1:1\n\u001b[31mred\u001b[0m\nℹ tests 401\nℹ duration_ms 12.5\n`;
  assert.equal(condense(output), '✖ fails (2ms)\n  AssertionError: 2 !== 3\nred\nℹ tests 401');
  assert.ok(condense('x'.repeat(90_000), 5_000).length < 5_200);
});

test('runs every test that the change holds, and of the others at most twelve', async t => {
  const own = Array.from({length: 14}, (_, at) => `src/own${at + 10}.test.mjs`), related = Object.fromEntries(Array.from({length: 13}, (_, at) => [`src/old${at + 10}.test.mjs`, "import './pages.mjs';\n"]));
  const {workspace} = start(t, related), ran = [];
  fix(workspace);
  for (const path of own) workspace.write({path, content: "import './pages.mjs';\n"});
  const check = failing => verifyChange({job: {kind: 'fix'}, workspace, sandbox: {run: (command, {replace}) => {
    ran.push(command);
    return Promise.resolve({exitCode: replace || command.includes(`--test 'src/${failing}`) ? 1 : 0, output: ''});
  }}});
  const verdict = await check('none');
  assert.equal(verdict.ok, true, verdict.feedback);
  for (const path of own) assert.ok(ran.some(command => command.includes(path)), path);
  assert.deepEqual(verdict.checks.find(({outcome}) => outcome === 'not run here')?.name, '2 more related test files', 'src/pages.test.mjs is the fourteenth');
  assert.match((await check('own23')).feedback, /src\/own23\.test\.mjs fails/);
});

test('a check that somebody broke off proves nothing', async t => {
  const {workspace} = start(t);
  fix(workspace);
  proveFix(workspace);
  const stop = new AbortController(), killed = {exitCode: 128, signal: 'SIGKILL', timedOut: false, output: ''};
  const sandbox = {run: (_, {replace}) => { if (replace) stop.abort(); return Promise.resolve(replace ? killed : {exitCode: 0, output: ''}); }};
  await assert.rejects(verifyChange({job: {kind: 'fix'}, workspace, sandbox, signal: stop.signal}), /broken off/);
  const slow = {run: (_, {replace}) => Promise.resolve(replace ? {...killed, timedOut: true} : {exitCode: 0, output: ''})};
  assert.equal((await verifyChange({job: {kind: 'fix'}, workspace, sandbox: slow})).ok, true, 'but a test that hangs without the change does');
});
