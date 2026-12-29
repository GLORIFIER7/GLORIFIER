import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { inspectAgentOutput } from './inspect-agent-output.mjs';

const dsh = 'deepseek-harness';
const code = 'qwen-code';
const agent = 'qwen-agent';
const d1 = { type: 'session', sessionId: 'private-session' };
const d2 = { type: 'final', sessionId: d1.sessionId, reason: { kind: 'completed' }, answer: 'private-output' };
const q1 = { type: 'system', session_id: 'private-session', subtype: 'session_start' };
const q2 = { type: 'result', session_id: q1.session_id, subtype: 'success', terminal_reason: 'completed', is_error: false };
const snapshot = [{ role: 'assistant', content: 'private-output', reasoning_content: 'private-reasoning' }];
const stream = (...events) => Buffer.from(events.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
const denied = (format, bytes, exit = 0) => assert.deepEqual(inspectAgentOutput(format, exit, bytes),
  { status: 'NOT_VERIFIED', verified: false, executionAuthorized: false });

test('only unverified, redacted observations leave the inspector', () => {
  for (const [format, input] of [
    [dsh, stream(d1, { type: 'thinking', content: 'private-reasoning' }, { type: 'tool_call', args: 'private-tool' }, d2)],
    [code, stream(q1, { type: 'assistant', session_id: q1.session_id, message: { role: 'assistant', content: [{ type: 'text', text: 'private-output' }] } }, q2)],
    [agent, Buffer.from(JSON.stringify(snapshot))],
  ]) {
    const out = inspectAgentOutput(format, 0, input);
    assert.equal(out.status, format === agent ? 'MESSAGE_SNAPSHOT_ONLY' : 'REPORTED_COMPLETED');
    assert.equal(out.executionAuthorized, false);
    assert.equal(out.verified, false);
    assert.equal(out.transcriptSha256, createHash('sha256').update(input).digest('hex'));
    assert.doesNotMatch(JSON.stringify(out), /private-/);
    denied(format, input, 1);
  }
});

test('DeepSeek rejects split sessions, errors, duplicates, incomplete and truncated runs', () => {
  for (const input of [stream(d1), stream(d1, d1, d2), stream(d1, d2, d2), stream(d1, { type: 'error' }, d2),
    stream(d1, { type: 'text', sessionId: 'other' }, d2), stream(d1, { ...d2, sessionId: 'other' }),
    stream(d1, { ...d2, reason: { kind: 'aborted' } }), stream(d1, { ...d2, truncated: true })]) denied(dsh, input);
});

test('Qwen Code rejects refusals, quota stops and missing or unknown terminal reasons even on exit zero', () => {
  for (const reason of ['model_refusal', 'session_token_limit', 'hook_stopped', 'tool_ended_turn', 'user_prompt_blocked',
    'budget_exceeded', 'cancelled', 'max_tokens', 'unknown', undefined]) {
    denied(code, stream(q1, { ...q2, terminal_reason: reason }));
  }
  for (const end of [{ is_error: true }, { session_id: 'other' }, { parent_tool_use_id: 'nested' },
    { subtype: 'error_during_execution' }, { truncated: true }]) denied(code, stream(q1, { ...q2, ...end }));
  denied(code, stream(q1, q2, q2));
  denied(code, stream(d1, d2));
});

test('Qwen-Agent accepts only assistant text snapshots without pending calls', () => {
  const inspect = (value) => Buffer.from(JSON.stringify([value]));
  const message = { role: 'assistant', content: [{ text: 'example' }] };
  assert.equal(inspectAgentOutput(agent, 0, inspect(message)).status, 'MESSAGE_SNAPSHOT_ONLY');
  for (const change of [{ role: 'function' }, { role: 'user' }, { content: [] }, { content: ' ' },
    { function_call: { name: 'pending' } }, { tool_calls: [{}] }, { content: [{ image: 'file' }] }]) {
    denied(agent, inspect({ ...message, ...change }));
  }
});

test('invalid encodings, unsupported formats and oversize streams fail closed', () => {
  for (const data of [Buffer.alloc(0), Buffer.alloc(1048577), Buffer.from([0xff]), Buffer.from('{broken'),
    stream(d1, ...Array(4095).fill({ type: 'text' }), d2)]) denied(dsh, data);
  denied('unknown', stream(d1, d2));
});

test('stdin tool requires explicit successful process exit and omits raw input', () => {
  const cli = fileURLToPath(new URL('./inspect-agent-output.mjs', import.meta.url));
  for (const [args, input, status] of [[[dsh, '0'], stream(d1, d2), 0], [[dsh], stream(d1, d2), 1],
    [[dsh, '0'], Buffer.alloc(1048577), 1], [[code, '1'], stream(q1, q2), 1]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8', env: {}, timeout: 5000 });
    assert.equal(result.status, status);
    assert.equal(JSON.parse(result.stdout).verified, false);
    assert.doesNotMatch(result.stdout + result.stderr, /private-/);
  }
});
