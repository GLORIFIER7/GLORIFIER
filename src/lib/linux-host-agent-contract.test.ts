import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { enrollLinuxHostAgent, revokeLinuxHostAgent } from './linux-host-agent';
import {
  LINUX_HOST_AGENT_ACTIONS,
  canonicalizeLinuxHostAgentJson,
  isLinuxHostAgentAction,
  isValidLinuxHostAgentToken,
  isSafeLinuxHostRuntimeId,
  isSafeLinuxHostTaskId,
  normalizeLinuxHostHeartbeat,
  normalizeLinuxHostTaskResult,
  parseLinuxHostAgentBearerToken,
  validateLinuxHostEnrollment,
} from './linux-host-agent-contract';

test('Linux host-agent contract rejects arbitrary commands and unsupported actions', () => {
  assert.equal(isLinuxHostAgentAction('host.info'), true);
  assert.equal(isLinuxHostAgentAction('memory.info'), true);
  assert.equal(isLinuxHostAgentAction('disk.info'), true);
  assert.equal(isLinuxHostAgentAction('shell.exec'), false);
  assert.equal(isLinuxHostAgentAction('sudo rm -rf /'), false);
  assert.equal(isLinuxHostAgentAction('*'), false);
});

test('Linux host-agent contract accepts only generated runtime and task identifiers', () => {
  assert.equal(isSafeLinuxHostRuntimeId('linux-123e4567-e89b-42d3-a456-426614174000'), true);
  assert.equal(isSafeLinuxHostRuntimeId('linux-../../etc/passwd'), false);
  assert.equal(isSafeLinuxHostTaskId('linux-task-123e4567-e89b-42d3-a456-426614174000'), true);
  assert.equal(isSafeLinuxHostTaskId('linux-task-../../etc/passwd'), false);
});

test('Linux host-agent contract accepts only a 256-bit bearer token encoding', () => {
  const token = 'a'.repeat(43);
  assert.equal(parseLinuxHostAgentBearerToken('Bearer ' + token), token);
  assert.equal(parseLinuxHostAgentBearerToken('bearer ' + token), null);
  assert.equal(parseLinuxHostAgentBearerToken('Bearer short'), null);
  assert.equal(parseLinuxHostAgentBearerToken(undefined), null);
  assert.equal(isValidLinuxHostAgentToken(token), true);
  assert.equal(isValidLinuxHostAgentToken('short'), false);
});

test('Linux host-agent enrollment validates display name and architecture', () => {
  assert.deepEqual(validateLinuxHostEnrollment({ displayName: 'Production node', architecture: 'x86_64' }), {
    displayName: 'Production node',
    architecture: 'x86_64',
  });
  assert.throws(() => validateLinuxHostEnrollment({ displayName: 'bad\nname', architecture: 'x86_64' }));
  assert.throws(() => validateLinuxHostEnrollment({ displayName: 'Node', architecture: '../arm64' }));
});

test('Linux host-agent heartbeat validates bounded platform facts', () => {
  const heartbeat = normalizeLinuxHostHeartbeat({
    agentVersion: '1.0.0',
    hostname: 'worker-01',
    distribution: 'Debian GNU/Linux 12 (bookworm)',
    kernelRelease: '6.8.0-45-generic',
    architecture: 'x86_64',
    pythonVersion: '3.12.3',
  });
  assert.equal(heartbeat.architecture, 'x86_64');
  assert.throws(() => normalizeLinuxHostHeartbeat({
    agentVersion: '1.0.0',
    hostname: 'worker\n01',
    distribution: 'ubuntu',
    kernelRelease: '6.8.0',
    architecture: 'x86_64',
    pythonVersion: '3.12.3',
  }));
});

test('Linux host-agent heartbeat accepts Python prerelease version strings', () => {
  const heartbeat = normalizeLinuxHostHeartbeat({
    agentVersion: '1.0.0',
    hostname: 'worker-rc',
    distribution: 'Ubuntu 24.04',
    kernelRelease: '6.8.0-generic',
    architecture: 'x86_64',
    pythonVersion: '3.13.0rc1',
  });
  assert.equal(heartbeat.pythonVersion, '3.13.0rc1');
});

