import assert from 'node:assert/strict';
import test from 'node:test';
import {createTools} from '../src/coding-agent/tools.mjs';
import {openWorkspace} from '../src/coding-agent/workspace.mjs';
import {grantFor} from './fixtures/coding-agent-grant.mjs';
import {makeRepository} from './fixtures/coding-agent-repository.mjs';

function start(t, {outcome = {exitCode: 0, timedOut: false, output: 'fine\n', durationMs: 1200}} = {}) {
  const workspace = openWorkspace(makeRepository(t, {'src/a.mjs': 'export const a = 1;\n', 'src/[id].mjs': 'x\n'}));
  const events = [], commands = [];
  const sandbox = {run: command => { commands.push(command); return Promise.resolve(outcome); }};
  const job = {id: 'mission-coding-1'}, grant = grantFor(job, workspace.base);
  return {workspace, events, commands, tools: createTools({job, grant, workspace, sandbox, commandLimit: 2, now: () => Date.UTC(2027, 0, 2, 6), onReceipt: receipt => events.push(receipt)})};
}

test('describes every tool to the model and calls nothing else', async t => {
  const {tools} = start(t);
  assert.deepEqual(tools.definitions.map(({function: {name}}) => name),
    ['list_files', 'search', 'read_file', 'edit_file', 'insert_lines', 'replace_lines', 'write_file', 'delete_file', 'revert_file', 'run_command', 'update_plan', 'finish', 'give_up']);
  for (const {function: {description, parameters}} of tools.definitions) assert.ok(description.length > 20 && parameters.type === 'object');
  assert.match((await tools.call('merge_pull_request', {})).text, /There is no tool merge_pull_request/);
});

test('runs a tool through the governed gate and keeps its receipt', async t => {
  const {tools, events, workspace} = start(t);
  const result = await tools.call('edit_file', {path: 'src/a.mjs', old_text: '1', new_text: '2'});
  assert.equal(result.ok, true);
  assert.equal(workspace.changes().files.length, 1);
  const [receipt] = events;
  assert.equal(receipt.receiptVersion, 'glorifier.tool-call-receipt/v1');
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.missionId, 'mission-coding-1');
  assert.equal(receipt.target, 'workspace:src/a.mjs');
  assert.equal(JSON.stringify(receipt).includes('export const'), false, 'a receipt holds digests, not contents');
});

test('explains wrong arguments instead of guessing', async t => {
  const {tools} = start(t);
  assert.match((await tools.call('read_file', {})).text, /read_file needs path/);
  assert.match((await tools.call('read_file', {path: 5})).text, /path has to be text/);
  assert.match((await tools.call('read_file', {path: 'src/a.mjs', lines: 4})).text, /does not take lines/);
  assert.equal((await tools.call('read_file', {path: 'src/a.mjs', start: '1', end: null})).ok, true);
  assert.equal((await tools.call('read_file', {path: 'src/[id].mjs'})).ok, true, 'any legal file name works');
});

test('reports a command with its result and stops at the limit', async t => {
  const {tools, commands} = start(t, {outcome: {exitCode: 1, timedOut: false, output: '✔ good (1ms)\n✖ wrong\n', durationMs: 2100}});
  const result = await tools.call('run_command', {command: 'node --test'});
  assert.deepEqual(result, {ok: false, text: 'Exit code 1 after 2 s.\n✖ wrong'});
  await tools.call('run_command', {command: 'node --test'});
  assert.match((await tools.call('run_command', {command: 'node --test'})).text, /No more commands/);
  assert.equal(commands.length, 2);
});

// Stands in for the parser: a file is broken when it holds the word "broken".
function startWithParser(t) {
  const started = start(t), path = command => /--check '(.*)'/.exec(command)?.[1];
  const run = command => {
    started.commands.push(command);
    const broken = started.workspace.contents(path(command)).includes('broken');
    return Promise.resolve({exitCode: broken ? 1 : 0, timedOut: false, output: broken ? 'src/a.mjs:2\nbroken\n^^^^^^\n\nSyntaxError: Unexpected identifier\n\nnode:child_process:955\n    throw err;\n' : '', durationMs: 90});
  };
  const job = {id: 'mission-coding-1'}, grant = grantFor(job, started.workspace.base);
  return {...started, tools: createTools({job, grant, workspace: started.workspace, sandbox: {run}, now: () => Date.UTC(2027, 0, 2, 6)})};
}

