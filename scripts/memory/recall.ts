/** Offline public-class recall. Pipe the query on stdin so it stays out of process arguments. */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { maxBundleBytes } from '../../src/lib/memory/memory-record-v2.ts';
import { recallMemory } from '../../src/lib/memory/memory-recall.ts';

function readSnapshot(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBundleBytes) throw new Error();
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw new Error();
      offset += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null)) throw new Error();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

async function readQuery() {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 258) throw new Error();
    parts.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)).replace(/\r?\n$/, '');
}

try {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    tenant: { type: 'string' }, subject: { type: 'string' }, bundle: { type: 'string' },
    'expect-sha256': { type: 'string' }, 'max-bytes': { type: 'string' }, limit: { type: 'string' },
  } });
  const { tenant, subject, bundle, 'expect-sha256': expected, 'max-bytes': budget, limit } = values;
  if (!tenant || !subject || !bundle || !expected || tokens.length !== Object.keys(values).length ||
      !/^[0-9a-f]{64}$/.test(expected) || [budget, limit].some(v => v !== undefined && !/^[1-9]\d*$/.test(v))) {
    throw new Error();
  }
  const query = await readQuery();
  const result = recallMemory({ bundle: readSnapshot(bundle), sha256: expected, nextAfterKey: null },
    { tenantId: tenant, subjectId: subject, allowedClassifications: ['public'] },
    { query, limit: limit ? Number(limit) : 5, maxBytes: budget ? Number(budget) : 4096 });
  process.stdout.write(JSON.stringify(result));
} catch {
  process.stderr.write('Memory recall refused. Check the input, scope, limits and expected digest.\n');
  process.exitCode = 2;
}
