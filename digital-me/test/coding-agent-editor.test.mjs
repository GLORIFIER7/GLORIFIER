import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {makeRepository, withOtherGit} from './fixtures/coding-agent-repository.mjs';

// These tests drive the extension with a stand-in for the editor and for the coding agent. They
// show that the extension works as written. Nobody has tried it in a real VS Code yet.
const require = createRequire(import.meta.url);
const {createCommands} = require('../../integrations/vscode/commands.cjs');
const manifest = JSON.parse(readFileSync(new URL('../../integrations/vscode/package.json', import.meta.url), 'utf8'));

function editor(root, {kind = 'fix', goal = 'pageCount(11, 5) must be 3', button, cancelAfter} = {}) {
  const seen = {progress: [], messages: [], errors: [], opened: [], log: []};
  return {seen, vscode: {
    Uri: {file: path => ({fsPath: path})}, ProgressLocation: {Notification: 15},
    workspace: {
      workspaceFolders: root ? [{uri: {fsPath: root}}] : undefined,
      getConfiguration: () => ({get: name => ({modelEndpoint: 'http://127.0.0.1:8080', nodePath: process.execPath, cliPath: ''})[name]}),
      openTextDocument: async uri => uri,
    },
    window: {
      createOutputChannel: () => ({appendLine: line => seen.log.push(line), show() {}, dispose() {}}),
      showQuickPick: async items => items.find(item => item.kind === kind), showInputBox: async options => options.validateInput(goal) ? undefined : goal,
      showTextDocument: async uri => seen.opened.push(uri.fsPath), showErrorMessage: async text => { seen.errors.push(text); },
      showInformationMessage: async (text, ...buttons) => { seen.messages.push([text, ...buttons]); return button; },
      withProgress: async (_, work) => {
        const listeners = [];
        if (cancelAfter) setTimeout(() => listeners.forEach(listener => listener()), cancelAfter);
        return work({report: ({message}) => seen.progress.push(message)}, {onCancellationRequested: listener => listeners.push(listener)});
      },
    },
  }};
}
/** A stand-in for `glorifier code --json` that answers with a fixed change. */
function project(t, cli) {
  const root = makeRepository(t, {'src/pages.mjs': 'floor\n'});
  mkdirSync(join(root, 'scripts'));
  const patch = join(root, 'change.patch');
  writeFileSync(patch, 'diff --git a/src/pages.mjs b/src/pages.mjs\n--- a/src/pages.mjs\n+++ b/src/pages.mjs\n@@ -1 +1 @@\n-floor\n+ceil\n');
  writeFileSync(join(root, 'scripts/glorifier-cli.mjs'), cli ?? `
    import {writeFileSync} from 'node:fs';
    writeFileSync('arguments.json', JSON.stringify(process.argv.slice(2)));
    console.log(JSON.stringify({type: 'started'}));
    console.log(JSON.stringify({type: 'step', text: '1. read_file src/pages.mjs'}));
    console.log(JSON.stringify({type: 'ended', status: 'ready', title: 'Count the last page', summary: 'Rounds up.', files: ['src/pages.mjs'], patch: ${JSON.stringify(patch)}}));`);
  return root;
}

test('the manifest asks for trust, hides nothing and registers what the code provides', () => {
  assert.equal(manifest.capabilities.untrustedWorkspaces.supported, false);
  assert.deepEqual(manifest.dependencies ?? {}, {});
  assert.deepEqual(manifest.contributes.commands.map(({command}) => command).sort(), Object.keys(createCommands(editor(null).vscode)).sort());
  for (const setting of Object.values(manifest.contributes.configuration.properties)) assert.equal(setting.scope, 'machine', 'a repository can\'t set what is run');
});

test('runs the agent, shows its steps and the change, and applies it only on the button', async t => {
  const root = project(t), {vscode, seen} = editor(root);
  await createCommands(vscode)['glorifier.askForChange']();
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'arguments.json'), 'utf8')), ['code', 'fix', 'pageCount(11, 5) must be 3', '--model', 'http://127.0.0.1:8080', '--json']);
  assert.ok(seen.progress.includes('1. read_file src/pages.mjs'));
  assert.deepEqual(seen.opened, [join(root, 'change.patch')]);
  assert.deepEqual(seen.messages[0], ['Count the last page', 'Put it into my files']);
  assert.equal(readFileSync(join(root, 'src/pages.mjs'), 'utf8'), 'floor\n');
  const yes = editor(root, {button: 'Put it into my files'}), {path, ran} = withOtherGit(t), before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  process.env.PATH = path;
  await createCommands(yes.vscode)['glorifier.askForChange']();
  assert.ok(!ran(), 'a program called git that stands in front of the real one');
  assert.equal(readFileSync(join(root, 'src/pages.mjs'), 'utf8'), 'ceil\n');
});

test('tells a stopped job, a missing tool and a missing folder apart', async t => {
  const stopped = editor(project(t, 'console.log(JSON.stringify({type: "ended", status: "stopped", reason: "No model server answers."})); process.exitCode = 1;'));
  await createCommands(stopped.vscode)['glorifier.askForChange']();
  assert.match(stopped.seen.errors[0], /No model server answers/);
  const crashed = editor(project(t, 'console.log("not json"); process.exitCode = 3;'));
  await createCommands(crashed.vscode)['glorifier.askForChange']();
  assert.match(crashed.seen.errors[0], /ended without an answer/);
  const other = editor(makeRepository(t, {'a.txt': 'a\n'}));
  await createCommands(other.vscode)['glorifier.askForChange']();
  assert.match(other.seen.errors[0], /glorifier\.cliPath/);
  const none = editor(null);
  await createCommands(none.vscode)['glorifier.askForChange']();
  assert.match(none.seen.errors[0], /Open a folder/);
});

test('stops the agent when the person cancels', async t => {
  const root = project(t, 'process.on("SIGINT", () => { console.log(JSON.stringify({type: "ended", status: "stopped", reason: "The job was stopped."})); process.exit(1); }); console.log(JSON.stringify({type: "started"})); setInterval(() => {}, 1000);');
  const {vscode, seen} = editor(root, {cancelAfter: 400});
  await createCommands(vscode)['glorifier.askForChange']();
  assert.match(seen.errors[0], /The job was stopped/);
});