test('does not make an edit after which the file would no longer parse', async t => {
  const {tools, commands, workspace} = startWithParser(t);
  const result = await tools.call('insert_lines', {path: 'src/a.mjs', after: 1, new_text: 'broken'});
  assert.equal(result.ok, false);
  assert.match(result.text, /^Nothing was changed, because src\/a\.mjs would no longer parse:\nsrc\/a\.mjs:2[\s\S]*SyntaxError: Unexpected identifier\n/);
  assert.match(result.text, /src\/a\.mjs, lines 1 to 1 of 1\n1\| export const a = 1;/, 'the lines as they are, to choose the place again');
  assert.doesNotMatch(result.text, /child_process/);
  assert.match((await tools.call('edit_file', {path: 'src/a.mjs', old_text: 'a = 1', new_text: 'broken'})).text, /^Nothing was changed/);
  assert.equal(workspace.changes().files.length, 0);
  assert.equal(commands.length, 4, 'after the edit and after taking it back');
});

test('keeps an edit of a file that did not parse before, and says what is still wrong', async t => {
  const {tools, workspace} = startWithParser(t);
  const made = await tools.call('write_file', {path: 'src/b.mjs', content: 'broken\nbroken\n'});
  assert.equal(made.ok, true);
  assert.match(made.text, /^Wrote src\/b\.mjs[\s\S]*The file does not parse now:\n/);
  const better = await tools.call('replace_lines', {path: 'src/b.mjs', start: 1, end: 1, new_text: 'good'});
  assert.match(better.text, /^Changed src\/b\.mjs[\s\S]*The file does not parse now:\n/);
  assert.equal(workspace.contents('src/b.mjs'), 'good\nbroken\n');
  assert.doesNotMatch((await tools.call('replace_lines', {path: 'src/b.mjs', start: 2, end: 2, new_text: 'good'})).text, /does not parse/);
});

test('checks nothing after a text file or an edit that did not happen', async t => {
  const {tools, commands} = startWithParser(t);
  await tools.call('write_file', {path: 'src/note.md', content: 'broken'});
  await tools.call('edit_file', {path: 'src/a.mjs', old_text: 'nothing like it', new_text: 'y'});
  assert.equal(commands.length, 0);
});

test('adds the loader that a TypeScript test needs, and says so', async t => {
  const {tools, commands} = start(t);
  const result = await tools.call('run_command', {command: 'node --test src/a.test.ts'});
  assert.deepEqual(commands, ['node --import tsx/esm --test src/a.test.ts']);
  assert.match(result.text, /^Ran as: node --import tsx\/esm --test src\/a\.test\.ts\n/);
  await tools.call('run_command', {command: 'node --test src/a.test.tsx 2>&1 | tail -5'});
  assert.equal(commands[1], 'node --import tsx/esm --test src/a.test.tsx 2>&1 | tail -5');
  const other = start(t);
  await other.tools.call('run_command', {command: 'node --test src/a.test.mjs'});
  assert.equal(other.commands[0], 'node --test src/a.test.mjs');
});

test('does nothing without a valid permission for this job on this commit', async t => {
  const {workspace} = start(t), job = {id: 'mission-coding-1'}, denied = [];
  const grants = {
    'no-authority': [null, undefined, {base: 'b'.repeat(40)}], 'grant-scope-mismatch': [{missionId: 'mission-coding-2'}, {principal: 'agent:other'}],
    'grant-revoked': [{revoked: true}, {revoked: undefined}], 'grant-unverified': [{evidence: 'NOT VERIFIED'}, {zeroCost: false}], 'grant-expired': [{expiresAt: '2027-01-02T05:00:00Z'}, {expiresAt: 'never'}],
  };
  for (const [reason, changes] of Object.entries(grants)) {
    for (const change of changes) {
      const grant = change && grantFor(job, workspace.base, change);
      const tools = createTools({job, grant, workspace, sandbox: {}, now: () => Date.UTC(2027, 0, 2, 6), onReceipt: receipt => denied.push(receipt.reason)});
      for (const [name, args] of [['write_file', {path: 'src/b.mjs', content: 'x\n'}], ['run_command', {command: 'ls'}], ['read_file', {path: 'src/a.mjs'}]]) {
        const result = await tools.call(name, args);
        assert.deepEqual([result.ok, result.over, denied.at(-1)], [false, true, reason], JSON.stringify(change));
        assert.match(result.text, /permission/);
      }
    }
  }
  assert.equal(workspace.changes().files.length, 0);
});
