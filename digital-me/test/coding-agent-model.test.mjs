import assert from 'node:assert/strict';
import test from 'node:test';
import {createModel, readToolCall} from '../src/coding-agent/model.mjs';
import {startModelStub} from './fixtures/coding-agent-model-stub.mjs';

const messages = [{role: 'user', content: 'hello'}];

test('talks to a model server on this machine only', () => {
  for (const endpoint of ['https://api.example.com', 'http://127.0.0.1.example.com', 'http://10.0.0.1:8080', 'http://user:pw@127.0.0.1:1', 'file:///x', 'http://127.0.0.1:80/other?x=1', 'nonsense']) {
    assert.throws(() => createModel({endpoint}), /this machine/, endpoint);
  }
  for (const endpoint of ['http://127.0.0.1:8080', 'http://localhost:8080/', 'http://[::1]:8080']) assert.ok(createModel({endpoint}), endpoint);
});

test('puts a streamed answer together and reports what was measured', async t => {
  const {endpoint, requests} = await startModelStub(t, [{reasoning: 'I need the file.', calls: [{id: 'c1', name: 'read_file', arguments: {path: 'src/a longer name.mjs'}}]}]);
  const answer = await createModel({endpoint}).complete({messages, tools: [{type: 'function', function: {name: 'read_file'}}]});
  assert.deepEqual(answer.calls, [{id: 'c1', name: 'read_file', arguments: '{"path":"src/a longer name.mjs"}'}]);
  assert.equal(answer.reasoning, 'I need the file.');
  assert.equal(answer.finish, 'tool_calls');
  assert.equal(answer.model, 'stub-model');
  assert.deepEqual(answer.usage, {prompt: 100, cached: 60, written: 10});
  assert.equal(requests[0].stream, true);
  assert.equal(requests[0].tools.length, 1);
});

test('refuses a redirect, an error answer and an answer without end', async t => {
  const {endpoint} = await startModelStub(t, [{status: 302, headers: {Location: 'http://example.com/'}}, {status: 400, body: '{"error":{"message":"the request exceeds the available context size"}}'}, {text: 'never done', hang: true}]);
  const model = createModel({endpoint, silenceMs: 300});
  await assert.rejects(model.complete({messages}), /answered 302/);
  await assert.rejects(model.complete({messages}), /answered 400: the request exceeds the available context size/);
  await assert.rejects(model.complete({messages}), /silent/);
});

test('stops when it is told to', async t => {
  const {endpoint} = await startModelStub(t, [{text: 'waiting', hang: true}]);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  await assert.rejects(createModel({endpoint}).complete({messages, signal: stop.signal}), /stopped/);
});

test('asks the server which model it holds and how much it can keep in view', async t => {
  const {endpoint} = await startModelStub(t, []);
  assert.deepEqual(await createModel({endpoint}).describe(), {model: 'stub-model', contextTokens: 16384});
});

test('reads a tool call in the forms open models write', () => {
  const native = {text: '', calls: [{id: 'a', name: 'search', arguments: '{"text":"x"}'}, {id: 'b', name: 'finish', arguments: '{}'}]};
  assert.deepEqual(readToolCall(native), {id: 'a', name: 'search', args: {text: 'x'}});
  assert.deepEqual(readToolCall({calls: [], text: 'I will look.\n```json\n{"name": "search", "arguments": {"text": "x"}}\n```'}), {id: null, name: 'search', args: {text: 'x'}});
  assert.deepEqual(readToolCall({calls: [], text: '<tool_call>\n{"name": "read_file", "arguments": {"path": "a"}}\n</tool_call>'}), {id: null, name: 'read_file', args: {path: 'a'}});
  assert.equal(readToolCall({calls: [], text: 'All done.'}), null);
  const finish = {id: null, name: 'finish', args: {title: 'Count pages', summary: 'It rounds up.\nTested.'}};
  for (const text of ['{"title":"Count pages","summary":"It rounds up.\\nTested."}', '**Title:** Count pages\n\n**Summary:**  \nIt rounds up.\nTested.\n', 'Title: Count pages\nSummary: It rounds up.\nTested.']) assert.deepEqual(readToolCall({calls: [], text}), finish, text);
  assert.equal(readToolCall({calls: [], text: '{"title":"Count pages"}'}), null);
  assert.match(readToolCall({calls: [{id: 'a', name: 'search', arguments: '{"text": "x'}], text: ''}).error, /not complete JSON/);
  assert.match(readToolCall({calls: [{id: 'a', name: 'search', arguments: '["x"]'}], text: ''}).error, /JSON object/);
});
