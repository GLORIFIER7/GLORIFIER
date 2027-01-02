import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openWorkspace} from '../src/coding-agent/workspace.mjs';
import {makeRepository} from './fixtures/coding-agent-repository.mjs';

const pages = 'export function pageCount(total, size) {\n  return Math.floor(total / size);\n}\n';
function open(t, files = {}) {
  const root = makeRepository(t, {'src/pages.mjs': pages, 'README.md': '# Pages\n', ...files});
  return {root, workspace: openWorkspace(root)};
}

test('lists folders with their size and finds files by part of their name', t => {
  const {workspace} = open(t, {'src/deep/a.mjs': 'a\n', 'src/deep/b.mjs': 'b\n'});
  assert.match(workspace.list({}).text, /^README\.md\nsrc\/ \(3 files\)$/m);
  assert.match(workspace.list({path: 'src'}).text, /^src\/deep\/ \(2 files\)\nsrc\/pages\.mjs$/m);
  assert.match(workspace.list({name: 'PAGES'}).text, /^src\/pages\.mjs$/m);
  assert.equal(workspace.list({path: 'missing'}).ok, false);
});

test('searches tracked and new files and cuts long answers', t => {
  const {workspace} = open(t, {'src/many.mjs': 'needle\n'.repeat(200), 'src/wide.mjs': `needle ${'x'.repeat(900)}\n`});
  workspace.write({path: 'src/new.mjs', content: 'const fresh = 1;\n'});
  assert.match(workspace.search({text: 'fresh ='}).text, /^src\/new\.mjs:1: const fresh = 1;$/m);
  const many = workspace.search({text: 'needle', path: 'src/many.mjs'});
  assert.match(many.text, /200 matches, the first 25 are shown/);
  assert.ok(workspace.search({text: 'needle', path: 'src/wide.mjs'}).text.length < 400);
  assert.match(workspace.search({text: 'page.ount\\(', regex: true}).text, /src\/pages\.mjs:1:/);
  assert.match(workspace.search({text: 'page.ount('}).text, /No match/);
  assert.equal(workspace.search({text: '(', regex: true}).ok, false);
});

test('reads numbered lines in bounded parts', t => {
  const {workspace} = open(t, {'src/long.mjs': Array.from({length: 500}, (_, i) => `line ${i + 1}`).join('\n') + '\n'});
  const first = workspace.read({path: 'src/long.mjs'});
  assert.match(first.text, /^src\/long\.mjs, lines 1 to 160 of 500\n1\| line 1\n2\| line 2\n/);
  assert.match(workspace.read({path: 'src/long.mjs', start: 490, end: 900}).text, /lines 490 to 500 of 500\n490\| line 490\n/);
  const wrong = workspace.read({path: 'src/page.mjs'});
  assert.equal(wrong.ok, false);
  assert.match(wrong.text, /Did you mean src\/pages\.mjs\?/);
});

test('shows a long line whole when only a few lines are asked for', t => {
  const wide = `const wide = '${'x'.repeat(700)}';`, {workspace} = open(t, {'src/wide.mjs': `${'short();\n'.repeat(20)}${wide}\n`});
  assert.match(workspace.read({path: 'src/wide.mjs'}).text, /x…\n\(A line that ends in … goes on\. Read up to 5 lines to see all of it\.\)\n$/);
  assert.ok(workspace.read({path: 'src/wide.mjs', start: 19, end: 21}).text.endsWith(`21| ${wide}\n`));
  assert.doesNotMatch(workspace.read({path: 'src/wide.mjs', end: 10}).text, /goes on/);
});

