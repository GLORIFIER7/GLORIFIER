import {request} from 'node:http';

// A model server on this machine that speaks the common chat-completions form, such as the
// llama.cpp server with open weights. The address must be the machine itself: the files of a job
// are never sent to a company, and no key is needed or accepted.
const MAX_ANSWER_BYTES = 4_000_000;

function localAddress(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { url = null; }
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw Error('The model has to run on this machine, for example at http://127.0.0.1:8080.');
  }
  return url.origin;
}

export function createModel({endpoint, temperature = 0.2, maxTokens = 2_000, silenceMs = 1_800_000}) {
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
          if (size > MAX_ANSWER_BYTES) return call.destroy(Error('The model wrote too much.'));
          if (response.statusCode === 200 && onData) onData(part);
          else kept += part;
        });
        response.once('error', reject);
        response.once('end', () => {
          if (response.statusCode === 200) return resolve(kept);
          let message = '';
          try { message = JSON.parse(kept).error.message; } catch { /* the number says enough */ }
          reject(Error(`The model server answered ${response.statusCode}${message ? `: ${String(message).slice(0, 300)}` : ''}`));
        });
      });
      call.setTimeout(silenceMs, () => call.destroy(Error('The model server was silent for too long.')));
      call.once('error', error => reject(error.name === 'AbortError' ? Error('The model call was stopped.') : error));
      call.end(payload);
    });
  }

  return {
    async describe({signal} = {}) {
      const entry = JSON.parse(await send('/v1/models', undefined, {signal})).data?.[0] ?? {};
      return {model: String(entry.id ?? 'unknown'), contextTokens: Number(entry.meta?.n_ctx ?? entry.meta?.n_ctx_train) || null};
    },

    async complete({messages, tools, signal}) {
      const answer = {text: '', reasoning: '', calls: [], finish: null, model: 'unknown', usage: null, speed: null};
      let rest = '', done = false;
      function take(event) {
        answer.model = event.model ?? answer.model;
        const choice = event.choices?.[0], delta = choice?.delta ?? {};
        answer.text += delta.content ?? '';
        answer.reasoning += delta.reasoning_content ?? '';
        for (const part of delta.tool_calls ?? []) {
          const call = answer.calls[part.index] ??= {id: null, name: '', arguments: ''};
          call.id ??= part.id ?? null;
          call.name += part.function?.name ?? '';
          call.arguments += part.function?.arguments ?? '';
        }
        answer.finish = choice?.finish_reason ?? answer.finish;
        if (event.usage) answer.usage = {prompt: event.usage.prompt_tokens, cached: event.usage.prompt_tokens_details?.cached_tokens ?? 0, written: event.usage.completion_tokens};
        if (event.timings) answer.speed = {read: event.timings.prompt_per_second, write: event.timings.predicted_per_second};
        if (event.error) throw Error(`The model server failed: ${String(event.error.message).slice(0, 300)}`);
      }
      let failure = null;
      await send('/v1/chat/completions', {
        messages, ...(tools ? {tools, parallel_tool_calls: false} : {}), temperature, max_tokens: maxTokens, stream: true, stream_options: {include_usage: true}, cache_prompt: true,
      }, {signal, onData(part) {
        const lines = (rest + part).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:') || failure) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') done = true;
          else try { take(JSON.parse(data)); } catch (error) { failure = error; }
        }
      }});
      if (failure) throw failure;
      if (!done && answer.finish === null) throw Error('The model server stopped in the middle of an answer.');
      answer.calls = answer.calls.filter(Boolean);
      return answer;
    },
  };
}

/** The first tool call of an answer, or null. Open models sometimes write the call as text. */
export function readToolCall({calls, text = ''}) {
  let id = null, name, raw;
  if (calls.length > 0) ({id, name, arguments: raw} = calls[0]);
  else {
    const written = /<tool_call>\s*(\{[\s\S]*?\})\s*(?:<\/tool_call>|$)/.exec(text) ?? /```(?:json|tool_call)?\s*(\{[\s\S]*?\})\s*```/.exec(text) ?? /^\s*(\{"name"[\s\S]*\})\s*$/.exec(text);
    if (!written) return null;
    try {
      const parsed = JSON.parse(written[1]);
      if (typeof parsed.name !== 'string') return null;
      name = parsed.name;
      raw = parsed.arguments ?? parsed.parameters ?? {};
    } catch { return null; }
  }
  let args = raw;
  if (typeof raw === 'string') {
    try { args = raw.trim() === '' ? {} : JSON.parse(raw); } catch {
      return {id, name, error: 'The arguments are not complete JSON. Send the call again, with a shorter text if it was long.'};
    }
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return {id, name, error: 'The arguments must be one JSON object.'};
  return {id, name, args};
}
