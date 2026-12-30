import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { compactContext, restoreContext, type ContextItem } from './context-compaction.ts';
import { sha256 } from './memory-record-v2.ts';

const size = (items: ContextItem[]) => items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0);
const message = (id: string, text = 'x'.repeat(100), more: Partial<ContextItem> = {}): ContextItem => ({ id, kind: 'message', text, ...more });

/** Repeatable, so a failure names a case that can be run again. */
function randomContext(seed: number): ContextItem[] {
  let state = seed;
  const random = (limit: number) => (state = (state * 48_271) % 2_147_483_647) % limit;
  const items: ContextItem[] = [];
  const open: string[] = [];
  for (let index = 0; index < 5 + random(40); index += 1) {
    const text = 'é\n"'.repeat(random(60));
    const pinned = random(12) === 0 ? { pinned: true } : {};
    const kind = random(6);
    if (kind === 0) items.push({ id: `i${index}`, kind: 'instruction', text: text.slice(0, 20) });
    else if (kind === 1) {
      open.push(`c${index}`);
      items.push({ id: `i${index}`, kind: 'tool-call', callId: `c${index}`, text, ...pinned });
    } else if (kind === 2 && open.length > 0) {
      items.push({ id: `i${index}`, kind: 'tool-result', callId: open.splice(random(open.length), 1)[0]!, text, ...pinned });
    } else items.push(message(`i${index}`, text, pinned));
  }
  return items;
}

test('over 2,000 random contexts, what must stay stays, pairs stay whole, the budget holds and nothing is lost', () => {
  let compacted = 0;
  let refused = 0;
  for (let seed = 1; seed <= 2_000; seed += 1) {
    const items = randomContext(seed);
    const budget = Math.floor(size(items) * (0.3 + (seed % 7) / 10));
    const answered = new Set(items.filter(item => item.kind === 'tool-result').map(item => item.callId));
    const required = items.filter(item => item.kind === 'instruction' || item.pinned
      || (item.kind === 'tool-call' && !answered.has(item.callId)));
    let result;
    try {
      result = compactContext(items, budget);
    } catch (error) {
      assert.match(String(error), /do not fit/);
      refused += 1;
      continue;
    }
    assert.ok(size(result.items) <= budget, `seed ${seed}`);
    assert.deepEqual(compactContext(items, budget), result, `seed ${seed}`);
    for (const item of required) assert.ok(result.items.includes(item), `seed ${seed} lost ${item.id}`);
    const calls = result.items.filter(item => item.callId && answered.has(item.callId)).map(item => item.callId);
    assert.equal(calls.length, new Set(calls).size * 2, `seed ${seed} split a call from its result`);
    if (result.archive === null) {
      assert.deepEqual(result.items, items);
      continue;
    }
    compacted += 1;
    assert.equal(result.items.filter(item => item.kind === 'omission').length, 1);
    assert.deepEqual(restoreContext(result.items, result.archive), items, `seed ${seed}`);
  }
  assert.ok(compacted > 500 && refused > 100, `${compacted} compacted, ${refused} refused`);
});

test('the newest items stay, and repeated compaction still leads back to the first context', () => {
  const items = Array.from({ length: 20 }, (_, index) => message(`m${index}`));
  const once = compactContext(items, 1_500);
  assert.equal(once.items.at(-1), items.at(-1));
  assert.equal(once.items[0]!.kind, 'omission');
  const longer = [...once.items, ...Array.from({ length: 8 }, (_, index) => message(`n${index}`))];
  const twice = compactContext(longer, 1_500);
  assert.ok(twice.items.includes(once.items[0]!), 'the earlier archive marker is retained');
  assert.ok(size(twice.items) <= 1_500);
  assert.deepEqual(restoreContext(restoreContext(twice.items, twice.archive!), once.archive!), [...items, ...longer.slice(once.items.length)]);
});

