import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { checkCheckpointStep, formatCheckpoint, parseCheckpoint, resumeCheckpoint } from './portable-checkpoint.ts';

interface Fixtures {
  checkpoints: Array<{ name: string; valid: boolean; content: string; run?: string[]; reconcile?: string[]; settled?: string[] }>;
  steps: Array<{ name: string; valid: boolean; from: string | null; to: string }>;
}
const shared = JSON.parse(await readFile(
  new URL('../../../docs/architecture/glorifier-checkpoint-v1-fixtures.json', import.meta.url), 'utf8')) as Fixtures;

test('shared checkpoints: the same text comes back, with the same plan to go on', () => {
  for (const { name, valid, content, ...plan } of shared.checkpoints) {
    if (!valid) {
      assert.throws(() => parseCheckpoint(content), /invalid checkpoint|JSON/, name);
      continue;
    }
    const checkpoint = parseCheckpoint(content);
    assert.equal(formatCheckpoint(checkpoint), content, name);
    assert.deepEqual(resumeCheckpoint(checkpoint), plan, name);
  }
});

test('shared steps: an action never disappears, changes or becomes runnable again', () => {
  for (const { name, valid, from, to } of shared.steps) {
    const step = () => checkCheckpointStep(from === null ? null : parseCheckpoint(from), parseCheckpoint(to));
    if (valid) step();
    else assert.throws(step, /invalid checkpoint step/, name);
  }
});
