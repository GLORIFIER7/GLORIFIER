import { stripTrailingSlashes } from '../../linear-string.js';
import { ollamaOpenAIUrl } from '../ollama-endpoint';
import { parseProviderEndpoint } from '../provider-endpoint';
import type { AIProvider, AIRequest, AIResponse } from '../types';
import { IncompleteProviderResponseError, normalizeOpenAIFinishReason, reportedServedModel } from '../completion';

export interface OpenAICompatibleConfig {
  id: string;
  name: string;
  apiKeyEnv: string;
  baseUrlEnv: string;
  modelEnv: string;
  defaultBaseUrl?: string;
  defaultModel?: string;
}

const tokenCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** Map OpenAI-compatible wire usage (`prompt_tokens`, ...) to the provider-neutral shape. */
function normalizeOpenAIUsage(usage: unknown): AIResponse['usage'] | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const wire = usage as Record<string, unknown>;
  return {
    inputTokens: tokenCount(wire.prompt_tokens ?? wire.inputTokens),
    outputTokens: tokenCount(wire.completion_tokens ?? wire.outputTokens),
    totalTokens: tokenCount(wire.total_tokens ?? wire.totalTokens),
  };
}

export class OpenAICompatibleProvider implements AIProvider {
  id: string;
  name: string;

  private config: OpenAICompatibleConfig;

  constructor(config: OpenAICompatibleConfig) {
    this.id = config.id;
    this.name = config.name;
    this.config = config;
  }

  private get apiKey() {
    return process.env[this.config.apiKeyEnv]?.trim();
  }

  private get baseUrl() {
    return process.env[this.config.baseUrlEnv]?.trim() || this.config.defaultBaseUrl;
  }

  endpointUrl(): string | null {
    const configured = this.baseUrl;
    if (!configured) return null;
    try { return stripTrailingSlashes(parseProviderEndpoint(configured).toString()); }
    catch { return null; }
  }

  private get defaultModel() {
    return process.env[this.config.modelEnv] || this.config.defaultModel;
  }

  status() {
    return this.apiKey && this.endpointUrl() ? 'connected' as const : 'disconnected' as const;
  }

  models() {
    return this.defaultModel ? [this.defaultModel] : [];
  }

  async generate(request: AIRequest): Promise<AIResponse> {
    const apiKey = this.apiKey;
    if (!apiKey) throw new Error(`${this.name} is not configured: missing ${this.config.apiKeyEnv}.`);
    const baseUrl = this.endpointUrl();
    if (!baseUrl) throw new Error(`${this.name} is not configured: missing or invalid ${this.config.baseUrlEnv}.`);

    const model = request.model || this.defaultModel;
    if (!model) throw new Error(`${this.name} model is not configured: missing ${this.config.modelEnv}.`);

    const cleanBaseUrl = this.id === 'ollama' ? ollamaOpenAIUrl(baseUrl) : baseUrl;
    const response = await fetch(`${cleanBaseUrl}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: request.signal,
      body: JSON.stringify({
        model,
        messages: request.messages,
        // OpenRouter must not perform hidden provider/model fallback. GLORIFIER
        // owns fallback decisions and records each attempted provider itself.
        ...(this.id === 'openrouter' ? { provider: { allow_fallbacks: false } } : {}),
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
      }),
    });

    if (!response.ok) {
      const details = await response.text();
      throw new Error(`${this.name} request failed (${response.status}): ${details.slice(0, 500)}`);
    }

    const data = await response.json() as any;
    const choice = data.choices?.[0];
    const text = choice?.message?.content || '';
    const completion = normalizeOpenAIFinishReason(choice?.finish_reason);
    const usage = normalizeOpenAIUsage(data.usage);
    // The response names the model that served it (often a dated snapshot); evidence only.
    const servedModel = reportedServedModel(data.model);
    if (completion.status === 'incomplete') {
      throw new IncompleteProviderResponseError({ provider: this.id, model, ...(servedModel ? { servedModel } : {}), completion, partialText: text, requestId: data.id, ...(usage ? { usage } : {}) });
    }
    return {
      provider: this.id,
      model,
      ...(servedModel ? { servedModel } : {}),
      text,
      requestId: data.id,
      ...(usage ? { usage } : {}),
      completion,
    };
  }
}
