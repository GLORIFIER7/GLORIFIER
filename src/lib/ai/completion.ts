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
  | 'provider_error'
  | 'other'
  | 'unreported';

export interface AICompletion {
  status: AICompletionStatus;
  reason: AICompletionReason;
  /** The provider's own termination value, sanitized and bounded; null when none was reported. */
  providerReason: string | null;
}

/** Keep upstream termination values safe for logs, traces and stored evidence. */
const sanitizeProviderReason = (value: string): string => value.slice(0, 64).replace(/[^A-Za-z0-9_.-]/g, '_');

/** The provider's reported value, trimmed; null when it reported none. */
const reportedValue = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

// Match the provider's exact value; sanitize only the copy kept as evidence, so a lossy
// rewrite (for example "end turn" -> "end_turn") can never turn into a recognized stop.
const classify = (
  value: unknown,
  table: Record<string, [AICompletionStatus, AICompletionReason]>,
): AICompletion => {
  const raw = reportedValue(value);
  if (raw === null) return { status: 'unknown', reason: 'unreported', providerReason: null };
  const providerReason = sanitizeProviderReason(raw);
  const known = Object.prototype.hasOwnProperty.call(table, raw) ? table[raw] : undefined;
  if (!known) return { status: 'unknown', reason: 'other', providerReason };
  return { status: known[0], reason: known[1], providerReason };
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
  // OpenRouter reports generation interrupted by an upstream error.
  error: ['incomplete', 'provider_error'],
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
  classify(value, OPENAI_FINISH_REASONS);

/** Anthropic Messages `stop_reason`. */
export const normalizeAnthropicStopReason = (value: unknown): AICompletion =>
  classify(value, ANTHROPIC_STOP_REASONS);

/**
 * Gemini `candidates[0].finishReason`. An explicit content filter takes precedence over
 * continuation metadata. A continuation token otherwise prevents normal completion and is never kept as evidence.
 */
export const normalizeGeminiFinishReason = (value: unknown, continuationToken?: unknown): AICompletion => {
  const completion = classify(value, GEMINI_FINISH_REASONS);
  if (completion.reason === 'content_filter') return completion;
  if (typeof continuationToken === 'string' && continuationToken) {
    return { ...completion, status: 'incomplete', reason: 'continuation_required' };
  }
  return completion;
};

const REASON_TEXT: Record<AICompletionReason, string> = {
  stop: 'normal stop',
  max_output_tokens: 'output token limit reached',
  context_window: 'context window exceeded',
  content_filter: 'stopped by a content filter',
  tool_use: 'stopped for a tool call',
  continuation_required: 'requiring continuation',
  provider_error: 'interrupted by a provider error',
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
 * Per-provider diagnostics for an execution that returned. Completion evidence is reported
 * whenever it is available, so a confirmed normal stop and an unreported one stay distinct;
 * partial text appears only for incomplete executions. Execution status stays separate.
 */
export const executionCompletionDiagnostics = (execution: { executionStatus: string; partialText?: string; completion?: AICompletion }) => ({
  executionStatus: execution.executionStatus,
  ...(execution.executionStatus === 'incomplete' ? { partialText: execution.partialText ?? '' } : {}),
  ...(execution.completion || execution.executionStatus === 'incomplete' ? completionEvidence(execution.completion) : {}),
});

const COMPLETION_STATUSES: readonly AICompletionStatus[] = ['complete', 'incomplete', 'unknown'];
const COMPLETION_REASONS: readonly AICompletionReason[] = [
  'stop', 'max_output_tokens', 'context_window', 'content_filter', 'tool_use',
  'continuation_required', 'provider_error', 'other', 'unreported',
];

/** Read completion evidence back from a task record; anything malformed yields undefined. */
export const completionFromEvidence = (value: unknown): AICompletion | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { completionStatus?: unknown; completionReason?: unknown; providerFinishReason?: unknown };
  const status = COMPLETION_STATUSES.find((entry) => entry === record.completionStatus);
  const reason = COMPLETION_REASONS.find((entry) => entry === record.completionReason);
  if (!status || !reason) return undefined;
  const providerReason = typeof record.providerFinishReason === 'string'
    ? sanitizeProviderReason(record.providerFinishReason)
    : null;
  return { status, reason, providerReason };
};

const MAX_SERVED_MODEL_LENGTH = 512;
// Control characters (including NUL, which PostgreSQL JSONB rejects) and lone UTF-16 surrogates.
const UNSTORABLE_MODEL_TEXT = /[\u0000-\u001f\u007f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * A provider-reported model identifier, or undefined when none was reported. Only a non-blank
 * string counts, kept whole: a value too long or malformed to store safely as evidence is
 * treated as unreported, never truncated. The requested model is never substituted for it.
 */
export const reportedServedModel = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SERVED_MODEL_LENGTH || UNSTORABLE_MODEL_TEXT.test(trimmed)) return undefined;
  return trimmed;
};

export type ServedModelVerification = 'matches' | 'differs' | 'unreported';

