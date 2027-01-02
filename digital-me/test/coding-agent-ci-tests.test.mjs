import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyChange} from '../src/coding-agent/checks.mjs';
import {homeFor, testsOnGitHub} from '../src/coding-agent/ci-tests.mjs';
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

/** What a repository of these test files runs when its only workflow has this one command. */
const repository = {'src/a.test.mjs': '', 'src/b.test.cjs': '', 'src/deep/c.test.mjs': '', 'src/deep/er/d.test.ts': ''};
function runs(t, command, more = {}) {
  return [...testsOnGitHub(openWorkspace(makeRepository(t, {...repository, '.github/workflows/ci.yml': workflow([command]), ...more})))].sort().join(' ');
}

test('follows the test script of every package manager', t => {
  const packages = {'package.json': scripts({test: 'node --test src/a.test.mjs', 'test:deep': 'node --test src/deep/c.test.mjs', lint: 'eslint src/b.test.cjs'})};
  for (const command of ['npm test', 'npm t', 'npm --silent test', 'npm run-script test', 'pnpm test', 'pnpm t', 'pnpm run test', 'pnpm --silent test', 'yarn test', 'yarn run test', 'bun run test', 'npm --prefix . test', '(npm test)']) {
    assert.equal(runs(t, command, packages), 'src/a.test.mjs', command);
  }
  for (const command of ['npm run test:deep', 'pnpm test:deep', 'yarn test:deep', 'bun run --silent test:deep']) assert.equal(runs(t, command, packages), 'src/deep/c.test.mjs', command);
  assert.equal(runs(t, 'npm install', packages), '', 'another command starts no script');
});

test('a runner that looks for the tests itself runs them all', t => {
  const all = Object.keys(repository).sort().join(' ');
  for (const command of ['bun test', 'bun --silent test', 'node --test', 'node --import tsx --test', 'node --test && echo done', 'node --test --test-reporter tap', 'node --test "$FILES"', 'npx vitest run', 'npx --no-install jest --ci', 'node_modules/.bin/mocha', 'ava']) assert.equal(runs(t, command), all, command);
  assert.equal(runs(t, '|\n          node --test \\\n            src/a.test.mjs'), 'src/a.test.mjs', 'the files stand on the next line');
  assert.equal(runs(t, 'node --test --test-reporter spec src/a.test.mjs'), 'src/a.test.mjs');
  assert.equal(runs(t, 'npm test', {'package.json': scripts({test: 'bun test'})}), all, 'through a script');
  assert.equal(runs(t, 'node --test src/a.test.mjs # not with jest-like tools'), 'src/a.test.mjs', 'only the runner itself counts');
});

test('reads patterns as the shell and Node do', t => {
  const one = 'src/a.test.mjs', two = 'src/a.test.mjs src/deep/c.test.mjs', three = 'src/a.test.mjs src/b.test.cjs src/deep/c.test.mjs';
  for (const [command, expected] of [
    ["node --test 'src/**/*.test.mjs'", two], ['node --test "**/*.test.mjs"', two], ['node --test "**/*.test.?(c|m)js"', three], ['node --test "**/*.test.@(mjs|cjs)"', three],
    ['node --test ./src/**/*.test.mjs', two], ['node --test "src/**/*.test.{mjs,cjs}"', three],
    ['node --test src/*.test.mjs', one], ['node --test ./src/*.test.mjs', one], ['node --test src/?.test.mjs', one], ['node --test src/[ab].test.mjs', one], ['node --test src/{a,z}.test.mjs', one],
    ['for file in src/*.test.mjs; do node "$file"; done', one], ['node --test $(ls src/*.test.mjs)', one], ["find src -name '*.test.mjs' -exec node {} +", two],
  ]) assert.equal(runs(t, command), expected, command);
});

test('counts what a workflow runs, in whatever folder, and not what it waits for', t => {
  assert.equal(runs(t, 'node --test a.test.mjs\n        working-directory: src'), 'src/a.test.mjs', 'named from a folder');
  assert.equal(runs(t, 'node --test ../src/a.test.mjs\n        working-directory: tools'), 'src/a.test.mjs');
  const waiting = "name: CI\non:\n  push:\n    paths:\n      - 'src/**/*.test.mjs'\n\n      # and\n      - src/b.test.cjs\njobs:\n  tests:\n    steps:\n      - run: node --test src/deep/er/d.test.ts\n";
  for (const text of [waiting, waiting.replace('on:', '"on":'), waiting.replaceAll('\n', '\r\n')]) assert.equal(runs(t, '', {'.github/workflows/ci.yml': text}), 'src/deep/er/d.test.ts', 'a path that starts a workflow is not run by it');
});

test('finds a test that another one brings in, whatever its ending', t => {
  for (const ending of ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx']) {
    for (const name of ['./parts/one.test', `./parts/one.test.${ending}`]) {
      assert.equal(runs(t, 'node --test src/a.test.mjs', {'src/a.test.mjs': `import '${name}';\n`, [`src/parts/one.test.${ending}`]: ''}), `src/a.test.mjs src/parts/one.test.${ending}`, `${name} for ${ending}`);
    }
  }
  assert.equal(runs(t, 'node --test src/a.test.mjs', {'src/a.test.mjs': "import './parts/one.test.js';\n", 'src/parts/one.test.ts': '', 'src/parts/two.test.ts': ''}), 'src/a.test.mjs src/parts/one.test.ts', 'TypeScript writes .js for a .ts file');
});

test('takes the names out of an import, not its keywords', () => {
  const texts = {
    talk: '// the type of a page\n', pages: '// pageCount\n', both: '// Page and pageCount\n',
  };
  const home = text => homeFor({contents: path => texts[path] ?? text}, 'new', Object.keys(texts));
  assert.equal(home("import {type pageCount} from './pages';"), 'pages');
  assert.equal(home("import { type Page, pageCount as count } from './pages';"), 'both');
  assert.equal(home("import {\n  type Page,\n  pageCount,\n} from './pages';"), 'both');
  assert.equal(home("import type {Page} from './pages';"), 'both');
  assert.equal(home("const {pageCount: count} = await import('./pages.mjs');"), 'pages');
  assert.equal(home("import {type as kind} from './pages';"), 'talk', 'here type is the name');
  assert.equal(home("import {type} from './pages';"), 'talk');
  assert.equal(home("import {type Row} from './rows';"), null, 'nobody speaks of Row');
});

const code = 'export const pageCount = (total, size) => Math.floor(total / size);\nexport const pageSize = 5;\n';
const files = {
  '.github/workflows/ci.yml': workflow(['node --test src/a-size.test.mjs src/screens.test.mjs']),
  'src/pages.mjs': code, 'src/a-size.test.mjs': "import {pageSize} from './pages.mjs';\n", 'src/screens.test.mjs': "import {pageCount} from './pages.mjs';\n// pageCount\n",
};
const newTest = {path: 'src/pages.test.mjs', content: "import {pageCount} from './pages.mjs';\npageCount(11, 5);\n"};
/** The checks on a change to pages.mjs, in a box that says yes to the new code and no to the old. */
function check(t, more, tests = [newTest], job = {kind: 'fix'}) {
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
