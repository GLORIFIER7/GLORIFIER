import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  maxPortableBytes, maxPortableLineBytes, maxPortableRecords, parsePortableMemoryJsonl, parsePortableMemoryLine,
} from './portable-memory-line.ts';

interface WireFixtures {
  template: string;
  blankText: string[];
  visibleText: string[];
  lines: Array<{ name: string; valid: boolean; line?: string; hex?: string }>;
}
const wire = JSON.parse(await readFile(
  new URL('../../../docs/architecture/glorifier-memory-v1-wire-fixtures.json', import.meta.url), 'utf8',
)) as WireFixtures;
const good = JSON.parse(wire.template) as Record<string, unknown>;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

test('shared raw lines get the same verdict as in C, Python and Rust', () => {
  for (const { name, valid, line, hex } of wire.lines) {
    const bytes = hex === undefined ? Buffer.from(line!) : Buffer.from(hex, 'hex');
    if (valid) assert.equal(parsePortableMemoryLine(bytes).subjectId, 'agent-1', name);
    else assert.throws(() => parsePortableMemoryLine(bytes), /invalid|must|exceeds/, name);
  }
});

test('text that any reader would trim to nothing is refused, and kept unchanged beside a letter', () => {
  for (const field of ['content', 'sourceRef']) {
    for (const blank of wire.blankText) {
      assert.throws(() => parsePortableMemoryLine(encode({ ...good, [field]: blank })), /invalid|must/, JSON.stringify(blank));
      const kept = { ...good, [field]: `${blank}x${blank}` };
      assert.deepEqual(parsePortableMemoryLine(encode(kept)), kept);
    }
    for (const visible of wire.visibleText) {
      assert.deepEqual(parsePortableMemoryLine(encode({ ...good, [field]: visible })), { ...good, [field]: visible });
    }
  }
});

test('an export is read whole for one scope or not at all', () => {
  const lines = (records: unknown[]) => Buffer.concat(records.flatMap(record => [encode(record), Buffer.from('\n')]));
  const pair = [{ ...good, memoryKey: 'Key' }, { ...good, memoryKey: 'key' }];
  assert.deepEqual(parsePortableMemoryJsonl(lines(pair), 'glorifier', 'agent-1'), pair);
  assert.deepEqual(parsePortableMemoryJsonl(Buffer.from(' \t\r\n\n'), 'glorifier', 'agent-1'), []);
  assert.throws(() => parsePortableMemoryJsonl(lines(pair), 'other', 'agent-1'), /outside the expected scope/);
  assert.throws(() => parsePortableMemoryJsonl(lines([pair[0], { ...pair[1], subjectId: 'agent-2' }]), 'glorifier', 'agent-1'),
    /outside the expected scope/);
  assert.throws(() => parsePortableMemoryJsonl(lines([good, good]), 'glorifier', 'agent-1'), /repeated memoryKey/);
  const many = Array.from({ length: maxPortableRecords + 1 }, (_, i) => ({ ...good, memoryKey: `k${i}` }));
  assert.equal(parsePortableMemoryJsonl(lines(many.slice(1)), 'glorifier', 'agent-1').length, maxPortableRecords);
  assert.throws(() => parsePortableMemoryJsonl(lines(many), 'glorifier', 'agent-1'), /exceeds 1,000 records/);
  assert.throws(() => parsePortableMemoryJsonl(Buffer.alloc(maxPortableBytes + 1, 0x0a), 'glorifier', 'agent-1'), /exceeds 16 MiB/);
});

test('the line limit counts the line feed, as it does in Python and Rust', () => {
  const padded = Buffer.alloc(maxPortableLineBytes, 0x20);
  encode(good).copy(padded);
  assert.equal(parsePortableMemoryJsonl(padded, 'glorifier', 'agent-1').length, 1);
  assert.throws(() => parsePortableMemoryJsonl(Buffer.concat([padded, Buffer.from('\n')]), 'glorifier', 'agent-1'), /exceeds 16 KiB/);
  assert.throws(() => parsePortableMemoryLine(Buffer.concat([padded, Buffer.from(' ')])), /exceeds 16 KiB/);
});

test('errors do not repeat private text', () => {
  for (const bad of [`${wire.template.slice(0, -1)},"content":"secret-value"}`, '{"secret-value"']) {
    assert.throws(() => parsePortableMemoryLine(Buffer.from(bad)), error => !String(error).includes('secret-value'));
  }
});
