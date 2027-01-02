import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createJournal, verifyJournal} from '../src/coding-agent/journal.mjs';

test('keeps a chain of events on disk that shows any later change', t => {
  const folder = mkdtempSync(join(tmpdir(), 'coding-agent-journal-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const path = join(folder, 'journal.jsonl'), seen = [];
  const journal = createJournal({path, now: () => Date.UTC(2027, 0, 2), onEvent: event => seen.push(event.type)});
  journal.add('job.started', {goal: 'Fix it'});
  journal.add('tool.finished', {tool: 'read_file'});
  const text = readFileSync(path, 'utf8');
  assert.deepEqual(seen, ['job.started', 'tool.finished']);
  assert.deepEqual(verifyJournal(text), {ok: true, events: 2, sha256: journal.digest()});
  assert.equal(verifyJournal(text.replace('Fix it', 'Fix me')).ok, false);
  assert.equal(verifyJournal(text.split('\n').slice(1).join('\n')).ok, false);
  assert.throws(() => createJournal({path}), /EEXIST/, 'never continues over an older journal');
});

test('leaves credentials out of the journal', () => {
  const journal = createJournal();
  journal.add('command.finished', {output: `token ghp_${'a1'.repeat(18)} end`});
  assert.doesNotMatch(journal.text(), /a1a1a1/);
});
