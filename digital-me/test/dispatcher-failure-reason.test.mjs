import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dispatcherFailureReason } from '../src/dispatcher-failure-reason.mjs';
import { checkSchedulerStartup } from '../src/dispatcher-scheduler-runtime.mjs';
import { createGithubEvidence } from '../src/dispatcher-github-evidence.mjs';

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

test('a ruleset without required signatures is named, and the start stays refused', async () => {
  const ruleset = {
    id: 28293483, enforcement: 'active', target: 'branch', bypass_actors: [],
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
    rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }],
  };
  const { readMain } = createGithubEvidence({ api: async () => ruleset, resolveManifest: async () => null });
  const error = await checkSchedulerStartup({ sourceSha: 'a'.repeat(40), readMain }).then(() => null, (e) => e);
  assert.equal(error?.message, 'SCHEDULER_SOURCE_DENIED');
  assert.deepEqual(dispatcherFailureReason(error), { reason: 'source_check', check: 'RULE_TYPE_REQUIRED_SIGNATURES' });
});

test('a source refusal never prints upstream text or unknown codes', () => {
  const upstream = 'text that must never reach the public log';
  const causes = [undefined, new Error(upstream), Object.assign(new Error(upstream), { code: 'RULESET_SCOPE' }),
    Object.assign(new Error('DISPATCHER_GITHUB_EVIDENCE_DENIED'), { code: upstream })];
  for (const cause of causes) {
    assert.deepEqual(dispatcherFailureReason(new Error('SCHEDULER_SOURCE_DENIED', { cause })), { reason: 'source_check' });
  }
});

test('a dropped, hanging or slow database is named, though pg gives no code', () => {
  for (const [message, check] of [
    ['Connection terminated unexpectedly', 'CONNECTION_LOST'],
    ['Connection terminated', 'CONNECTION_LOST'],
    ['Client has encountered a connection error and is not queryable', 'CONNECTION_LOST'],
    ['timeout expired', 'CONNECT_TIMEOUT'],
    ['Query read timeout', 'QUERY_TIMEOUT'],
  ]) assert.deepEqual(dispatcherFailureReason(new Error(message)), { reason: 'database', check });
  // Anything around a known message may be private, so only the whole message counts.
  assert.deepEqual(dispatcherFailureReason(new Error('timeout expired for role:secret@host')), { reason: 'unexpected' });
});

test('a temporary DNS failure is a network error', () => {
  const error = Object.assign(new Error('getaddrinfo EAI_AGAIN private-host'), { code: 'EAI_AGAIN' });
  assert.deepEqual(dispatcherFailureReason(error), { reason: 'network', code: 'EAI_AGAIN' });
});
