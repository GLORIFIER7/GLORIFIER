import type { AIProviderId } from './types';

/**
 * Provider-neutral completion contract. Only `complete` proves the model finished its
 * answer normally. `incomplete` means the provider reported a termination other than a
 * normal stop (for example an output-token limit); its text is usable partial content,
 * never a finished result. `unknown` means the provider reported no recognized reason.
 */
export type AICompletionStatus = 'complete' | 'incomplete' | 'unknown';

export type AICompletionReason =
  | 'stop'
  | 'max_output_tokens'
  | 'context_window'
  | 'content_filter'
  | 'tool_use'
  | 'continuation_required'
  | 'other'
  | 'unreported';

export interface AICompletion {
  status: AICompletionStatus;
  reason: AICompletionReason;
  /** The provider's own termination value, sanitized and bounded; null when none was reported. */
  providerReason: string | null;
}

/** Keep upstream termination values safe for logs, traces and stored evidence. */
const sanitizeProviderReason = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 64).replace(/[^A-Za-z0-9_.-]/g, '_');
};

const classify = (
  raw: string | null,
  table: Record<string, [AICompletionStatus, AICompletionReason]>,
): AICompletion => {
  if (raw === null) return { status: 'unknown', reason: 'unreported', providerReason: null };
  const known = Object.prototype.hasOwnProperty.call(table, raw) ? table[raw] : undefined;
  if (!known) return { status: 'unknown', reason: 'other', providerReason: raw };
  return { status: known[0], reason: known[1], providerReason: raw };
};

// A tool-call stop is classified incomplete on purpose: GLORIFIER adapters send no tool
// definitions and AIResponse carries no tool-call payload, so such a turn has no usable final
// text, and a requested tool call must never reach autonomous execution through this path.
const OPENAI_FINISH_REASONS: Record<string, [AICompletionStatus, AICompletionReason]> = {
  stop: ['complete', 'stop'],
  length: ['incomplete', 'max_output_tokens'],
  content_filter: ['incomplete', 'content_filter'],
  tool_calls: ['incomplete', 'tool_use'],
  function_call: ['incomplete', 'tool_use'],
};

const ANTHROPIC_STOP_REASONS: Record<string, [AICompletionStatus, AICompletionReason]> = {
  end_turn: ['complete', 'stop'],
  stop_sequence: ['complete', 'stop'],
  max_tokens: ['incomplete', 'max_output_tokens'],
  model_context_window_exceeded: ['incomplete', 'context_window'],
  tool_use: ['incomplete', 'tool_use'],
  pause_turn: ['incomplete', 'continuation_required'],
  refusal: ['incomplete', 'content_filter'],
};

const GEMINI_FINISH_REASONS: Record<string, [AICompletionStatus, AICompletionReason]> = {
  STOP: ['complete', 'stop'],
  MAX_TOKENS: ['incomplete', 'max_output_tokens'],
  SAFETY: ['incomplete', 'content_filter'],
  RECITATION: ['incomplete', 'content_filter'],
  BLOCKLIST: ['incomplete', 'content_filter'],
  PROHIBITED_CONTENT: ['incomplete', 'content_filter'],
  SPII: ['incomplete', 'content_filter'],
  IMAGE_SAFETY: ['incomplete', 'content_filter'],
  IMAGE_PROHIBITED_CONTENT: ['incomplete', 'content_filter'],
  IMAGE_RECITATION: ['incomplete', 'content_filter'],
  MALFORMED_FUNCTION_CALL: ['incomplete', 'tool_use'],
  UNEXPECTED_TOOL_CALL: ['incomplete', 'tool_use'],
  TOO_MANY_TOOL_CALLS: ['incomplete', 'tool_use'],
  CONTINUATION: ['incomplete', 'continuation_required'],
  LANGUAGE: ['incomplete', 'other'],
  OTHER: ['incomplete', 'other'],
  FINISH_REASON_UNSPECIFIED: ['unknown', 'unreported'],
};

