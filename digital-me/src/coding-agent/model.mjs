import {request} from 'node:http';

// A model server on this machine that speaks the common chat-completions form, such as the
// llama.cpp server with open weights. The address must be the machine itself: the files of a job
// are never sent to a company, and no key is needed or accepted.
const MAX_ANSWER_BYTES = 4_000_000;

function localAddress(endpoint) {
  const url = URL.parse(endpoint);
  // The plain address and nothing else: no name and password, path, query or other host.
  const plain = url && ['127.0.0.1', 'localhost', '[::1]'].some(host => url.href === `http://${host}${url.port && `:${url.port}`}/`);
  if (!plain) throw Error('The model has to run on this machine, for example at http://127.0.0.1:8080.');
  return url.origin;
}

/** What the server says about an error, when it says it in the usual form. */
function explanation(body) {
  try { return `: ${String(JSON.parse(body).error.message).slice(0, 300)}`; } catch { return ''; }
}

/** Adds one event of the stream to the answer. */
function collect(answer, event) {
  if (event.error) throw Error(`The model server failed: ${String(event.error.message).slice(0, 300)}`);
  const choice = event.choices?.[0], {content, reasoning_content: reasoning, tool_calls: calls = []} = choice?.delta ?? {};
  answer.model = event.model ?? answer.model;
  answer.finish = choice?.finish_reason ?? answer.finish;
  answer.text += content ?? '';
  answer.reasoning += reasoning ?? '';
  for (const {index, id, function: part = {}} of calls) {
    const call = answer.calls[index] ??= {id: null, name: '', arguments: ''};
    call.id ??= id ?? null;
    call.name += part.name ?? '';
    call.arguments += part.arguments ?? '';
  }
  const {usage, timings} = event;
  if (usage) answer.usage = {prompt: usage.prompt_tokens, cached: usage.prompt_tokens_details?.cached_tokens ?? 0, written: usage.completion_tokens};
  if (timings) answer.speed = {read: timings.prompt_per_second, write: timings.predicted_per_second};
}

export function createModel({endpoint, maxTokens = 2_000, silenceMs = 1_800_000}) {
  const origin = localAddress(endpoint);

  // node:http, because fetch gives up after five minutes without headers, and a small machine can
  // need longer than that to read a long conversation.
  function send(path, body, {signal, onData}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const call = request(origin + path, {
        method: payload === null ? 'GET' : 'POST', signal, agent: false,
        headers: payload === null ? {} : {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload)},
      }, response => {
        let size = 0, kept = '';
        response.setEncoding('utf8');
        response.on('data', part => {
          size += part.length;
          if (size > MAX_ANSWER_BYTES) call.destroy(Error('The model wrote too much.'));
          else if (response.statusCode === 200 && onData) onData(part);
          else kept += part;
        });
        response.once('error', reject);
        response.once('end', () => {
          if (response.statusCode === 200) resolve(kept);
          else reject(Error(`The model server answered ${response.statusCode}${explanation(kept)}`));
        });
      });
      call.setTimeout(silenceMs, () => call.destroy(Error('The model server was silent for too long.')));
      call.once('error', error => reject(
        error.name === 'AbortError' ? Error('The model call was stopped.')
          : error.code === 'ECONNREFUSED' ? Error(`No model server answers at ${origin}. Start one on this machine first.`) : error));
      call.end(payload);
    });
  }

  return {
    async describe({signal} = {}) {
      const entry = JSON.parse(await send('/v1/models', undefined, {signal})).data?.[0] ?? {};
      return {model: String(entry.id ?? 'unknown'), contextTokens: Number(entry.meta?.n_ctx ?? entry.meta?.n_ctx_train) || null};
    },

    async complete({messages, tools, signal, temperature = 0.2, callNow = false}) {
      const answer = {text: '', reasoning: '', calls: [], finish: null, model: 'unknown', usage: null, speed: null};
      let rest = '', done = false, failure = null;
      await send('/v1/chat/completions', {
        messages, ...(tools ? {tools, parallel_tool_calls: false} : {}), ...(callNow ? {tool_choice: 'required'} : {}), temperature, max_tokens: maxTokens, stream: true, stream_options: {include_usage: true}, cache_prompt: true,
      }, {signal, onData(part) {
        const lines = (rest + part).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:') || failure) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') done = true;
          else try { collect(answer, JSON.parse(data)); } catch (error) { failure = error; }
        }
      }});
      if (failure) throw failure;
      if (!done && answer.finish === null) throw Error('The model server stopped in the middle of an answer.');
      answer.calls = answer.calls.filter(Boolean);
      return answer;
    },
  };
}

const WRITTEN_CALLS = [/<tool_call>\s*(\{[\s\S]*?\})\s*(?:<\/tool_call>|$)/, /```(?:json|tool_call)?\s*(\{[\s\S]*?\})\s*```/, /^\s*(\{"name"[\s\S]*\})\s*$/];
/** A call that the model wrote into its text, which open models do at times. */
function writtenCall(text) {
  const found = WRITTEN_CALLS.map(form => form.exec(text)).find(Boolean);
  if (!found) return null;
  try {
    const {name, arguments: args, parameters} = JSON.parse(found[1]);
    return typeof name === 'string' ? {id: null, name, arguments: args ?? parameters ?? {}} : null;
  } catch { return null; }
}

/** The words for finish, when the model wrote them down instead of calling it. */
function writtenFinish(text) {
  let [, title, summary] = /^(?:\*\*)?Title:([^\n]+)\n\s*(?:\*\*)?Summary:([\s\S]+)$/.exec(text.trim()) ?? [];
  if (text.trim().startsWith('{')) try { ({title, summary} = JSON.parse(text)); } catch { return null; }
  return typeof title === 'string' && typeof summary === 'string' ? {id: null, name: 'finish', arguments: {title: title.replace(/^\*\*/, '').trim(), summary: summary.replace(/^\*\*/, '').trim()}} : null;
}

/** The first tool call of an answer as {id, name, args}, {id, name, error}, or null. */
export function readToolCall({calls, text = ''}) {
  const call = calls[0] ?? writtenCall(text) ?? writtenFinish(text);
  if (!call) return null;
  const {id, name, arguments: raw} = call;
  let args = raw;
  if (typeof raw === 'string') {
    try { args = JSON.parse(raw.trim() || '{}'); } catch {
      return {id, name, error: 'The arguments are not complete JSON. Send the call again, with a shorter text if it was long.'};
    }
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return {id, name, error: 'The arguments must be one JSON object.'};
  return {id, name, args};
}
