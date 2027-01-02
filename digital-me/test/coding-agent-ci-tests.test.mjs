import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyChange} from '../src/coding-agent/checks.mjs';
import {testsOnGitHub} from '../src/coding-agent/ci-tests.mjs';
import {openWorkspace} from '../src/coding-agent/workspace.mjs';
import {makeRepository} from './fixtures/coding-agent-repository.mjs';

const workflow = commands => `on: pull_request\njobs:\n  tests:\n    steps:\n${commands.map(command => `      - run: ${command}\n`).join('')}`;
const scripts = value => JSON.stringify({scripts: value});

test('knows which tests the workflows run: by name, through a script, by a pattern, and through another test', t => {
  const workspace = openWorkspace(makeRepository(t, {
    '.github/workflows/ci.yml': workflow(['node --test src/named.test.mjs', 'npm run test:screens', 'npm test', "node --test 'tools/*.test.mjs'"]),
    '.github/notes.yml': 'run: node --test src/lonely.test.mjs\n',
    'package.json': scripts({test: 'node --test src/plain.test.mjs', 'test:screens': 'npm run -s test:inner', 'test:inner': 'tsx --test src/screens.test.tsx', 'test:screens:all': 'node --test src/lonely.test.mjs', 'test:lonely': 'node --test src/lonely.test.mjs'}),
    'src/named.test.mjs': "await import('./brought.test.mjs');\n", 'src/brought.test.mjs': "import '../src/deeper.test';\n", 'src/deeper.test.ts': '',
    'src/plain.test.mjs': '// see ./lonely.test.mjs\n', 'src/screens.test.tsx': '', 'src/lonely.test.mjs': '', 'src/named.mjs': '',
    'tools/a.test.mjs': '', 'tools/deep/b.test.mjs': '',
  }));
  assert.deepEqual([...testsOnGitHub(workspace)].sort(), ['src/brought.test.mjs', 'src/deeper.test.ts', 'src/named.test.mjs', 'src/plain.test.mjs', 'src/screens.test.tsx', 'tools/a.test.mjs']);
});

const code = 'export const pageCount = (total, size) => Math.floor(total / size);\nexport const pageSize = 5;\n';
const files = {
  '.github/workflows/ci.yml': workflow(['node --test src/a-size.test.mjs src/screens.test.mjs']),
  'src/pages.mjs': code, 'src/a-size.test.mjs': "import {pageSize} from './pages.mjs';\n", 'src/screens.test.mjs': "import {pageCount} from './pages.mjs';\n// pageCount\n",
};
const newTest = {path: 'src/pages.test.mjs', content: "import {pageCount} from './pages.mjs';\npageCount(11, 5);\n"};
/** The checks on a change to pages.mjs, in a box that says yes to the new code and no to the old. */
async function check(t, more, tests = [newTest], job = {kind: 'fix'}) {
  const workspace = openWorkspace(makeRepository(t, {...files, ...more}));
  workspace.edit({path: 'src/pages.mjs', old_text: 'Math.floor', new_text: 'Math.ceil'});
  for (const {path, content, old_text, new_text} of tests) if (content) workspace.write({path, content}); else workspace.edit({path, old_text, new_text});
  return verifyChange({job, workspace, sandbox: {run: (_, {replace}) => Promise.resolve({exitCode: replace ? 1 : 0, output: ''})}});
}

test('tells the reviewer and the model when GitHub does not run a new test, and where it would', async t => {
  const verdict = await check(t);
  assert.equal(verdict.ok, true, verdict.feedback);
  assert.deepEqual(verdict.checks.at(-1), {name: 'src/pages.test.mjs on GitHub', outcome: 'no workflow runs this file, so after a merge it guards nothing'});
  assert.match(verdict.hint, /No check on GitHub runs src\/pages\.test\.mjs[\s\S]*Move your test into src\/screens\.test\.mjs[\s\S]*delete src\/pages\.test\.mjs/, 'the file that tests the same function, not just the first one');
});

test('says only what it knows, and nothing when the test runs', async t => {
  const silent = verdict => { assert.equal(verdict.ok, true, verdict.feedback); return [verdict.hint, verdict.checks.some(({name}) => name.endsWith('on GitHub'))]; };
  const elsewhere = await check(t, {'src/screens.test.mjs': '', 'src/a-size.test.mjs': ''});
  assert.deepEqual(silent(elsewhere), ['', true], 'no other file tests this code, so there is only the note');
  assert.deepEqual(silent(await check(t, {'.github/workflows/more.yaml': workflow(['node --test src/*.test.mjs'])})), ['', false], 'a pattern runs it');
  assert.deepEqual(silent(await check(t, {'.github/workflows/ci.yml': 'on: push\n'})), ['', false], 'a repository without tests on GitHub');
  assert.deepEqual(silent(await check(t, {'src/package.json': scripts({test: 'node --test'})})), ['', false], 'a package of its own has scripts of its own');
  assert.deepEqual(silent(await check(t, {}, [{path: 'src/screens.test.mjs', old_text: '// pageCount', new_text: 'pageCount(11, 5);'}])), ['', false], 'the test stands where it runs');
});
