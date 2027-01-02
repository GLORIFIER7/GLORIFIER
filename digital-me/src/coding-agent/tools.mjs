import {createHash} from 'node:crypto';
import {createGovernedToolGate} from '../../../src/lib/ai/agent-harness-tool-gate.ts';
import {condense, syntaxCommand} from './checks.mjs';
import {grantForCall, PRINCIPAL} from './grant.mjs';
import {workspacePath} from './policy.mjs';

// What the model can ask for. Every call that touches a file or runs a command goes through the
// governed tool gate, which wants a valid permission for this job each time: these tools, this
// workspace, this commit, no cost, until it expires (see grant.mjs). There is no tool to publish,
// merge, deploy, spend or go online.
const text = description => ({type: 'string', description});
const line = description => ({type: 'integer', description});
const PATH = text('Path in the repository, such as src/lib/example.ts.');
const SPECIFICATIONS = {
  list_files: ['Show what is in a folder, or find files by a part of their name.', {path: text('Folder. Leave it out for the top folder.'), name: text('Part of a file name.')}, [], 'low'],
  search: ['Find the lines that contain a text, in the whole repository or in one folder or file.', {text: text('The exact text to find.'), path: text('Folder or file to search in.'), regex: {type: 'boolean', description: 'True if text is a regular expression.'}}, ['text'], 'low'],
  read_file: ['Read a file with line numbers, at most 160 lines at a time.', {path: PATH, start: line('First line.'), end: line('Last line.')}, ['path'], 'low'],
  edit_file: ['Replace one piece of text in an existing file. old_text must be in the file exactly once.', {path: PATH, old_text: text('The exact text to replace, without line numbers.'), new_text: text('The text to put in its place.')}, ['path', 'old_text', 'new_text'], 'medium'],
  insert_lines: ['Put new lines into an existing file, after a line given by its number.', {path: PATH, after: line('The number of the line after which the new lines go. 0 puts them at the top.'), new_text: text('The new lines.')}, ['path', 'after', 'new_text'], 'medium'],
  replace_lines: ['Replace whole lines of an existing file, given by their numbers as read_file shows them now.', {path: PATH, start: line('First line to replace.'), end: line('Last line to replace.'), new_text: text('The lines to put there. Empty to delete the lines.')}, ['path', 'start', 'end', 'new_text'], 'medium'],
  write_file: ['Create a new file with the given content.', {path: PATH, content: text('The whole content of the file.')}, ['path', 'content'], 'medium'],
  delete_file: ['Delete a file that is no longer needed.', {path: PATH}, ['path'], 'medium'],
  revert_file: ['Put a file back to how it was at the start of the job.', {path: PATH}, ['path'], 'medium'],
  run_command: ['Run a shell command in a sealed copy of the repository, for example a test. It has no internet, and files that it changes are not kept.', {command: text('For example: node --test src/lib/example.test.mjs')}, ['command'], 'medium'],
  update_plan: ['Write down the steps of the job and which are done. Do this once at the start of a longer job and when the plan changes.', {plan: text('One step per line.')}, ['plan'], null],
  finish: ['Say that the job is done. The harness then checks the change and answers with what is still wrong.', {title: text('One line that says what the change does.'), summary: text('A few sentences: what was wrong or missing, what changed, how it was tested.')}, ['title', 'summary'], null],
  give_up: ['Stop because the job cannot be done here, for example when it needs a file that only the owner may change.', {reason: text('What is in the way.')}, ['reason'], null],
};
const definitions = Object.entries(SPECIFICATIONS).map(([name, [description, properties, required]]) =>
  ({type: 'function', function: {name, description, parameters: {type: 'object', properties, required}}}));

// How a value is read for each type. A harmless slip, such as a number in quotes, is settled.
const READERS = {
  integer(value) {
    const number = typeof value === 'string' && /^\d{1,7}$/.test(value.trim()) ? Number(value) : value;
    return Number.isSafeInteger(number) ? {value: number} : {error: 'has to be a whole number'};
  },
  boolean: value => ({value: value === true || value === 'true'}),
  string: value => typeof value === 'string' ? {value} : {error: 'has to be text'},
};
function readArguments(name, given) {
  const [, properties, required] = SPECIFICATIONS[name];
  const args = {};
  for (const [key, value] of Object.entries(given)) {
    if (!Object.hasOwn(properties, key)) return {error: `${name} does not take ${key}. It takes ${Object.keys(properties).join(', ')}.`};
    if (value === null || value === undefined) continue;
    const read = READERS[properties[key].type](value);
    if (read.error) return {error: `${key} ${read.error}.`};
    args[key] = read.value;
  }
  const missing = required.filter(key => !Object.hasOwn(args, key));
  return missing.length ? {error: `${name} needs ${missing.join(' and ')}.`} : {args};
}

