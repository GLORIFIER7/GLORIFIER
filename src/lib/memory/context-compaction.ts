import { sha256 } from './memory-record-v2.ts';

/**
 * Makes a conversation fit a budget by leaving out whole earlier items. No model
 * call, no summary: what stays is word for word, and what goes is returned as an
 * archive whose digest stands in its place. Store the archive before using the result.
 */
export interface ContextItem {
  id: string;
  kind: 'instruction' | 'message' | 'tool-call' | 'tool-result' | 'omission';
  text: string;
  /** For approvals, limits and decisions that must stay readable. */
  pinned?: boolean;
  /** Joins a tool call to its result. */
  callId?: string;
}

export interface CompactedContext {
  items: ContextItem[];
  /** One JSON line per omitted item with its place, or null if everything fits. */
  archive: string | null;
}

const kinds: ReadonlySet<string> = new Set(['instruction', 'message', 'tool-call', 'tool-result', 'omission']);
const utf8Bytes = (item: ContextItem): number => Buffer.byteLength(JSON.stringify(item));

function omission(count: number, archive: string): ContextItem {
  const digest = sha256(archive);
  return {
    id: `omission-${digest}`, kind: 'omission',
    text: `${count} earlier items are left out here, not summarized. Archive SHA-256: ${digest}`,
  };
}

/** Items that only make sense together: a call with its result, or one item alone. */
function groupItems(items: readonly ContextItem[]): Array<{ places: number[]; required: boolean }> {
  const ids = new Set<string>();
  const calls = new Map<string, { places: number[]; required: boolean }>();
  const groups: Array<{ places: number[]; required: boolean }> = [];
  items.forEach((item, place) => {
    const isTool = item.kind === 'tool-call' || item.kind === 'tool-result';
    if (!kinds.has(item.kind) || !item.id || ids.has(item.id) || typeof item.text !== 'string' || isTool !== Boolean(item.callId)) {
      throw new Error(`invalid context item at ${place}`);
    }
    ids.add(item.id);
    const required = item.kind === 'instruction' || item.kind === 'omission' || item.pinned === true;
    if (item.kind === 'tool-result') {
      const call = calls.get(item.callId!);
      if (call?.places.length !== 1) throw new Error(`tool result at ${place} does not answer one earlier call`);
      call.places.push(place);
      call.required = required || items[call.places[0]!]!.pinned === true;
      return;
    }
    // A call without a result may have acted already, so it stays until its result is known.
    const group = { places: [place], required: required || item.kind === 'tool-call' };
    if (item.kind === 'tool-call') {
      if (calls.has(item.callId!)) throw new Error(`repeated callId at ${place}`);
      calls.set(item.callId!, group);
    }
    groups.push(group);
  });
  return groups;
}

/**
 * Keeps instructions, pinned items, open tool calls and the newest items that fit.
 * `measure` may be a provider's token counter; UTF-8 bytes are the neutral default.
 */
export function compactContext(
  items: readonly ContextItem[], budget: number, measure: (item: ContextItem) => number = utf8Bytes,
): CompactedContext {
  const groups = groupItems(items);
  const sizes = items.map(measure);
  if (!Number.isFinite(budget) || sizes.some(size => !Number.isFinite(size) || size < 0)) throw new Error('invalid context budget');
  if (sizes.reduce((sum, size) => sum + size, 0) <= budget) return { items: [...items], archive: null };

  const kept = new Set(groups.filter(group => group.required).flatMap(group => group.places));
  let used = [...kept].reduce((sum, place) => sum + sizes[place]!, 0);
  const optional = groups.filter(group => !group.required).sort((left, right) => right.places.at(-1)! - left.places.at(-1)!);
  const recent: number[][] = [];
  // Stop at the first one that does not fit, so the recent part has no hidden holes.
  for (const { places } of optional) {
    const size = places.reduce((sum, place) => sum + sizes[place]!, 0);
    if (used + size > budget) break;
    used += size;
    recent.push(places);
    places.forEach(place => kept.add(place));
  }
  for (;;) {
    const left = items.map((item, place) => ({ place, item })).filter(({ place }) => !kept.has(place));
    if (left.length > 0) {
      const archive = left.map(entry => `${JSON.stringify(entry)}\n`).join('');
      const marker = omission(left.length, archive);
      if (used + measure(marker) <= budget) {
        const last = left.at(-1)!.place;
        return { items: items.flatMap((item, place) => place === last ? [marker] : kept.has(place) ? [item] : []), archive };
      }
    }
    const oldest = recent.pop();
    // Never cut an instruction or an approval to make room.
    if (!oldest) throw new Error('the items that must stay do not fit the context budget');
    for (const place of oldest) {
      kept.delete(place);
      used -= sizes[place]!;
    }
  }
}

/** Puts the archived items back in their places, or refuses an archive that is not the one named. */
export function restoreContext(items: readonly ContextItem[], archive: string): ContextItem[] {
  const digest = sha256(archive);
  const at = items.findIndex(item => item.kind === 'omission' && item.id === `omission-${digest}`);
  if (at === -1) throw new Error('this archive does not belong to this context');
  const omitted = new Map(archive.trimEnd().split('\n').map(line => {
    const { place, item } = JSON.parse(line) as { place: number; item: ContextItem };
    return [place, item];
  }));
  const rest = items.filter((_, place) => place !== at);
  const total = rest.length + omitted.size;
  const next = rest.values();
  return Array.from({ length: total }, (_, place) => omitted.get(place) ?? next.next().value!);
}