test('Linux host-agent heartbeat accepts names that real distributions and Python builds report', () => {
  const host = { agentVersion: '1.0.0', hostname: 'worker-02', kernelRelease: '6.9.3-76060903-generic', architecture: 'x86_64' };
  const facts = { ...host, distribution: 'Pop!_OS 22.04 LTS', pythonVersion: '3.14.0a2+' };
  assert.deepEqual(normalizeLinuxHostHeartbeat(facts), facts);
  assert.throws(() => normalizeLinuxHostHeartbeat({ ...facts, distribution: '<b>Linux</b>' }), /distribution is invalid/);
  assert.throws(() => normalizeLinuxHostHeartbeat({ ...facts, pythonVersion: '3.12++' }), /pythonVersion is invalid/);
});

// The agent is Python and the rules are TypeScript, so run the real agent against the real rules.
test('the shipped agent sends what this contract accepts', { skip: process.platform !== 'linux' }, () => {
  const agentDirectory = fileURLToPath(new URL('../../agents/linux-host-agent', import.meta.url));
  const sent = JSON.parse(execFileSync('python3', ['-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
import agent
client = agent.LinuxHostAgentClient("https://glorifier.invalid", "linux-123e4567-e89b-42d3-a456-426614174000", "a" * 43)
client._post = lambda path, payload: payload
print(json.dumps({
    "heartbeat": client.heartbeat(),
    "results": {action: {"status": "succeeded", "result": agent.execute_action(action)} for action in agent.ALLOWED_ACTIONS},
}))
`, agentDirectory], { encoding: 'utf8' }));
  assert.deepEqual(normalizeLinuxHostHeartbeat(sent.heartbeat), sent.heartbeat);
  assert.deepEqual(Object.keys(sent.results).sort(), [...LINUX_HOST_AGENT_ACTIONS].sort());
  for (const [action, result] of Object.entries<{ result: Record<string, unknown> }>(sent.results)) {
    assert.deepEqual(normalizeLinuxHostTaskResult(result), result, action);
    assert.ok(canonicalizeLinuxHostAgentJson(result.result).length > 2, action);
  }
});

test('Linux host-agent canonical JSON digest input ignores object key insertion order', () => {
  const first = { z: 1, nested: { b: true, a: 'value' }, items: [3, 2, 1] };
  const second = { items: [3, 2, 1], nested: { a: 'value', b: true }, z: 1 };
  assert.equal(canonicalizeLinuxHostAgentJson(first), canonicalizeLinuxHostAgentJson(second));
  assert.equal(canonicalizeLinuxHostAgentJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.throws(() => canonicalizeLinuxHostAgentJson({ measurement: 0.5 }), /safe integers/);
  assert.throws(() => canonicalizeLinuxHostAgentJson({ measurement: Number.MAX_SAFE_INTEGER + 1 }), /safe integers/);
});

test('Linux host-agent task results enforce bounded structured output', () => {
  assert.deepEqual(normalizeLinuxHostTaskResult({ status: 'succeeded', result: { ok: true } }), {
    status: 'succeeded',
    result: { ok: true },
  });
  assert.deepEqual(normalizeLinuxHostTaskResult({ status: 'failed', errorCode: 'probe_failed' }), {
    status: 'failed',
    errorCode: 'probe_failed',
  });
  assert.throws(() => normalizeLinuxHostTaskResult({ status: 'succeeded', result: 'not-an-object' }));
  assert.throws(() => normalizeLinuxHostTaskResult({ status: 'failed', errorCode: 'leaked-secret' }));
  assert.throws(() => normalizeLinuxHostTaskResult({
    status: 'succeeded',
    result: { payload: 'x'.repeat(16_385) },
  }));
});


test('Linux enrollment retains the original transaction failure and discards a client when rollback fails', async t => {
  const oldUrl = process.env.DATABASE_URL;
  const oldEnv = process.env.NODE_ENV;
  process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1:1/fixture';
  process.env.NODE_ENV = 'test';
  t.after(() => {
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
    if (oldEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldEnv;
  });
  t.mock.method(Pool.prototype, 'query', async () => ({ rows: [] }));
  const original = new Error('fixture enrollment write failed');
  const lostRollback = new Error('fixture rollback failed');
  const released: boolean[] = [];
  let rollbackFails = false;
  let calls: string[] = [];
  t.mock.method(Pool.prototype, 'connect', async () => ({
    async query(sql: string) {
      calls.push(sql);
      if (sql.includes('INSERT INTO linux_agent_credentials')) throw original;
      if (sql === 'ROLLBACK' && rollbackFails) throw lostRollback;
      return { rows: [] };
    },
    release(discard?: boolean) { released.push(Boolean(discard)); },
  }));
  const enroll = () => enrollLinuxHostAgent({ displayName: 'offline fixture', architecture: 'x86_64' }, 'fixture-owner');
  await assert.rejects(enroll(), error => error === original);
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.deepEqual(released, [false]);
  rollbackFails = true;
  calls = [];
  await assert.rejects(enroll(), error => error === original);
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.deepEqual(released, [false, true]);
  assert.equal(calls.filter(sql => sql.includes('INSERT INTO linux_agent_credentials')).length, 1, 'never replay the enrollment');
  assert.ok(!calls.includes('COMMIT'));
});


test('no-op Linux revocation releases on confirmed rollback and discards after one uncertain rollback', async t => {
  const oldUrl = process.env.DATABASE_URL;
  const oldEnv = process.env.NODE_ENV;
  process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1:1/fixture';
  process.env.NODE_ENV = 'test';
  t.after(() => {
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
    if (oldEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldEnv;
  });
  t.mock.method(Pool.prototype, 'query', async () => ({ rows: [] }));
  const rollbackFailure = new Error('fixture no-op rollback acknowledgment lost');
  const released: boolean[] = [];
  let calls: string[] = [];
  let loseFirstRollback = false;
  t.mock.method(Pool.prototype, 'connect', async () => ({
    async query(sql: string) {
      calls.push(sql);
      if (sql === 'ROLLBACK' && loseFirstRollback) {
        loseFirstRollback = false;
        throw rollbackFailure;
      }
      return { rows: [] };
    },
    release(discard?: boolean) { released.push(Boolean(discard)); },
  }));
  const revoke = () => revokeLinuxHostAgent('linux-123e4567-e89b-42d3-a456-426614174000', 'fixture-owner');
  assert.equal(await revoke(), false);
  assert.equal(calls.filter(sql => sql === 'ROLLBACK').length, 1);
  assert.deepEqual(released, [false]);
  calls = [];
  loseFirstRollback = true;
  await assert.rejects(revoke(), error => error === rollbackFailure);
  assert.equal(calls.filter(sql => sql === 'ROLLBACK').length, 1, 'never retry an ambiguous cleanup');
  assert.deepEqual(released, [false, true]);
  assert.equal(calls.filter(sql => sql.includes('UPDATE linux_runtime_registry')).length, 1);
  assert.ok(!calls.includes('COMMIT'));
});

// The server allowlist and the actual native worker's claim boundary agree on
// typed JSON. Unsupported and malformed actions must be bounded refusals, not
// exceptions that terminate the polling process. No diagnostic or HTTP call.
test('Linux host policy refuses malformed action shapes at both native and server boundaries', { skip: process.platform !== 'linux' }, () => {
  const cases = [...LINUX_HOST_AGENT_ACTIONS, 'shell.exec', '', null, 0, true, [], {}];
  const agentDirectory = fileURLToPath(new URL('../../agents/linux-host-agent', import.meta.url));
  const output = JSON.parse(execFileSync('python3', ['-I', '-S', '-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
import agent
client = agent.LinuxHostAgentClient.__new__(agent.LinuxHostAgentClient)
client.runtime_path = "fixture"
results = []
for action in json.load(sys.stdin):
    client._post = lambda *_: {"task": {
        "taskId": "linux-task-123e4567-e89b-42d3-a456-426614174000",
        "action": action, "leaseToken": "a" * 43}}
    try:
        client.claim_task()
        results.append(True)
    except agent.AgentError:
        results.append(False)
print(json.dumps(results))
`, agentDirectory], {
    encoding: 'utf8', input: JSON.stringify(cases), timeout: 10_000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
  }));
  assert.deepEqual(output, cases.map(action => isLinuxHostAgentAction(action)));
});
