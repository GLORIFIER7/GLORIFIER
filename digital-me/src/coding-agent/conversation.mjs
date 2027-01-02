import {compactContext} from '../../../src/lib/memory/context-compaction.ts';

// The conversation with the model, kept within what the model can read at once. Older parts are
// left out whole and never summarized; the job itself always stays.
export const tokens = value => Math.ceil(JSON.stringify(value).length / 3.5);

/** `state` tells where the job stands, for the note that takes the place of what was left out. */
export function createConversation({room, start, state, onShorten}) {
  let entries = [], serial = 0;
  function add(kind, message, extra = {}) {
    serial += 1;
    entries.push({id: `m${serial}`, kind, message, ...extra});
  }
  const item = ({id, kind, message, callId, pinned}) => ({id, kind, text: JSON.stringify(message), ...(callId ? {callId} : {}), ...(pinned ? {pinned} : {})});
  for (const message of start) add('instruction', message);

  function shorten() {
    if (entries.reduce((sum, {message}) => sum + tokens(message), 0) <= room) return;
    for (const entry of entries) if (entry.kind === 'message') entry.pinned = false;
    const note = {role: 'user', content: `${state()}\nRead a file again when you need its text.`};
    const fit = budget => compactContext(entries.map(item), budget - tokens(note), ({text}) => Math.ceil(text.length / 3.5));
    let fitted;
    // Down to about half at once, so that the model server seldom has to read everything anew. What must stay can need more.
    try { fitted = fit(Math.floor(room * 0.55)); } catch { fitted = fit(room); }
    const {items, archive} = fitted;
    const known = new Map(entries.map(entry => [entry.id, entry]));
    entries = items.map(kept => known.get(kept.id) ?? {id: kept.id, kind: 'omission', message: {role: 'user', content: kept.text}});
    add('message', note, {pinned: true});
    onShorten({kept: entries.length, archive});
  }

  return {
    say: (role, content) => add('message', {role, content}),
    /** A tool call of the model, with its thoughts where the model gives them. Templates take one of the two texts. */
    call(callId, name, args, {reasoning, text}) {
      const thought = reasoning ? {content: '', reasoning_content: reasoning.slice(0, 1_200)} : {content: text.slice(0, 1_000)};
      add('tool-call', {role: 'assistant', ...thought, tool_calls: [{id: callId, type: 'function', function: {name, arguments: JSON.stringify(args)}}]}, {callId});
    },
    answer: (callId, content) => add('tool-result', {role: 'tool', tool_call_id: callId, content}, {callId}),
    messages() {
      shorten();
      return entries.map(entry => entry.message);
    },
  };
}