test('refuses credentials, git internals, outside paths and links', t => {
  const {root, workspace} = open(t, {'src/key.mjs': `const k = 'ghp_${'a1'.repeat(18)}';\n`});
  const outside = mkdtempSync(join(tmpdir(), 'coding-agent-outside-'));
  t.after(() => rmSync(outside, {recursive: true, force: true}));
  writeFileSync(join(outside, 'secret.txt'), 'outside\n');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'src/link.txt'));
  symlinkSync(outside, join(root, 'linked'));
  for (const path of ['.git/config', '../x', '.env', 'src/link.txt', 'linked/secret.txt', 'src/key.mjs', 'src']) {
    assert.equal(workspace.read({path}).ok, false, path);
  }
  assert.equal(workspace.write({path: 'linked/new.mjs', content: 'x\n'}).ok, false);
  assert.doesNotMatch(workspace.search({text: 'ghp_'}).text, /a1a1/);
});

test('replaces one exact piece of text', t => {
  const {root, workspace} = open(t);
  const result = workspace.edit({path: 'src/pages.mjs', old_text: 'Math.floor(total / size)', new_text: 'Math.ceil(total / size)'});
  assert.equal(result.ok, true);
  assert.match(result.text, /2\| {3}return Math\.ceil\(total \/ size\);/);
  assert.equal(readFileSync(join(root, 'src/pages.mjs'), 'utf8'), pages.replace('floor', 'ceil'));
});

test('helps a model whose text does not match exactly', t => {
  const {root, workspace} = open(t, {'src/twice.mjs': 'go();\nstop();\ngo();\n', 'src/crlf.mjs': 'a();\r\nb();\r\n'});
  const copied = workspace.edit({path: 'src/pages.mjs', old_text: '2|   return Math.floor(total / size);  ', new_text: '2|   return Math.ceil(total / size);'});
  assert.equal(copied.ok, true);
  assert.equal(readFileSync(join(root, 'src/pages.mjs'), 'utf8'), pages.replace('floor', 'ceil'));
  const indented = workspace.edit({path: 'src/pages.mjs', old_text: 'return   Math.ceil(total/size);', new_text: 'x'});
  assert.equal(indented.ok, false);
  assert.match(indented.text, /closest text in the file is:\n {2}return Math\.ceil\(total \/ size\);/);
  const twice = workspace.edit({path: 'src/twice.mjs', old_text: 'go();', new_text: 'run();'});
  assert.equal(twice.ok, false);
  assert.match(twice.text, /2 places, at lines 1 and 3/);
  assert.equal(workspace.edit({path: 'src/crlf.mjs', old_text: 'a();\nb();', new_text: 'a();\nc();'}).ok, true);
  assert.equal(readFileSync(join(root, 'src/crlf.mjs'), 'utf8'), 'a();\r\nc();\r\n');
  assert.equal(workspace.edit({path: 'src/pages.mjs', old_text: 'total', new_text: 'total'}).ok, false);
});

test('takes the marks of a patch out of new text', t => {
  const {root, workspace} = open(t, {'a.mjs': 'one();\ntwo();\nthree();\n'});
  assert.equal(workspace.edit({path: 'a.mjs', old_text: 'two();', new_text: 'two();\n+more();\n+'}).ok, true);
  assert.equal(readFileSync(join(root, 'a.mjs'), 'utf8'), 'one();\ntwo();\nmore();\n\nthree();\n');
  workspace.edit({path: 'a.mjs', old_text: 'one();\ntwo();', new_text: '-one();\n+first();\n two();'});
  assert.equal(readFileSync(join(root, 'a.mjs'), 'utf8'), 'first();\ntwo();\nmore();\n\nthree();\n');
  workspace.edit({path: 'a.mjs', old_text: 'three();', new_text: 'const sum = 1\n  + 2;'});
  assert.match(readFileSync(join(root, 'a.mjs'), 'utf8'), /const sum = 1\n {2}\+ 2;/, 'a plus that is code stays');
  workspace.edit({path: 'a.mjs', old_text: 'const sum = 1\n  + 2;', new_text: 'const sum = ready\n+  ? 1\n+  : 2;'});
  assert.match(readFileSync(join(root, 'a.mjs'), 'utf8'), /const sum = ready\n {2}\? 1\n {2}: 2;/, 'also when only the first line has no mark');
  writeFileSync(join(root, 'a.mjs'), 'one();\n+two();\n+three();\n');
  workspace.replace({path: 'a.mjs', start: 2, end: 3, new_text: '+two();\n+three();'});
  assert.equal(readFileSync(join(root, 'a.mjs'), 'utf8'), 'one();\ntwo();\nthree();\n', 'also when the marks are in the file already');
});

