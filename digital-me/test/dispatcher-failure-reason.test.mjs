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

test('connection failures keep their own error so the log can tell them from policy refusals', () => {
  const entry = readFileSync(new URL('../src/dispatcher-scheduler-entry.mjs', import.meta.url), 'utf8');
  const start = entry.indexOf('async connect(){');
  const connect = entry.slice(start, entry.indexOf('}}', entry.indexOf('catch(', start)) + 2);
  // Still fails closed: the catch closes the client and throws.
  assert.ok(connect.includes("catch(error){await client.end().catch(()=>{});throw error instanceof Error?error:Error('DISPATCHER_RUNTIME_DENIED');}"));
  assert.ok(!connect.includes('catch{'), 'connect must not swallow the original error');
  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  assert.deepEqual(dispatcherFailureReason(refused), { reason: 'network', code: 'ECONNREFUSED' });
  assert.deepEqual(dispatcherFailureReason(Object.assign(new Error('x'), { code: '28P01' })), { reason: 'database', sqlstate: '28P01' });
});