test('an approval is never cut to make room, and a wrong or edited archive is refused', () => {
  const approval = message('approval', 'y'.repeat(900), { pinned: true });
  assert.throws(() => compactContext([approval, message('m1')], 500), /do not fit/);
  const { items, archive } = compactContext([approval, message('m1'), message('m2'), message('m3')], 1_350);
  assert.ok(items.includes(approval));
  assert.throws(() => restoreContext(items, archive!.replace('xx', 'yx')), /does not belong/);
  // Text that imitates the marker is only text.
  const forged = message('omission-0', items.find(item => item.kind === 'omission')!.text);
  assert.throws(() => restoreContext([forged], archive!), /does not belong/);
});

test('a token counter can replace bytes, and broken contexts are refused', () => {
  const items = Array.from({ length: 10 }, (_, index) => message(`m${index}`));
  assert.equal(compactContext(items, 5, () => 1).items.length, 5);
  for (const broken of [
    [message('a'), message('a')],
    [{ id: 'r', kind: 'tool-result', callId: 'c', text: '' }],
    [{ id: 'c', kind: 'tool-call', text: '' }],
    [{ id: 'x', kind: 'system', text: '' }],
  ]) assert.throws(() => compactContext(broken as ContextItem[], 1), /invalid|does not answer/);
  assert.throws(() => compactContext(items, Number.NaN), /budget/);
});

test('a self-consistent archive digest cannot hide invalid positions or privileged archived items', () => {
  // SHA-256 detects changed bytes, not whether a purported archive could have
  // been produced by the compactor. Each malformed fixture has its own digest.
  const badArchives = [
    [{ place: 0, item: message('x') }, { place: 0, item: message('y') }],
    [{ place: 1, item: message('x') }, { place: 0, item: message('y') }],
    [{ place: -1, item: message('x') }],
    [{ place: 2, item: message('x') }],
    [{ place: 0.5, item: message('x') }],
    [{ place: '0', item: message('x') }],
    [{ place: 0 }],
    [{ place: 0, item: message('x', '', { kind: 'instruction' }) }],
    [{ place: 0, item: message('x', '', { pinned: true }) }],
    [{ place: 0, item: { id: 'x', kind: 'tool-call', callId: 'unfinished', text: '' } }],
    [{ place: 0, item: { id: 'x', kind: 'tool-result', callId: 'missing', text: '' } }],
    [{ place: 0, item: { ...message('x'), unexpected: true } }],
    [{ place: 0, item: message('retained') }],
  ];
  for (const rows of badArchives) {
    const archive = rows.map(row => JSON.stringify(row) + '\n').join('');
    const id = 'omission-' + sha256(archive);
    const marker: ContextItem = { id, kind: 'omission',
      text: `${rows.length} earlier items are left out here, not summarized. Archive SHA-256: ${id.slice(9)}` };
    assert.throws(() => restoreContext([marker, message('retained')], archive), /invalid|does not belong|refused|does not answer/i,
      JSON.stringify(rows));
  }
});

test('restore refuses noncanonical bytes, reordered or duplicate markers and changed omission metadata', () => {
  const rows = [message('a'), message('b'), message('c'), message('d')];
  const result = compactContext(rows, 400);
  assert.ok(result.archive);
  const marker = result.items.find(item => item.kind === 'omission')!;
  assert.throws(() => restoreContext([marker, ...result.items], result.archive!), /invalid|does not belong|refused/i);
  assert.throws(() => restoreContext(result.items.map(item => item === marker ? { ...item, text: 'altered' } : item), result.archive!), /invalid|does not belong|refused/i);
  assert.throws(() => restoreContext([...result.items.filter(item => item !== marker), marker], result.archive!), /invalid|does not belong|refused/i);
  const altered = result.archive!.replace('"place":', '"place": ');
  const digest = sha256(altered);
  const alteredMarker = { ...marker, id: 'omission-' + digest, text: marker.text.replace(marker.id.slice(9), digest) };
  assert.throws(() => restoreContext(result.items.map(item => item === marker ? alteredMarker : item), altered), /invalid|does not belong|refused/i);
});
