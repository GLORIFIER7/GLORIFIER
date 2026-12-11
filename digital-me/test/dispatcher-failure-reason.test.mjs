import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dispatcherFailureReason } from '../src/dispatcher-failure-reason.mjs';

test('policy refusals keep their own label', () => {
  assert.deepEqual(dispatcherFailureReason(new Error('DISPATCHER_RUNTIME_DENIED')), { reason: 'policy_check' });
});

test('a full Neon database is reported by its SQLSTATE', () => {
  const error = Object.assign(new Error('could not extend file: project size limit exceeded'), { code: '53100' });
  assert.deepEqual(dispatcherFailureReason(error), { reason: 'database', sqlstate: '53100' });
});

test('network errors report only the Node error code', () => {
  const error = Object.assign(new Error('connect ECONNREFUSED postgresql://role:secret@host/db'), { code: 'ECONNREFUSED' });
  assert.deepEqual(dispatcherFailureReason(error), { reason: 'network', code: 'ECONNREFUSED' });
});

test('five-letter Node codes are not mistaken for SQLSTATEs', () => {
  for (const code of ['EPIPE', 'EBUSY', 'EPERM']) {
    assert.deepEqual(dispatcherFailureReason(Object.assign(new Error('x'), { code })), { reason: 'network', code });
  }
  assert.deepEqual(dispatcherFailureReason(Object.assign(new Error('x'), { code: 'XX000' })), { reason: 'database', sqlstate: 'XX000' });
});

test('message text and odd codes never reach the log', () => {
  const secret = 'postgresql://digital_me_dispatcher_login:hunter2@example/glorifier';
  for (const error of [new Error(secret), Object.assign(new Error(secret), { code: secret }), 'boom', null, undefined]) {
    const out = JSON.stringify(dispatcherFailureReason(error));
    assert.equal(out, JSON.stringify({ reason: 'unexpected' }));
  }
});

test('scheduler entry prints the classified reason on failure', () => {
  const entry = readFileSync(new URL('../src/dispatcher-scheduler-entry.mjs', import.meta.url), 'utf8');
  assert.ok(entry.includes("import {dispatcherFailureReason} from './dispatcher-failure-reason.mjs';"));
  assert.ok(entry.includes("catch(error){console.error(JSON.stringify({status:'DISPATCHER_RUNTIME_DENIED',fullyVerified:false,...dispatcherFailureReason(error)}));"));
});
