import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalA2AHarness, applyScenarioProfile, localizeUrls } from './a2a-local-tck-server.mjs';

const rpc = (origin, method, params, headers = {}) => fetch(origin + '/api/a2a/v1/', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0', ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
}).then(async r => ({ status: r.status, body: await r.json() }));
const send = (messageId, text = 'hello') => ({ message: { role: 'ROLE_USER', messageId, parts: [{ text }] } });

async function withHarness(profile, fn) {
  const harness = createLocalA2AHarness({ port: 0, profile });
  await harness.listen();
  try { await fn(harness.origin); } finally { await harness.close(); }
}

test('unknown profiles are rejected', () => {
  assert.throws(() => createLocalA2AHarness({ profile: 'production' }), /Unknown harness profile/);
});

test('the plain profile serves the staging card and handler on loopback only', async () => {
  await withHarness('plain', async origin => {
    const card = await (await fetch(origin + '/.well-known/agent-card.json')).json();
    const head = await fetch(origin + '/.well-known/agent-card.json', { method: 'HEAD' });
    assert.equal(head.status, 200, 'bodyless responses pass through unchanged');
    assert.deepEqual(card.supportedInterfaces.map(i => i.url), [origin + '/api/a2a/v1']);
    assert.doesNotMatch(JSON.stringify(card), /workers\.dev/);
    const sent = await rpc(origin, 'SendMessage', { ...send('tck-artifact-text-x'), configuration: { returnImmediately: true } });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.result.task.status.state, 'TASK_STATE_SUBMITTED');
    assert.equal(sent.body.result.task.artifacts.length, 0, 'plain profile never infers behavior from IDs');
    // An explicit Authorization header still reaches the real authentication check.
    assert.equal((await rpc(origin, 'ListTasks', {}, { Authorization: 'Bearer ' + 'x'.repeat(43) })).status, 401);
  });
});

test('the scenario profile answers TCK prefixes through the real render and reply code', async () => {
  await withHarness('scenarios', async origin => {
    const text = await rpc(origin, 'SendMessage', send('tck-artifact-text-1'));
    assert.deepEqual(text.body.result.task.artifacts[0].parts[0], { text: 'Generated text content', mediaType: 'text/plain' });
    const file = await rpc(origin, 'SendMessage', send('tck-artifact-file-url-1'));
    const part = file.body.result.task.artifacts[0].parts[0];
    assert.equal(part.filename, 'output.txt');
    assert.ok(part.url.startsWith(origin + '/api/a2a/v1/artifacts/'));
    const download = await fetch(part.url);
    assert.equal(download.headers.get('content-type'), 'application/octet-stream');
    assert.equal(await download.text(), 'TCK file content');
    const reply = await rpc(origin, 'SendMessage', send('tck-message-response-1'));
    assert.deepEqual(reply.body.result.message.parts, [{ text: 'Direct message response', mediaType: 'text/plain' }]);
    // Other messages pass through unchanged.
    const ordinary = await rpc(origin, 'SendMessage', { ...send('tck-complete-task-1'), configuration: { returnImmediately: true } });
    assert.equal(ordinary.body.result.task.status.state, 'TASK_STATE_SUBMITTED');
  });
});

test('scenario mapping only rewrites SendMessage with a known prefix', () => {
  const other = { method: 'GetTask', params: { id: 'tck-artifact-text-1' } };
  assert.equal(applyScenarioProfile(other), other);
  const unknown = { method: 'SendMessage', params: send('custom-artifact-text-1') };
  assert.equal(applyScenarioProfile(unknown), unknown);
  assert.equal(applyScenarioProfile({ method: 'SendMessage', params: send('tck-artifact-data-1') }).params.message.parts[0].data.format, 'data');
});

test('only generated staging URLs are rewritten, never message text', () => {
  const staging = 'https://glorifier-a2a-staging.glorifier.workers.dev';
  const local = 'http://127.0.0.1:1';
  const input = {
    supportedInterfaces: [{ url: staging + '/api/a2a/v1' }],
    provider: { url: staging },
    parts: [{ url: staging + '/api/a2a/v1/artifacts/x' }, { text: 'see ' + staging + '/api/a2a/v1' }, { url: staging + '/elsewhere' }],
  };
  assert.deepEqual(localizeUrls(input, local), {
    supportedInterfaces: [{ url: local + '/api/a2a/v1' }],
    provider: { url: local },
    parts: [{ url: local + '/api/a2a/v1/artifacts/x' }, { text: 'see ' + staging + '/api/a2a/v1' }, { url: staging + '/elsewhere' }],
  });
});