test('tidies what a patch leaves behind: context lines, indentation, spaces and empty lines at the end', t => {
  const code = 'function run() {\n  const a = 1;\n  return a;\n}\n', {root, workspace} = open(t, {'a.mjs': code, 'b.md': '- one\n'});
  const text = name => readFileSync(join(root, name), 'utf8');
  workspace.replace({path: 'a.mjs', start: 3, end: 4, new_text: '   return a;\n }\n+\n+run();  '});
  assert.equal(text('a.mjs'), `${code}\nrun();\n`, 'context lines are known from the whole file');
  workspace.edit({path: 'a.mjs', old_text: '  const a = 1;\n', new_text: '   const a = 1;\n   const b = [\n     2,\n   ];\n'});
  assert.match(text('a.mjs'), /\{\n {2}const a = 1;\n {2}const b = \[\n {4}2,\n {2}\];\n {2}return/, 'one space too many on every line');
  workspace.edit({path: 'a.mjs', old_text: '  const a = 1;\n', new_text: '  const a = 1;\n   if (!a) {\n     run();\n   }\n'});
  assert.match(text('a.mjs'), /\{\n {2}const a = 1;\n {2}if \(!a\) \{\n {4}run\(\);\n {2}\}\n {2}const b/, 'or on some of them');
  workspace.insert({path: 'a.mjs', after: 0, new_text: '/**\n * Words.\n */'});
  assert.match(text('a.mjs'), /^\/\*\*\n \* Words\.\n \*\/\nfunction/, 'a comment keeps its odd spaces');
  workspace.edit({path: 'a.mjs', old_text: 'run();\n', new_text: 'run();\n\n\n'});
  assert.ok(text('a.mjs').endsWith('run();\n') && !text('a.mjs').endsWith('\n\n'));
  workspace.write({path: 'c.mjs', content: 'const c = 1; \n\n'});
  assert.equal(text('c.mjs'), 'const c = 1;\n');
  workspace.edit({path: 'b.md', old_text: '- one', new_text: '- one  \n  more'});
  assert.equal(text('b.md'), '- one  \n  more\n', 'two spaces at a line end mean something in Markdown');
});

test('gives new lines without indentation the place of the lines around them', t => {
  const code = 'function run() {\n  if (a) {\n    one();\n  }\n}\n', {root, workspace} = open(t, {'a.mjs': code, 'b.md': '- one\n  more\n'});
  const text = name => readFileSync(join(root, name), 'utf8');
  workspace.replace({path: 'a.mjs', start: 3, end: 3, new_text: 'two();'});
  assert.equal(text('a.mjs'), code.replace('one', 'two'));
  workspace.replace({path: 'a.mjs', start: 2, end: 4, new_text: 'if (b) {\n  one();\n}'});
  assert.equal(text('a.mjs'), code.replace('(a)', '(b)'), 'a whole block moves as one');
  workspace.replace({path: 'a.mjs', start: 2, end: 4, new_text: 'if (c) {\n    one();\n  }'});
  assert.equal(text('a.mjs'), code.replace('(a)', '(c)'), 'only the first line had lost it');
  workspace.insert({path: 'a.mjs', after: 3, new_text: 'three();'});
  workspace.insert({path: 'a.mjs', after: 6, new_text: 'run();'});
  assert.equal(text('a.mjs'), 'function run() {\n  if (c) {\n    one();\n    three();\n  }\n}\nrun();\n');
  workspace.replace({path: 'a.mjs', start: 7, end: 7, new_text: 'run();\n    if (d) {\n      run();\n    }'});
  assert.ok(text('a.mjs').endsWith('\n}\nrun();\nif (d) {\n  run();\n}\n'), 'after a finished statement nothing stands deeper');
  workspace.insert({path: 'a.mjs', after: 10, new_text: 'const e = run()\n  .then(run);'});
  assert.ok(text('a.mjs').endsWith('const e = run()\n  .then(run);\n'), 'a statement that goes on keeps its step');
  workspace.insert({path: 'b.md', after: 2, new_text: '- two'});
  assert.equal(text('b.md'), '- one\n  more\n- two\n', 'only in code');
});

test('puts lines after a finished statement beside it, also in a change by its text', t => {
  const code = 'function run() {\n  if (!a) return;\n  return `${a} b`;\n}\n', {root, workspace} = open(t, {'a.mjs': code, 'b.md': '- one;\n'});
  const text = name => readFileSync(join(root, name), 'utf8');
  // The shape that the real model gave its change on January 2, with and without the spaces in front of the quoted line.
  for (const step of ['  ', '']) {
    workspace.edit({path: 'a.mjs', old_text: `${step}return \`\${a} b\`;`, new_text: `${step}const c = run;\n    if (c) {\n      run();\n    }\n    return \`\${a} b\`;`});
    assert.equal(text('a.mjs'), 'function run() {\n  if (!a) return;\n  const c = run;\n  if (c) {\n    run();\n  }\n  return `${a} b`;\n}\n');
    workspace.edit({path: 'a.mjs', old_text: '  const c = run;\n  if (c) {\n    run();\n  }\n', new_text: ''});
    assert.equal(text('a.mjs'), code);
  }
  workspace.edit({path: 'a.mjs', old_text: 'if (!a) return;', new_text: 'const c = run()\n    .then(run);'});
  assert.match(text('a.mjs'), /\n {2}const c = run\(\)\n {4}\.then\(run\);\n/, 'a statement that goes on keeps its step');
  workspace.edit({path: 'a.mjs', old_text: '()\n    .then(run);', new_text: '();\n    run();'});
  assert.match(text('a.mjs'), /\n {2}const c = run\(\);\n {2}run\(\);\n/, 'also from the middle of a line');
  workspace.edit({path: 'b.md', old_text: '- one;', new_text: '- one;\n  more'});
  assert.equal(text('b.md'), '- one;\n  more\n', 'only in code');
  workspace.write({path: 'c.mjs', content: 'switch (a) {\n  case 1:\n}\n'});
  workspace.edit({path: 'c.mjs', old_text: '  case 1:', new_text: '  case 1: run();\n    break;'});
  workspace.insert({path: 'c.mjs', after: 3, new_text: '  default: run();\n    stop();'});
  assert.equal(text('c.mjs'), 'switch (a) {\n  case 1: run();\n    break;\n  default: run();\n    stop();\n}\n', 'what belongs to a case stands deeper');
  const words = 'run();\n    const words = `\n      two\n    `;';
  workspace.edit({path: 'a.mjs', old_text: '  run();\n', new_text: `  ${words}\n`});
  assert.ok(text('a.mjs').includes(words), 'a text over several lines keeps every space');
  workspace.replace({path: 'a.mjs', start: 1, end: 1, new_text: `${words}\nfunction run() {`});
  assert.ok(text('a.mjs').startsWith(words), 'also in a change by lines');
});

test('changes lines by their number', t => {
  const {root, workspace} = open(t, {'a.mjs': 'one();\ntwo();\nthree();\n', 'CLAUDE.md': 'rules\n'});
  const text = () => readFileSync(join(root, 'a.mjs'), 'utf8');
  const added = workspace.insert({path: 'a.mjs', after: 2, new_text: '3| // note\n4| half();'});
  assert.match(added.text, /2\| two\(\);\n3\| \/\/ note\n4\| half\(\);\n5\| three/);
  assert.equal(text(), 'one();\ntwo();\n// note\nhalf();\nthree();\n');
  workspace.insert({path: 'a.mjs', after: 0, new_text: '// top'});
  workspace.insert({path: 'a.mjs', after: 6, new_text: '// end\n'});
  assert.equal(text(), '// top\none();\ntwo();\n// note\nhalf();\nthree();\n// end\n');
  const replaced = workspace.replace({path: 'a.mjs', start: 4, end: 5, new_text: '+middle();'});
  assert.match(replaced.text, /^Changed a\.mjs\. These lines are gone:\n\/\/ note\nhalf\(\);\nIt now reads:\n2\| one/, 'a wrong line number shows at once');
  assert.equal(text(), '// top\none();\ntwo();\nmiddle();\nthree();\n// end\n');
  workspace.replace({path: 'a.mjs', start: 6, end: 6, new_text: ''});
  assert.equal(text(), '// top\none();\ntwo();\nmiddle();\nthree();\n');
  for (const range of [{start: 0, end: 1}, {start: 3, end: 2}, {start: 5, end: 6}]) assert.match(workspace.replace({path: 'a.mjs', ...range, new_text: 'x'}).text, /has 5 lines/);
  assert.match(workspace.insert({path: 'a.mjs', after: 6, new_text: 'x'}).text, /has 5 lines/);
  assert.match(workspace.insert({path: 'CLAUDE.md', after: 1, new_text: 'x'}).text, /for the owner to change/);
});

test('creates new files, never overwrites an existing one and keeps owner files closed', t => {
  const {root, workspace} = open(t, {'.gitignore': 'dist\n', 'package.json': '{}\n'});
  assert.equal(workspace.write({path: 'src/more/new.mjs', content: 'export const a = 1;'}).ok, true);
  assert.equal(readFileSync(join(root, 'src/more/new.mjs'), 'utf8'), 'export const a = 1;\n');
  assert.equal(workspace.write({path: 'src/more/new.mjs', content: 'export const a = 2;\n'}).ok, true);
  const existing = workspace.write({path: 'src/pages.mjs', content: 'x\n'});
  assert.equal(existing.ok, false);
  assert.match(existing.text, /edit_file/);
  assert.match(workspace.write({path: 'dist/a.js', content: 'x\n'}).text, /ignored by git/);
  assert.match(workspace.edit({path: 'package.json', old_text: '{}', new_text: '{"a":1}'}).text, /owner/);
  assert.match(workspace.write({path: '.github/workflows/a.yml', content: 'x\n'}).text, /owner/);
});

test('reports the change from git, by content, and takes it back', t => {
  const {root, workspace} = open(t, {'src/old.mjs': 'old\n'});
  assert.deepEqual(workspace.changes().files, []);
  workspace.edit({path: 'src/pages.mjs', old_text: 'floor', new_text: 'ceil'});
  workspace.write({path: 'src/new.mjs', content: 'export const a = 1;\n'});
  workspace.remove({path: 'src/old.mjs'});
  const change = workspace.changes();
  assert.deepEqual(change.files.map(({path, kind, additions, deletions}) => [path, kind, additions, deletions]),
    [['src/new.mjs', 'added', 1, 0], ['src/old.mjs', 'deleted', 0, 1], ['src/pages.mjs', 'changed', 1, 1]]);
  assert.match(change.diff, /^-  return Math\.floor/m);
  assert.match(change.diff, /^\+  return Math\.ceil/m);
  assert.equal(execFileSync('git', ['-C', root, 'diff', '--cached', '--name-only'], {encoding: 'utf8'}), '', 'the real index is untouched');
  for (const path of ['src/pages.mjs', 'src/new.mjs', 'src/old.mjs']) assert.equal(workspace.revert({path}).ok, true, path);
  assert.deepEqual(workspace.changes().files, []);
});

test('pins the base commit and ignores hooks and settings of the repository', t => {
  const {root, workspace} = open(t);
  assert.match(workspace.base, /^[0-9a-f]{40}$/);
  mkdirSync(join(root, '.git/hooks'), {recursive: true});
  const marker = join(root, '.git/ran');
  writeFileSync(join(root, '.git/fsmonitor.sh'), `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(join(root, '.git/fsmonitor.sh'), 0o755);
  execFileSync('git', ['-C', root, 'config', 'core.fsmonitor', join(root, '.git/fsmonitor.sh')]);
  execFileSync('git', ['-C', root, 'config', 'diff.external', join(root, '.git/fsmonitor.sh')]);
  workspace.edit({path: 'src/pages.mjs', old_text: 'floor', new_text: 'ceil'});
  assert.equal(workspace.changes().files.length, 1);
  assert.throws(() => readFileSync(marker), {code: 'ENOENT'});
  assert.throws(() => openWorkspace(join(root, 'src')), /top folder/);
});

test('refuses to start on a checkout that already holds changes', t => {
  const {root} = open(t);
  writeFileSync(join(root, 'README.md'), 'changed\n');
  assert.throws(() => openWorkspace(root), /clean checkout/);
});

test('puts a candidate in whole or not at all', t => {
  const {root} = open(t, {'src/old.mjs': 'old\n'}), other = mkdtempSync(join(tmpdir(), 'coding-agent-apply-'));
  t.after(() => rmSync(other, {recursive: true, force: true}));
  symlinkSync(tmpdir(), join(root, 'linked'));
  execFileSync('git', ['-C', root, 'add', 'linked']);
  execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'link']);
  cpSync(root, other, {recursive: true});
  const made = openWorkspace(root), clean = openWorkspace(other);
  made.edit({path: 'src/pages.mjs', old_text: 'floor', new_text: 'ceil'});
  made.remove({path: 'src/old.mjs'});
  const candidate = made.candidate();
  const last = [
    [{path: 'CLAUDE.md', before: null, contents: ''}, /for the owner/],
    [{path: 'src/gone.mjs', before: 'a'.repeat(64), contents: ''}, /not the file that the change was made from/],
    [{path: 'linked/new.mjs', before: null, contents: ''}, /can't be written/],
  ];
  for (const [file, message] of last) {
    assert.throws(() => clean.apply({...candidate, files: [...candidate.files, file]}), message);
    assert.deepEqual(clean.changes().files, [], file.path);
  }
  clean.apply(candidate);
  assert.equal(clean.candidate().sha256, candidate.sha256);
});

test('counts pieces that overlap, so that an edit is never a guess', t => {
  const {root, workspace} = open(t, {'a.mjs': 'export const s = "ababa";\n'});
  assert.match(workspace.edit({path: 'a.mjs', old_text: 'aba', new_text: 'X'}).text, /in 2 places/);
  assert.equal(readFileSync(join(root, 'a.mjs'), 'utf8'), 'export const s = "ababa";\n');
});

test('leaves spaces alone where they are part of a text or stand in the middle of a line', t => {
  const message = 'export const message = `\nhello\n`;\n', {root, workspace} = open(t, {'a.mjs': message, 'b.md': '```\none\n```\n- two\n', 'c.mjs': 'const a=1;\n'});
  const text = name => readFileSync(join(root, name), 'utf8');
  workspace.edit({path: 'a.mjs', old_text: 'hello', new_text: ' world\n   wide'});
  assert.equal(text('a.mjs'), message.replace('hello', ' world\n   wide'), 'inside a template literal');
  workspace.insert({path: 'a.mjs', after: 2, new_text: 'plain'});
  workspace.replace({path: 'a.mjs', start: 4, end: 4, new_text: ' odd;\n      deep'});
  assert.equal(text('a.mjs'), message.replace('hello', ' world\nplain\n odd;\n      deep'), 'also by line number');
  workspace.edit({path: 'c.mjs', old_text: '=1;', new_text: ' = 1 +\n   run();'});
  assert.equal(text('c.mjs'), 'const a = 1 +\n  run();\n', 'the first line goes on in the middle of an old one, the next one is code');
  workspace.edit({path: 'c.mjs', old_text: 'run();', new_text: 'run(`\n one\n`);\n   stop();'});
  assert.equal(text('c.mjs'), 'const a = 1 +\n  run(`\n one\n`);\n  stop();\n', 'a template literal in the new text itself');
  workspace.edit({path: 'b.md', old_text: 'one', new_text: 'one\n three'});
  assert.equal(text('b.md'), '```\none\n three\n```\n- two\n', 'a fenced block of a document');
});

test('a backtick in a remark does not hide where a text begins', t => {
  const message = '// `\nexport const message = `\nhello\n`;\n', late = `const a = 1; ${message}`, twice = `${late}const b = 2; // \`\n`;
  const {root, workspace} = open(t, {'a.mjs': message, 'b.mjs': late, 'd.mjs': twice, 'c.mjs': '// `\nfunction f() {\n  return 1;\n}\n'});
  const text = name => readFileSync(join(root, name), 'utf8');
  for (const [name, old] of [['a.mjs', message], ['b.mjs', late], ['d.mjs', twice]]) {
    workspace.edit({path: name, old_text: 'hello', new_text: ' world'});
    assert.equal(text(name), old.replace('hello', ' world'), name);
    workspace.insert({path: name, after: 3, new_text: 'plain;\n      deep'});
    assert.equal(text(name), old.replace('hello', ' world\nplain;\n      deep'), `${name} by line number`);
  }
  workspace.edit({path: 'c.mjs', old_text: '  return 1;', new_text: '  run();\n   return 1;'});
  assert.equal(text('c.mjs'), '// `\nfunction f() {\n  run();\n  return 1;\n}\n', 'code after such a remark is still code');
});

test('a file takes the place of a folder that is empty again, and the other way round', t => {
  const {root, workspace} = open(t, {'lib/only.mjs': 'only\n', 'tool': 'tool\n'});
  workspace.remove({path: 'lib/only.mjs'});
  assert.ok(!existsSync(join(root, 'lib')), 'git knows no empty folders');
  assert.equal(workspace.write({path: 'lib', content: 'now a file\n'}).ok, true);
  workspace.remove({path: 'tool'});
  assert.equal(workspace.write({path: 'tool/a.mjs', content: 'a\n'}).ok, true);
  workspace.write({path: 'new.mjs', content: 'new\n'});
  const passed = workspace.candidate();
  workspace.remove({path: 'new.mjs'});
  workspace.write({path: 'new.mjs/child.txt', content: 'child\n'});
  workspace.revert({path: 'tool/a.mjs'});
  workspace.revert({path: 'tool'});
  workspace.restore(passed);
  assert.equal(workspace.candidate().sha256, passed.sha256);
  assert.equal(readFileSync(join(root, 'new.mjs'), 'utf8'), 'new\n');
});

test('what the reviewer sees is what would be published, byte for byte', t => {
  const {root, workspace} = open(t);
  assert.match(workspace.write({path: 'docs/.gitattributes', content: 'a.md ident\n'}).text, /owner/, 'settings that change how git shows a file');
  // Settings that were there before the job could do the same.
  writeFileSync(join(root, '.git/info/attributes'), 'a.md ident\n');
  workspace.write({path: 'a.md', content: '$Id: hidden words $\n'});
  assert.doesNotMatch(workspace.changes().diff, /hidden words/, 'git leaves the words out of the diff');
  assert.throws(() => workspace.candidate(), /a\.md.*other bytes/);
});

test('takes long runs of empty lines and spaces without a stall', t => {
  const {workspace} = open(t, {'a.md': `${'\n'.repeat(400_000)}end\n`, 'b.mjs': 'b();\n'}), started = performance.now();
  assert.equal(workspace.edit({path: 'a.md', old_text: 'end', new_text: 'the end'}).ok, true);
  assert.equal(workspace.write({path: 'c.mjs', content: `${'\n'.repeat(55_000)}c();`}).ok, true);
  assert.equal(workspace.edit({path: 'b.mjs', old_text: 'b();', new_text: `b('${' '.repeat(200_000)}');`}).ok, true);
  assert.ok(performance.now() - started < 3_000, `${Math.round(performance.now() - started)} ms`);
});
