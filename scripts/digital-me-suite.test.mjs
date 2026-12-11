// Registers every Digital Me test and the reviewed-proposal publisher's embedded
// test in the pull-request CI run. Before this, they ran only on scheduled or
// owner-dispatched workflows on main, so PRs such as #1346 and #1330 merged
// without them executing. All are offline and need no installed dependencies.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

const dir = new URL('../digital-me/test/', import.meta.url);
const files = readdirSync(dir).filter((name) => name.endsWith('.test.mjs')).sort();
assert.ok(files.length > 0, 'Digital Me test directory must not be empty');
// Sequential imports keep test registration order deterministic.
for (const name of files) await import(new URL(name, dir));
await import('./digital-me-embedded-publisher.test.mjs');
