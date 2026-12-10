import type { AICompletion } from './completion';

export type AIProviderId = 'openai' | 'gemini' | 'meta' | string;
export type AIProviderStatus = 'connected' | 'disconnected' | 'error' | 'unavailable';

export interface AIMessage { role: 'system' | 'user' | 'assistant'; content: string; }
export interface AIRequest { messages: AIMessage[]; model?: string; temperature?: number; maxTokens?: number; signal?: AbortSignal; disableRetries?: boolean; }

export interface ResponseEvaluation { score: number; passed: boolean; reasons: string[]; }

export interface AIResponse {
  provider: AIProviderId;
  /** The requested model. Routing and selection checks compare against this. */
  model: string;
  /**
   * The model identifier the provider reported for this response, when it reported one.
   * Absent means unreported: evidence must not copy the requested model into its place.
   */
  servedModel?: string;
  text: string;
  requestId?: string;
  latencyMs?: number;
  evaluation?: ResponseEvaluation;
  availability?: 'available' | 'unavailable';
  unavailableReason?: 'quota_exhausted' | 'rate_limited' | 'provider_error' | 'not_configured';
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; };
  /** How the provider ended generation; only `complete` proves a finished answer. */
  completion?: AICompletion;
}

export interface AIProvider {
  id: AIProviderId; name: string; status(): AIProviderStatus; models(): string[];
  generate(request: AIRequest): Promise<AIResponse>;
}
export interface ProviderRegistryEntry { id: AIProviderId; name: string; status: AIProviderStatus; models: string[]; }