export function createTools({job, grant, workspace, sandbox, commandLimit = 40, now = Date.now, onReceipt, signal}) {
  const principal = PRINCIPAL, sessionId = `${job.id}:session`;
  let calls = 0, commands = 0;
  const claimed = new Set();

  async function command({command: script}, {signal: stop}) {
    if (commands >= commandLimit) return {ok: false, text: 'No more commands are left for this job. Finish with what you know.'};
    commands += 1;
    // Node can't load a .ts or .tsx test by itself, and a model forgets that often.
    const runnable = script.replace(/^node --test (?=\S+\.tsx?(?:\s|$))/, 'node --import tsx/esm --test ');
    const result = await sandbox.run(runnable, {timeoutMs: 110_000, signal: stop});
    const seconds = Math.round(result.durationMs / 1000);
    const head = result.timedOut ? `Stopped after ${seconds} s, because it ran too long.` : `Exit code ${result.exitCode} after ${seconds} s.`;
    return {ok: result.exitCode === 0 && !result.timedOut, text: `${runnable === script ? '' : `Ran as: ${runnable}\n`}${head}\n${condense(result.output, 3_500)}`.trim()};
  }
  /** What the parser says against a file, or nothing. */
  async function problemIn(path, stop) {
    const check = syntaxCommand(workspace, path), result = check && await sandbox.run(check, {timeoutMs: 30_000, signal: stop});
    return !result || result.timedOut || result.exitCode === 0 ? '' : condense(result.output.split('\nnode:')[0], 1_000);
  }
  /**
   * Takes an edit back when the file parsed before it and does not parse after it. A model that has to
   * mend such a file tends to lose its way. A file that was broken already is mended step by step.
   */
  const parsed = change => async (args, {signal: stop}) => {
    const path = workspacePath(args.path), undo = path && workspace.remember(path), answer = change(args);
    const problem = answer.ok && await problemIn(path, stop);
    if (!problem) return answer;
    const redo = workspace.remember(path);
    if (undo && undo() && !await problemIn(path, stop)) {
      const at = args.after ?? args.start, lines = at === undefined ? '' : `\n${workspace.read({path, start: at - 4, end: (args.end ?? at) + 5}).text}`;
      return {ok: false, text: `Nothing was changed, because ${path} would no longer parse:\n${problem}\nChoose the lines again, and change all that belongs together in one call.${lines}`};
    }
    redo();
    return {ok: true, text: `${answer.text}\nThe file does not parse now:\n${problem}`};
  };
  const handlers = {
    list_files: workspace.list, search: workspace.search, read_file: workspace.read, edit_file: parsed(workspace.edit), insert_lines: parsed(workspace.insert),
    replace_lines: parsed(workspace.replace), write_file: parsed(workspace.write), delete_file: workspace.remove, revert_file: workspace.revert, run_command: command,
  };
  const targetOf = (name, args) => {
    if (name === 'run_command') return 'sandbox:command';
    const plain = `workspace:${args.path ?? ''}`;
    return /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,239}$/.test(plain) ? plain : `workspace:sha256-${createHash('sha256').update(args.path).digest('hex')}`;
  };

  const gate = createGovernedToolGate({
    now,
    catalog: Object.entries(handlers).map(([name, handler]) => ({
      name, capability: name === 'run_command' ? 'coding.sandbox' : 'coding.workspace', risk: SPECIFICATIONS[name][3], costMicrousd: 0,
      timeoutMs: name === 'run_command' ? 120_000 : 60_000, maxAttempts: 1, idempotent: false,
      validateTarget: target => target.startsWith(name === 'run_command' ? 'sandbox:command' : 'workspace:'),
      validateArgs: args => readArguments(name, args).error === undefined,
      handler,
    })),
    resolveSessionPrincipal: id => Promise.resolve(id === sessionId ? principal : null),
    resolveGrant: call => Promise.resolve(grantForCall(grant, {tool: call.tool, target: call.target, base: workspace.base})),
    claimCall: id => Promise.resolve(!claimed.has(id) && Boolean(claimed.add(id))),
    consumeQuota: () => Promise.resolve(true),
  });

  return {
    definitions,
    check: (name, given) => Object.hasOwn(SPECIFICATIONS, name) ? readArguments(name, given) : {error: `There is no tool ${name}. The tools are ${Object.keys(SPECIFICATIONS).join(', ')}.`},
    async call(name, given) {
      const {args, error} = this.check(name, given);
      if (error) return {ok: false, text: error};
      if (!Object.hasOwn(handlers, name)) return {ok: false, text: `${name} is answered by the harness.`};
      calls += 1;
      const outcome = await gate.execute({callId: `${job.id}:call-${calls}`, principal, sessionId, missionId: job.id, tool: name, target: targetOf(name, args), args}, {signal});
      onReceipt?.(outcome.receipt);
      if (outcome.status === 'completed' && outcome.result) return outcome.result;
      if (outcome.reason === 'grant-expired') return {ok: false, text: 'The permission for this job has run out.', over: true};
      if (outcome.status === 'denied' && /^(?:no-authority|grant-.*)$/.test(outcome.reason)) return {ok: false, text: `There is no valid permission for this job (${outcome.reason}).`, over: true};
      return {ok: false, text: `The call did not go through (${outcome.reason}).`};
    },
  };
}
