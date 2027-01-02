import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {parseArgs} from 'node:util';
import {runCodingJob} from './agent.mjs';
import {grantLocally} from './grant.mjs';
import {JOB_KINDS, readJob} from './job.mjs';
import {createJournal} from './journal.mjs';
import {createModel} from './model.mjs';
import {createSandbox} from './sandbox.mjs';
import {openWorkspace} from './workspace.mjs';

// `glorifier code`: the coding agent on a person's own machine and repository. It works in a second
// checkout, so the files of the person change only after their yes, and it never commits or pushes.
const USAGE = `Usage: glorifier code <${JOB_KINDS.join('|')}> "what to do" [--model http://127.0.0.1:8080] [--check "npm run lint"] [--apply] [--json]

It needs Linux with bubblewrap, Node 24, git, and a model server on this machine that speaks the
OpenAI chat form with tools, for example: llama-server -m gpt-oss-20b-MXFP4.gguf --jinja -c 24576
--apply puts a checked change into your files without asking. --json writes events for an editor.`;

// Ctrl+C, a request to stop, and a closed terminal. Each ends the job and takes the second checkout away.
const STOPS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

export function readLocalCommand(args) {
  try {
    const {values, positionals} = parseArgs({args, allowPositionals: true, options: {
      model: {type: 'string', default: 'http://127.0.0.1:8080'}, check: {type: 'string', multiple: true, default: []}, apply: {type: 'boolean', default: false}, json: {type: 'boolean', default: false},
    }});
    const [kind, goal, ...rest] = positionals;
    if (!JOB_KINDS.includes(kind) || !goal || rest.length) throw Error('Say what kind of job it is, and what to do in quotes.');
    return {kind, goal, model: values.model, checks: values.check, apply: values.apply, json: values.json};
  } catch (error) { throw Error(`${error.message}\n\n${USAGE}`); }
}

/** What the person typed. Ctrl+C, Ctrl+D and a terminal that is closed meanwhile count as no. */
async function askOnTerminal(question, signal) {
  if (!process.stdin.isTTY) return 'n';
  // Line by line: key by key, Node throws from inside when the terminal is gone.
  const terminal = createInterface({input: process.stdin, output: process.stdout, terminal: false});
  try {
    return await Promise.race([terminal.question(question, {signal}), once(terminal, 'close').then(() => 'n')]);
  } catch { return 'n'; } finally { terminal.close(); }
}

/** One line for a person about an event of the journal, or null. */
function words(event) {
  if (event.type === 'model.answered' && event.call) {
    const {path, command, text, title} = event.call.arguments ?? {};
    return `${String(event.step).padStart(3)}. ${event.call.name} ${(path ?? command ?? text ?? title ?? '').split('\n')[0].slice(0, 100)}`.trimEnd();
  }
  if (event.type === 'change.checked' && !event.ok) return `     Not done yet: ${event.feedback.split('\n')[0]}`;
  return null;
}

export async function runLocal(args, {cwd = process.cwd(), output = console.log, error = console.error, ask = askOnTerminal} = {}) {
  let command;
  try { command = readLocalCommand(args); } catch (failure) { error(failure.message); return 2; }
  const {kind, goal, json} = command;
  const tell = text => { if (!json) output(text); };
  const event = value => { if (json) output(JSON.stringify(value)); };
  const fail = reason => { if (json) event({type: 'ended', status: 'stopped', reason}); else error(reason); return 1; };

  const git = (folder, ...rest) => spawnSync('/usr/bin/git', ['-C', folder, ...rest], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  if (top.status !== 0) return fail('Start this inside a git repository with at least one commit.');
  const root = top.stdout.trim(), folder = mkdtempSync(join(tmpdir(), 'glorifier-code-')), copy = join(folder, 'work');
  const stop = new AbortController(), interrupt = () => stop.abort();
  for (const signal of STOPS) process.once(signal, interrupt);
  try {
    const added = git(root, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', '--quiet', copy, 'HEAD');
    if (added.status !== 0) return fail(`A second checkout could not be made: ${added.stderr.trim().slice(0, 300)}`);
    if (git(root, 'status', '--porcelain').stdout.trim()) tell('Your uncommitted changes are not part of this job. The agent works from your last commit.');

    const workspace = openWorkspace(copy);
    const job = readJob({id: `local-${Date.now()}`, kind, goal, checks: command.checks, base: workspace.base});
    event({type: 'started', kind, goal: job.goal, base: workspace.base});
    const journal = createJournal({onEvent: entry => {
      const line = words(entry);
      if (!line) return;
      tell(line);
      event({type: 'step', text: line.trim()});
    }});
    const result = await runCodingJob({
      job, grant: grantLocally(job), workspace, journal, signal: stop.signal, model: createModel({endpoint: command.model}), sandbox: createSandbox({workspace, modules: join(root, 'node_modules')}),
    });
    writeFileSync(join(folder, 'journal.jsonl'), journal.text());
    if (result.status === 'answered') {
      tell(`\n${result.title}\n\n${result.summary}`);
      event({type: 'ended', status: 'answered', title: result.title, summary: result.summary});
      return 0;
    }
    if (result.status !== 'ready') return fail(result.reason);

    const {files, diff} = workspace.changes(), patch = join(folder, 'change.patch');
    writeFileSync(patch, diff);
    tell(`\n${result.title}\n\n${result.summary}\n\n${result.checks.map(check => `${check.name}: ${check.outcome}`).join('\n')}\n\n${diff}`);
    const apply = command.apply || !json && /^y(?:es)?$/i.test((await ask('Put this change into your files? [y/N] ', stop.signal)).trim());
    if (apply) {
      // All of it or nothing: git checks every file before it writes the first one.
      const applied = git(root, 'apply', '--whitespace=nowarn', patch);
      if (applied.status !== 0) return fail(`The change does not fit your files as they are now, so nothing was changed. It is kept in ${patch}`);
      tell('The change is in your files. Nothing was committed.');
    } else tell(`Your files are as they were. The change is kept in ${patch}`);
    event({type: 'ended', status: 'ready', title: result.title, summary: result.summary, checks: result.checks, files: files.map(file => file.path), patch, applied: apply});
    return 0;
  } catch (failure) {
    return fail(failure.message);
  } finally {
    for (const signal of STOPS) process.off(signal, interrupt);
    git(root, 'worktree', 'remove', '--force', copy);
    rmSync(copy, {recursive: true, force: true});
  }
}
