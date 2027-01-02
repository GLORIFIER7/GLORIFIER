import {createHash} from 'node:crypto';
import {appendFileSync, writeFileSync} from 'node:fs';
import {redactCredentials} from '../../../src/lib/credential-redaction.ts';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const START = '0'.repeat(64);

/** One JSON line per event. Each line carries the digest of the line before it. */
export function createJournal({path = null, now = Date.now, onEvent} = {}) {
  let previous = START, lines = '';
  if (path) writeFileSync(path, '', {flag: 'wx', mode: 0o600});
  return {
    add(type, data = {}) {
      const event = {at: new Date(now()).toISOString(), type, ...JSON.parse(JSON.stringify(data), (_, value) => typeof value === 'string' ? redactCredentials(value) : value), previous};
      const line = JSON.stringify(event);
      previous = sha256(line);
      lines += `${line}\n`;
      if (path) appendFileSync(path, `${line}\n`);
      onEvent?.(event);
    },
    text: () => lines,
    digest: () => previous,
  };
}

export function verifyJournal(text) {
  let previous = START, events = 0;
  for (const line of text.split('\n').filter(Boolean)) {
    let before = null;
    try { before = JSON.parse(line).previous; } catch { /* a line that is no event breaks the chain as well */ }
    if (before !== previous) return {ok: false, events, sha256: previous};
    previous = sha256(line);
    events += 1;
  }
  return {ok: events > 0, events, sha256: previous};
}