const comparableModelId = (value: string): string => value.trim().replace(/^models\//, '');

/**
 * Execution evidence for which model actually served a response. `matches` and `differs`
 * compare the provider's report with the requested model id exactly, ignoring only Gemini's
 * `models/` resource prefix; `unreported` means the provider gave no identifier, so which
 * model ran is not verified. Pass the bare id sent on the wire, never a `provider:model` or
 * `provider/model` display label: a colon or slash is part of a model id.
 */
export function servedModelEvidence(requestedModel: unknown, servedModel: unknown): {
  servedModel: string | null;
  servedModelVerification: ServedModelVerification;
} {
  const served = reportedServedModel(servedModel);
  if (!served) return { servedModel: null, servedModelVerification: 'unreported' };
  const requested = reportedServedModel(requestedModel);
  const matches = requested !== undefined && comparableModelId(requested) === comparableModelId(served);
  return { servedModel: served, servedModelVerification: matches ? 'matches' : 'differs' };
}

/**
 * The same evidence as a short label for people. The requested model stands alone only when the
 * provider confirmed it, so it is never passed off as the model that answered.
 * Neither identifier is printed when it cannot safely be stored as evidence.
 */
export const describeServedModel = (requestedModel: unknown, reported: unknown): string => {
  const requested = reportedServedModel(requestedModel);
  const { servedModel, servedModelVerification } = servedModelEvidence(requested, reported);
  if (requested === undefined) {
    return servedModel ? `${servedModel}, requested model unavailable` : 'requested model unavailable, served model not reported';
  }
  if (servedModelVerification === 'matches') return requested;
  return servedModel ? `${servedModel}, requested ${requested}` : `${requested} requested, served model not reported`;
};

/**
 * Raised instead of returning a response that is not proven complete. The partial text is
 * preserved on the error so callers can show or store it, but it can never be mistaken
 * for a finished answer. No caller may retry or re-dispatch inference because of it.
 */
export class IncompleteProviderResponseError extends Error {
  readonly provider: AIProviderId;
  readonly model: string;
  /** The model the provider reported for this response; absent when unreported. */
  readonly servedModel?: string;
  readonly completion: AICompletion;
  /**
   * Partial output; empty when a content filter or a governance recheck prevents release.
   * Non-enumerable, so logging or serializing the error never prints provider output;
   * callers that deliberately preserve it read this property by name.
   */
  declare readonly partialText: string;
  /** True when filtered or governance-denied output is withheld instead of released. */
  readonly partialTextWithheld: boolean;
  readonly requestId?: string;
  readonly usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };

  constructor(input: {
    provider: AIProviderId;
    model: string;
    servedModel?: string;
    completion: AICompletion;
    partialText: string;
    requestId?: string;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
    use?: string;
    withholdPartialText?: boolean;
  }) {
    const subject = input.completion.status === 'incomplete' ? 'an incomplete response' : 'a response not proven complete';
    const withheld = input.withholdPartialText === true
      || (input.completion.reason === 'content_filter' && input.partialText.length > 0);
    super(`${input.provider} returned ${subject} (${describeCompletion(input.completion)})`
      + `${input.use ? `; rejected for ${input.use}` : ''}; partial output was ${withheld ? 'withheld' : 'preserved'} and not treated as complete.`);
    this.name = 'IncompleteProviderResponseError';
    this.provider = input.provider;
    this.model = input.model;
    this.completion = input.completion;
    // Filtered or governance-denied text never becomes released partial output.
    this.partialTextWithheld = withheld;
    Object.defineProperty(this, 'partialText', {
      value: withheld || input.completion.reason === 'content_filter' ? '' : input.partialText,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    const servedModel = reportedServedModel(input.servedModel);
    if (servedModel !== undefined) this.servedModel = servedModel;
    if (input.requestId !== undefined) this.requestId = input.requestId;
    if (input.usage !== undefined) this.usage = input.usage;
  }
}

export const isIncompleteProviderResponseError = (error: unknown): error is IncompleteProviderResponseError =>
  error instanceof IncompleteProviderResponseError;

/**
 * Metadata-only record that a provider response was rejected as not proven complete. It
 * carries the termination evidence but never the provider output, so it can travel through
 * aggregate errors, task failures and logs without leaking partial text.
 */
export class ProviderCompletionRejectedError extends Error {
  readonly completion: AICompletion;

  constructor(message: string, completion: AICompletion) {
    super(message);
    this.name = 'ProviderCompletionRejectedError';
    this.completion = { status: completion.status, reason: completion.reason, providerReason: completion.providerReason };
  }
}

/**
 * The completion evidence of a rejection carried directly or through a bounded `cause`
 * chain, whether as the original typed error or its metadata-only record. Inference already
 * ran for any such rejection, so callers must not replay it.
 */
export const findProviderCompletionRejection = (error: unknown): AICompletion | undefined => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (current instanceof IncompleteProviderResponseError || current instanceof ProviderCompletionRejectedError) {
      return current.completion;
    }
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined;
  }
  return undefined;
};

/**
 * Autonomous execution (structured plans, tool-call payloads, task results acted on without
 * a human) requires positive proof of completion: incomplete and unknown are both rejected.
 */
export function assertCompleteForAutonomousExecution(
  response: { provider: AIProviderId; model: string; servedModel?: string; text: string; completion?: AICompletion; requestId?: string },
  use: string,
): void {
  const completion = response.completion ?? { status: 'unknown', reason: 'unreported', providerReason: null };
  if (completion.status === 'complete') return;
  throw new IncompleteProviderResponseError({
    provider: response.provider,
    model: response.model,
    ...(response.servedModel !== undefined ? { servedModel: response.servedModel } : {}),
    completion,
    partialText: response.text,
    ...(response.requestId !== undefined ? { requestId: response.requestId } : {}),
    use,
  });
}

/** The provider may already have acted. Only reconciliation, never retry by default. */
export class AmbiguousProviderExecutionError extends Error {
  readonly code = 'ambiguous';

  constructor() {
    super('Provider execution outcome is unknown and requires reconciliation.');
    this.name = 'AmbiguousProviderExecutionError';
  }
}
