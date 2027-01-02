import {createServer} from 'node:http';

/**
 * STUB, not a model: a server on this machine that answers like an OpenAI-compatible model
 * server with a fixed script. `script` is a list of answers, or a function of the request.
 * It shows that the agent works as written; it says nothing about how well a real model codes.
 */
export async function startModelStub(t, script, {model = 'stub-model'} = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    if (request.url === '/v1/models') return response.end(JSON.stringify({data: [{id: model, meta: {n_ctx: 16384}}]}));
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const answer = typeof script === 'function' ? script(body, requests.length - 1) : script[requests.length - 1];
    if (!answer) return response.writeHead(500).end('{"error":{"message":"the script has ended"}}');
    if (answer.status) return response.writeHead(answer.status, answer.headers).end(answer.body ?? '');
    response.writeHead(200, {'Content-Type': 'text/event-stream'});
    const send = (delta, rest = {}) => response.write(`data: ${JSON.stringify({model, choices: [{index: 0, delta, finish_reason: null}], ...rest})}\n\n`);
    if (answer.reasoning) send({reasoning_content: answer.reasoning});
    for (const part of (answer.text ?? '').match(/[\s\S]{1,7}/g) ?? []) send({content: part});
    (answer.calls ?? []).forEach((call, index) => {
      const text = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments);
      send({tool_calls: [{index, id: call.id ?? `call-${requests.length}-${index}`, type: 'function', function: {name: call.name, arguments: ''}}]});
      for (const part of text.match(/[\s\S]{1,11}/g) ?? []) send({tool_calls: [{index, function: {arguments: part}}]});
    });
    if (answer.hang) return;
    response.write(`data: ${JSON.stringify({model, choices: [{index: 0, delta: {}, finish_reason: answer.finish ?? (answer.calls ? 'tool_calls' : 'stop')}],
      usage: {prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: {cached_tokens: 60}}, timings: {prompt_per_second: 50, predicted_per_second: 9}})}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {endpoint: `http://127.0.0.1:${server.address().port}`, requests};
}
export const call = (name, args) => ({calls: [{name, arguments: args}]});
