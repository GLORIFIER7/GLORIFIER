import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {runCodingJob} from './agent.mjs';
import {readJob} from './job.mjs';
import {createJournal} from './journal.mjs';
import {createModel} from './model.mjs';
import {describeRun} from './report.mjs';
import {createSandbox} from './sandbox.mjs';
import {openWorkspace} from './workspace.mjs';

// Runs one job without a person beside it. It prints one JSON line per step and leaves the
// evidence in a new folder. It has no way to push, publish or merge.
const USAGE = 'Usage: node digital-me/src/coding-agent/cli.mjs --job job.json --grant grant.json --repository FOLDER --model http://127.0.0.1:8080 --out NEW_FOLDER [--steps N] [--minutes N]\n';
const say = event => process.stdout.write(`${JSON.stringify(event)}\n`);

/** The limits that were given, or an error for one that is not a number. A slip must not start a run of five hours. */
function readLimits(values) {
  const given = ['steps', 'minutes'].filter(name => values[name] !== undefined);
  for (const name of given) if (!/^[1-9]\d{0,3}$/.test(values[name])) throw Error(`--${name} has to be a whole number from 1 to 9999`);
  return Object.fromEntries(given.map(name => [name, Number(values[name])]));
}

/** What a person who follows the run wants to see of an event, or null. */
function show(event) {
  if (event.type === 'model.answered') {
    const {path, command, text, title} = event.call?.arguments ?? {};
    return {type: 'step', step: event.step, tool: event.call?.name ?? null, about: path ?? command ?? text ?? title ?? null, thought: event.thought.slice(0, 300) || event.text.slice(0, 300), speed: event.speed};
  }
  if (event.type === 'change.checked') return {type: 'checked', ok: event.ok, checks: event.checks, feedback: event.feedback.slice(0, 1_500)};
  if (event.type === 'box.checked') return {type: 'box', ok: event.ok, failures: event.failures};
  if (event.type === 'model.failed') return {type: 'again', step: event.step, reason: event.reason};
  if (event.type === 'context.shortened') return {type: 'shortened', kept: event.kept};
  return null;
}

async function main() {
  let values = {}, limits = {};
  try {
    ({values} = parseArgs({options: {job: {type: 'string'}, grant: {type: 'string'}, repository: {type: 'string'}, model: {type: 'string'}, out: {type: 'string'}, steps: {type: 'string'}, minutes: {type: 'string'}}}));
    if (!values.job || !values.grant || !values.repository || !values.model || !values.out) throw Error('something is missing');
    limits = readLimits(values);
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}`);
    return 2;
  }
  const job = readJob(JSON.parse(readFileSync(values.job, 'utf8')));
  const grant = JSON.parse(readFileSync(values.grant, 'utf8')), workspace = openWorkspace(values.repository);
  if (job.base && job.base !== workspace.base) throw Error(`The job is for commit ${job.base}, but the checkout is at ${workspace.base}.`);
  mkdirSync(values.out);
  const journal = createJournal({path: join(values.out, 'journal.jsonl'), onEvent: event => { const shown = show(event); if (shown) say(shown); }});
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
  const {candidate, unfinished, ...result} = await runCodingJob({
    job, grant, workspace, sandbox: createSandbox({workspace}), model: createModel({endpoint: values.model}), journal, limits, signal: stop.signal,
  });
  const write = (name, text) => writeFileSync(join(values.out, name), text);
  write('result.json', `${JSON.stringify({schema: 'glorifier.coding-result/v1', job, base: workspace.base, ...result, candidateSha256: candidate?.sha256 ?? null, journalSha256: journal.digest()}, null, 2)}\n`);
  const change = candidate || unfinished ? workspace.changes().diff : '';
  if (candidate) {
    write('candidate.json', `${JSON.stringify(candidate)}\n`);
    // The page of a run shows the change only after a sign-in. A program can read the log, so the change can be checked there before it is approved.
    say({type: 'change', sha256: candidate.sha256, diff: change});
  }
  if (change) write('change.diff', change);
  write('report.md', describeRun({job, result, change}));
  say({type: 'ended', status: result.status, reason: result.reason, title: result.title, steps: result.steps, seconds: result.seconds, tokens: result.tokens, model: result.model});
  return ['ready', 'answered'].includes(result.status) ? 0 : 1;
}

main().then(code => { process.exitCode = code; }, error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
