import { normalizeOpenAIFinishReason } from '../completion.ts';
import { parseProviderEndpoint } from '../provider-endpoint.ts';
import type { AIProvider, AIRequest, AIResponse } from '../types.ts';

// Direct Chat Completions only. No Token Plan, alternate origins or model aliases.
export const MIMO_BASE = 'https://api.xiaomimimo.com/v1';
const chatUrl = parseProviderEndpoint(`${MIMO_BASE}/chat/completions`).href;
const models = new Set(['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed']);

// Inventory only. Never inspect credentials or allow an environment flag to grant access.
// A live transport requires separate review, entitlement and per-mission admission.
export const mimoProvider = Object.freeze({
  id: 'mimo',
  name: 'Xiaomi MiMo',
  status: () => 'unavailable' as const,
  models: (): string[] => [],
  generate(_request: AIRequest): Promise<AIResponse> {
    return Promise.reject(new Error('mimo_zero_cost_unverified'));
  },
} satisfies AIProvider);

const requireValid: (condition: unknown) => asserts condition = condition => {
  if (!condition) throw new Error('mimo_invalid_contract');
};

const record = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);
const positiveCount = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x > 0;

const boundedTextMessages = (messages: AIRequest['messages']) => {
  requireValid(Array.isArray(messages) && messages.length > 0 && messages.length <= 128);
  const textMessages: { role: string; content: string }[] = [];
  let chars = 0;
  for (const message of messages) {
    requireValid(message && typeof message === 'object');
    const { role, content } = message;
    requireValid(role === 'system' || role === 'user' || role === 'assistant');
    requireValid(typeof content === 'string' && content.length <= 65536 && content.trim());
    chars += content.length;
    requireValid(chars <= 65536);
    textMessages.push({ role, content });
  }
  return textMessages;
};

const decodeChoice = (choices: unknown) => {
  requireValid(Array.isArray(choices) && choices.length === 1);
  const choice: unknown = choices[0];
  requireValid(record(choice) && choice.index === 0 && choice.finish_reason === 'stop');
  const message = choice.message;
  requireValid(record(message) && message.role === 'assistant' && message.tool_calls == null &&
    message.function_call == null && message.refusal == null);
  requireValid(typeof message.content === 'string' && message.content.trim());
  return { text: message.content, completion: normalizeOpenAIFinishReason(choice.finish_reason) };
};

const decodeUsage = (usage: unknown, maxTokens: number) => {
  requireValid(record(usage));
  const { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: totalTokens } = usage;
  requireValid(positiveCount(inputTokens) && positiveCount(outputTokens) && positiveCount(totalTokens));
  requireValid(outputTokens <= maxTokens && totalTokens === inputTokens + outputTokens);
  return { inputTokens, outputTokens, totalTokens };
};

const parseCompletion = (raw: string) => {
  requireValid(typeof raw === 'string' && raw.length <= 1048576);
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error('mimo_invalid_json'); }
  requireValid(record(data) && data.object === 'chat.completion' && data.error == null);
  return data;
};

/** Pure wire contract. The secret reference is metadata only. No key resolution or I/O. */
export const prepareMiMoChat = (request: AIRequest) => {
  const { model, maxTokens, temperature, signal, messages } = request;
  if (signal?.aborted) throw new Error('mimo_aborted');
  requireValid(typeof model === 'string' && models.has(model));
  requireValid(positiveCount(maxTokens) && maxTokens <= 131072);
  requireValid(temperature === undefined ||
    (Number.isFinite(temperature) && temperature >= 0 && temperature <= 1.5));
  const textMessages = boundedTextMessages(messages);

  return Object.freeze({
    url: chatUrl, method: 'POST', redirect: 'error', signal,
    headers: Object.freeze({ 'Content-Type': 'application/json' }),
    auth: Object.freeze({ header: 'api-key', secretRef: 'MIMO_API_KEY' }),
    body: JSON.stringify({
      model, messages: textMessages, stream: false, thinking: { type: 'disabled' },
      max_completion_tokens: maxTokens, ...(temperature === undefined ? {} : { temperature }),
    }),
    // Bind the decoder to the exact request snapshot. Never reflect an HTTP or parser error body.
    decode(status: number, raw: string): AIResponse {
      if (signal?.aborted) throw new Error('mimo_aborted');
      if (status !== 200) throw new Error('mimo_http_failure');
      const { model: servedModel, id, choices, usage } = parseCompletion(raw);
      requireValid(servedModel === model);
      requireValid(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
      return {
        provider: mimoProvider.id, model, servedModel, requestId: id,
        ...decodeChoice(choices), usage: decodeUsage(usage, maxTokens),
      };
    },
  });
};
