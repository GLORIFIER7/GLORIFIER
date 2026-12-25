import { GoogleGenAI, type Content } from '@google/genai';
import type { AIMessage, AIProvider, AIRequest, AIResponse } from '../types';
import { IncompleteProviderResponseError, normalizeGeminiFinishReason, reportedServedModel } from '../completion';

/** Return only the explicitly requested or configured model; never auto-substitute. */
export function resolveGeminiModelCandidates(requestedModel?: string, configuredModel?: string): string[] {
  const requested = requestedModel?.trim();
  const configured = configuredModel?.trim();
  const selectedConfigured = configured && configured.toLowerCase() !== 'auto'
    ? configured
    : undefined;
  const selected = requested && requested.toLowerCase() !== 'auto'
    ? requested
    : selectedConfigured;
  const normalized = reportedServedModel(selected);
  return normalized === undefined ? [] : [normalized];
}

const nonNegativeCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * Gemini bills thinking tokens as output but reports them apart from candidate tokens.
 * Either part may be absent; undefined only when neither is reported.
 */
export function billableGeminiOutputTokens(candidatesTokenCount: unknown, thoughtsTokenCount: unknown): number | undefined {
  const candidates = nonNegativeCount(candidatesTokenCount);
  const thoughts = nonNegativeCount(thoughtsTokenCount);
  if (candidates === undefined && thoughts === undefined) return undefined;
  return (candidates ?? 0) + (thoughts ?? 0);
}

/** Final user turn added when a conversation ends with a model reply. */
export const GEMINI_RESPONSE_REQUEST_TURN = 'Respond to the conversation above.';
/** User turn added when no non-blank conversation message was supplied. */
export const GEMINI_EMPTY_REQUEST_TURN = 'Follow the system instructions.';

/**
 * Send each message as its own role-tagged turn. Flattening the conversation into one
 * "USER: ... ASSISTANT: ..." string let message text forge another role's turn.
 * Consecutive messages with the same role share one turn, as separate parts.
 * Blank messages are skipped, and the request always ends with a non-empty user turn:
 * models without prefill support reject a final model turn, and an empty request gives
 * the model nothing to answer.
 */
export function toGeminiPrompt(messages: AIMessage[]): { systemInstruction?: string; contents: Content[] } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents: Content[] = [];
  for (const message of messages) {
    if (message.role === 'system' || !message.content.trim()) continue;
    const role = message.role === 'assistant' ? 'model' : 'user';
    const previous = contents[contents.length - 1];
    if (previous?.role === role) previous.parts?.push({ text: message.content });
    else contents.push({ role, parts: [{ text: message.content }] });
  }

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: GEMINI_EMPTY_REQUEST_TURN }] });
  } else if (contents[contents.length - 1].role !== 'user') {
    contents.push({ role: 'user', parts: [{ text: GEMINI_RESPONSE_REQUEST_TURN }] });
  }

  return {
    systemInstruction: system || undefined,
    contents,
  };
}

export class GeminiProvider implements AIProvider {
  id = 'gemini' as const;
  name = 'Google Gemini';

  private credentialClient: { apiKey: string; client: GoogleGenAI } | null = null;

  private getClient() {
    const apiKey = process.env.GEMINI_API_KEY;
    if (this.credentialClient?.apiKey !== apiKey) {
      this.credentialClient = null;
      if (apiKey) this.credentialClient = { apiKey, client: new GoogleGenAI({ apiKey }) };
    }
    return this.credentialClient?.client ?? null;
  }

  status() {
    return process.env.GEMINI_API_KEY && this.models().length > 0 ? 'connected' as const : 'disconnected' as const;
  }

  models() {
    return resolveGeminiModelCandidates(undefined, process.env.GEMINI_MODEL);
  }

  async generate(request: AIRequest): Promise<AIResponse> {
    const [model] = resolveGeminiModelCandidates(request.model, process.env.GEMINI_MODEL);
    if (!model) throw new Error('Gemini model is not configured. Set an explicit GEMINI_MODEL; no default model is selected.');
    const client = this.getClient();
    if (!client) throw new Error('Gemini is not configured. Set GEMINI_API_KEY.');

    const prompt = toGeminiPrompt(request.messages);
    try {
      // One governed invocation owns one upstream dispatch. In particular, a
      // retry or SDK continuation can consume quota after an ambiguous result.
      const response = await client.models.generateContent({
        model,
        contents: prompt.contents,
        config: {
          automaticContinuation: false,
          httpOptions: {
            retryOptions: { attempts: 1 },
            fetch: (input, init) => globalThis.fetch(input, { ...init, redirect: 'error' }),
          },
          ...(request.signal ? { abortSignal: request.signal } : {}),
          systemInstruction: prompt.systemInstruction,
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.maxTokens === undefined ? {} : { maxOutputTokens: request.maxTokens }),
        },
      });
      const candidate = response.candidates?.[0];
      // Google can serve a different model than requested; keep its report as evidence only.
      const servedModel = reportedServedModel(response.modelVersion);
      const completion = normalizeGeminiFinishReason(candidate?.finishReason, candidate?.continuationToken);
      const text = response.text || '';
      const usage = response.usageMetadata ? {
        inputTokens: response.usageMetadata.promptTokenCount,
        // Thinking tokens are billed as output alongside the visible candidate tokens.
        outputTokens: billableGeminiOutputTokens(
          response.usageMetadata.candidatesTokenCount,
          response.usageMetadata.thoughtsTokenCount,
        ),
        totalTokens: response.usageMetadata.totalTokenCount,
      } : undefined;
      if (completion.status === 'incomplete') {
        // Never follow a continuation or re-dispatch: keep the partial text as evidence only.
        throw new IncompleteProviderResponseError({
          provider: this.id,
          model,
          ...(servedModel ? { servedModel } : {}),
          completion,
          partialText: text,
          ...(response.responseId ? { requestId: response.responseId } : {}),
          ...(usage ? { usage } : {}),
        });
      }
      return { provider: this.id, model, ...(servedModel ? { servedModel } : {}), text, completion, ...(response.responseId ? { requestId: response.responseId } : {}), ...(usage ? { usage } : {}) };
    } catch (error) {
      if (error instanceof IncompleteProviderResponseError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const quotaStatus = typeof error === 'object' && error !== null
        && (('status' in error && error.status === 429) || ('code' in error && error.code === 429));
      if (quotaStatus || /quota|resource_exhausted|rate.?limit/i.test(message)) {
        throw Object.assign(new Error(`Gemini unavailable: quota exhausted or rate limited (429). ${message}`), {
          providerAvailability: 'unavailable',
          unavailableReason: 'quota_exhausted',
        });
      }
      throw error;
    }
  }
}
