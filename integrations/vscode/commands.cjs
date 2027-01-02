'use strict';
const {execFile, spawn} = require('node:child_process');
const {existsSync} = require('node:fs');
const {join} = require('node:path');

// The editor side of `glorifier code`. It starts that command, shows what it says, and puts a change
// into the files only when the person presses the button. All limits are those of the command.
const KINDS = [
  {label: 'Fix something', kind: 'fix'}, {label: 'Add something', kind: 'feature'}, {label: 'Tidy code without changing what it does', kind: 'refactor'},
  {label: 'Add tests', kind: 'test'}, {label: 'Write documentation', kind: 'docs'}, {label: 'Answer a question', kind: 'question'},
];
const APPLY = 'Put it into my files';

/** Runs the command and resolves to its last event, or to null when it ended without one. */
function runAgent({node, cli, args, cwd, onStep, onCancel}) {
  return new Promise(resolve => {
    const child = spawn(node, [cli, ...args], {cwd, stdio: ['ignore', 'pipe', 'pipe']});
    let rest = '', last = null, trouble = '';
    onCancel(() => child.kill('SIGINT'));
    child.stdout.setEncoding('utf8').on('data', part => {
      const lines = (rest + part).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'step') onStep(event.text);
        if (event.type === 'ended') last = event;
      }
    });
    child.stderr.setEncoding('utf8').on('data', part => { trouble = (trouble + part).slice(-2_000); });
    child.once('error', error => resolve({event: null, trouble: error.message}));
    child.once('close', () => resolve({event: last, trouble}));
  });
}

exports.createCommands = vscode => {
  let channel;
  const log = line => (channel ??= vscode.window.createOutputChannel('GLORIFIER')).appendLine(line);

  async function askForChange() {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) return vscode.window.showErrorMessage('Open a folder with a git repository first.');
    const settings = vscode.workspace.getConfiguration('glorifier');
    const cli = settings.get('cliPath') || join(folder, 'scripts', 'glorifier-cli.mjs');
    if (!existsSync(cli)) return vscode.window.showErrorMessage('The GLORIFIER command is not in this folder. Set glorifier.cliPath to your glorifier-cli.mjs.');

    const choice = await vscode.window.showQuickPick(KINDS, {placeHolder: 'What should the coding agent do?'});
    if (!choice) return undefined;
    const goal = await vscode.window.showInputBox({
      prompt: 'Say what you see now and what you want instead. One small job at a time works best.', ignoreFocusOut: true,
      validateInput: text => text.trim().length < 10 ? 'Write at least ten characters.' : undefined,
    });
    if (!goal) return undefined;

    log(`${choice.label}: ${goal}`);
    const {event, trouble} = await vscode.window.withProgress({location: vscode.ProgressLocation.Notification, title: 'GLORIFIER is at work', cancellable: true}, (progress, token) => runAgent({
      node: settings.get('nodePath') || 'node', cli, cwd: folder, args: ['code', choice.kind, goal, '--model', settings.get('modelEndpoint'), '--json'],
      onStep: text => { progress.report({message: text}); log(text); }, onCancel: stop => token.onCancellationRequested(stop),
    }));
    if (!event) return vscode.window.showErrorMessage(`The coding agent ended without an answer. ${trouble.split('\n')[0]}`.trim());
    if (event.status === 'answered') { log(event.summary); channel.show(); return undefined; }
    if (event.status !== 'ready') return vscode.window.showErrorMessage(event.reason);

    log(event.summary);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(event.patch)));
    if (await vscode.window.showInformationMessage(event.title, APPLY) !== APPLY) return undefined;
    const problem = await new Promise(resolve => execFile('/usr/bin/git', ['-C', folder, 'apply', '--whitespace=nowarn', event.patch], (error, _, text) => resolve(error ? text || error.message : null)));
    return problem
      ? vscode.window.showErrorMessage(`The change does not fit your files as they are now, so nothing was changed. ${problem.split('\n')[0]}`)
      : vscode.window.showInformationMessage('The change is in your files. Nothing was committed.');
  }
  return {'glorifier.askForChange': askForChange};
};