/** OpenAI-compatible chat completions `choices[0].finish_reason`. */
export const normalizeOpenAIFinishReason = (value: unknown): AICompletion =>
  classify(sanitizeProviderReason(value), OPENAI_FINISH_REASONS);

/** Anthropic Messages `stop_reason`. */
export const normalizeAnthropicStopReason = (value: unknown): AICompletion =>
  classify(sanitizeProviderReason(value), ANTHROPIC_STOP_REASONS);

/** Gemini `candidates[0].finishReason`; a continuation token without a reason still needs continuation. */
export const normalizeGeminiFinishReason = (value: unknown, continuationToken?: unknown): AICompletion => {
  const raw = sanitizeProviderReason(value);
  if (raw === null && typeof continuationToken === 'string' && continuationToken) {
    return { status: 'incomplete', reason: 'continuation_required', providerReason: null };
  }
  return classify(raw, GEMINI_FINISH_REASONS);
};

const REASON_TEXT: Record<AICompletionReason, string> = {
  stop: 'normal stop',
  max_output_tokens: 'output token limit reached',
  context_window: 'context window exceeded',
  content_filter: 'stopped by a content filter',
  tool_use: 'stopped for a tool call',
  continuation_required: 'requiring continuation',
  other: 'unrecognized termination',
  unreported: 'no termination reason reported',
};

export const describeCompletion = (completion: AICompletion): string =>
  `${REASON_TEXT[completion.reason]}${completion.providerReason ? ` [${completion.providerReason}]` : ''}`;

/** Bounded, credential-free evidence for traces, task records and telemetry. */
export const completionEvidence = (completion?: AICompletion) => ({
  completionStatus: (completion?.status ?? 'unknown') as AICompletionStatus,
  completionReason: (completion?.reason ?? 'unreported') as AICompletionReason,
  providerFinishReason: completion?.providerReason ?? null,
});

/**
 * Raised instead of returning a response that is not proven complete. The partial text is
 * preserved on the error so callers can show or store it, but it can never be mistaken
 * for a finished answer. No caller may retry or re-dispatch inference because of it.
 */
export class IncompleteProviderResponseError extends Error {
  readonly provider: AIProviderId;
  readonly model: string;
  readonly completion: AICompletion;
  readonly partialText: string;
  readonly requestId?: string;
  readonly usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };

  constructor(input: {
    provider: AIProviderId;
    model: string;
    completion: AICompletion;
    partialText: string;
    requestId?: string;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
    use?: string;
  }) {
    const subject = input.completion.status === 'incomplete' ? 'an incomplete response' : 'a response not proven complete';
    super(`${input.provider} returned ${subject} (${describeCompletion(input.completion)})`
      + `${input.use ? `; rejected for ${input.use}` : ''}; partial output was preserved and not treated as complete.`);
    this.name = 'IncompleteProviderResponseError';
    this.provider = input.provider;
    this.model = input.model;
    this.completion = input.completion;
    this.partialText = input.partialText;
    if (input.requestId !== undefined) this.requestId = input.requestId;
    if (input.usage !== undefined) this.usage = input.usage;
  }
}

export const isIncompleteProviderResponseError = (error: unknown): error is IncompleteProviderResponseError =>
  error instanceof IncompleteProviderResponseError;

/**
 * Autonomous execution (structured plans, tool-call payloads, task results acted on without
 * a human) requires positive proof of completion: incomplete and unknown are both rejected.
 */
export function assertCompleteForAutonomousExecution(
  response: { provider: AIProviderId; model: string; text: string; completion?: AICompletion; requestId?: string },
  use: string,
): void {
  const completion = response.completion ?? { status: 'unknown', reason: 'unreported', providerReason: null };
  if (completion.status === 'complete') return;
  throw new IncompleteProviderResponseError({
    provider: response.provider,
    model: response.model,
    completion,
    partialText: response.text,
    ...(response.requestId !== undefined ? { requestId: response.requestId } : {}),
    use,
  });
}
