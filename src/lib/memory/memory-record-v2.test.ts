import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  canonicalMemoryLine, formatMemoryBundle, maxBundleLines, memoryRevisionSha256, parseMemoryBundle, parseMemoryLineV2,
  sha256, upgradeMemoryRecord,
} from './memory-record-v2.ts';

interface Fixtures {
  lines: Array<{ name: string; valid: boolean; line?: string; hex?: string; sha256?: string }>;
  bundles: Array<{ name: string; valid: boolean; lines: string[] }>;
  upgrades: Array<{ v1: Record<string, unknown>; line: string }>;
}
const shared = JSON.parse(await readFile(
  new URL('../../../docs/architecture/glorifier-memory-v2-fixtures.json', import.meta.url), 'utf8')) as Fixtures;

test('shared lines: canonical bytes come back unchanged with the same digest, everything else is refused', () => {
  for (const { name, valid, line, hex, sha256: digest } of shared.lines) {
    const bytes = hex === undefined ? Buffer.from(line!) : Buffer.from(hex, 'hex');
    if (!valid) {
      assert.throws(() => parseMemoryLineV2(bytes), /invalid|must|exceeds/, name);
      continue;
    }
    const record = parseMemoryLineV2(Buffer.concat([bytes, Buffer.from('\n')]));
    assert.equal(canonicalMemoryLine(record), line, name);
    assert.equal(memoryRevisionSha256(record), digest, name);
    assert.equal(sha256(bytes), digest, name);
  }
});

test('shared bundles are read whole or refused', () => {
  for (const { name, valid, lines } of shared.bundles) {
    const bytes = Buffer.from(lines.map(line => `${line}\n`).join(''));
    if (valid) assert.deepEqual(formatMemoryBundle(parseMemoryBundle(bytes, 'glorifier', 'agent-1').reverse()), bytes, name);
    else assert.throws(() => parseMemoryBundle(bytes, 'glorifier', 'agent-1'), /invalid/, name);
  }
});

test('a version 1 record upgrades to the same line everywhere and gains no claim', () => {
  for (const { v1, line } of shared.upgrades) {
    const record = upgradeMemoryRecord(v1);
    assert.equal(canonicalMemoryLine(record), line);
    assert.equal(record.classification, 'unclassified');
    assert.equal(record.status, 'NOT VERIFIED');
  }
});

test('line and bundle budgets', () => {
  const record = upgradeMemoryRecord(shared.upgrades[0].v1);
  assert.throws(() => canonicalMemoryLine(upgradeMemoryRecord({ ...shared.upgrades[0].v1, content: '\u0001'.repeat(8000) })), /16 KiB/);
  const line = Buffer.from(canonicalMemoryLine(record));
  assert.throws(() => parseMemoryBundle(line, 'glorifier', 'agent-1'), /truncated/);
  const many = Array.from({ length: maxBundleLines + 1 }, (_, i) =>
    ({ ...record, memoryKey: `k${String(i).padStart(5, '0')}`, recordId: `mem_${i.toString(16).padStart(32, '0')}` }));
  assert.equal(parseMemoryBundle(formatMemoryBundle(many.slice(1)), 'glorifier', 'agent-1').length, maxBundleLines);
  assert.throws(() => parseMemoryBundle(formatMemoryBundle(many), 'glorifier', 'agent-1'), /budget/);
});
