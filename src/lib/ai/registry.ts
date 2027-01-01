import { MIMO_BASE, mimoProvider } from './providers/mimo.ts';
import { GeminiProvider } from './providers/gemini';
import { AnthropicProvider } from './providers/anthropic';
import { OpenAICompatibleProvider } from './providers/openai-compatible';
import type { AIProvider, AIProviderId, ProviderRegistryEntry } from './types';
import { discoverGlobalProviders, getGlobalProviderDiscoverySnapshot, captureProviderInferenceVerification, type DiscoveredProvider } from './provider-discovery';
import { withLangSmithTrace } from '../observability/langsmith';
import { STANDING_GEMINI_MAX_OUTPUT_TOKENS, STANDING_GEMINI_MODEL, nextStandingGeminiSlot, standingGeminiMessages, standingGeminiTierProblem, takeStandingGeminiSlot, type StandingGeminiMission } from './standing-gemini';
import { readPublicRepairList } from './public-repair-list';
import { completionEvidence, describeCompletion, IncompleteProviderResponseError, isIncompleteProviderResponseError, type AICompletion } from './completion';

const compatibleProviders = [
  { id: 'openai', name: 'OpenAI', apiKeyEnv: 'OPENAI_API_KEY', baseUrlEnv: 'OPENAI_BASE_URL', modelEnv: 'OPENAI_MODEL', defaultBaseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o' },
  { id: 'meta', name: 'Meta Llama', apiKeyEnv: 'META_API_KEY', baseUrlEnv: 'META_BASE_URL', modelEnv: 'META_MODEL' },
  { id: 'xai', name: 'xAI', apiKeyEnv: 'XAI_API_KEY', baseUrlEnv: 'XAI_BASE_URL', modelEnv: 'XAI_MODEL', defaultBaseUrl: 'https://api.x.ai/v1', defaultModel: 'grok-4' },
  { id: 'mistral', name: 'Mistral AI', apiKeyEnv: 'MISTRAL_API_KEY', baseUrlEnv: 'MISTRAL_BASE_URL', modelEnv: 'MISTRAL_MODEL', defaultBaseUrl: 'https://api.mistral.ai/v1', defaultModel: 'mistral-large-latest' },
  { id: 'deepseek', name: 'DeepSeek', apiKeyEnv: 'DEEPSEEK_API_KEY', baseUrlEnv: 'DEEPSEEK_BASE_URL', modelEnv: 'DEEPSEEK_MODEL', defaultBaseUrl: 'https://api.deepseek.com/v1' },
  { id: 'qwen', name: 'Alibaba Qwen', apiKeyEnv: 'QWEN_API_KEY', baseUrlEnv: 'QWEN_BASE_URL', modelEnv: 'QWEN_MODEL' },
  { id: 'nvidia', name: 'NVIDIA NIM / Nemotron', apiKeyEnv: 'NVIDIA_API_KEY', baseUrlEnv: 'NVIDIA_BASE_URL', modelEnv: 'NVIDIA_MODEL', defaultBaseUrl: 'https://integrate.api.nvidia.com/v1', defaultModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b' },
  { id: 'groq', name: 'Groq', apiKeyEnv: 'GROQ_API_KEY', baseUrlEnv: 'GROQ_BASE_URL', modelEnv: 'GROQ_MODEL', defaultBaseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-4-scout' },
  { id: 'together', name: 'Together AI', apiKeyEnv: 'TOGETHER_API_KEY', baseUrlEnv: 'TOGETHER_BASE_URL', modelEnv: 'TOGETHER_MODEL' },
  { id: 'fireworks', name: 'Fireworks AI', apiKeyEnv: 'FIREWORKS_API_KEY', baseUrlEnv: 'FIREWORKS_BASE_URL', modelEnv: 'FIREWORKS_MODEL' },
  { id: 'openrouter', name: 'OpenRouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrlEnv: 'OPENROUTER_BASE_URL', modelEnv: 'OPENROUTER_MODEL', defaultBaseUrl: 'https://openrouter.ai/api/v1', defaultModel: 'openai/gpt-4o-mini' },
  { id: 'huggingface', name: 'Hugging Face Inference Providers', apiKeyEnv: 'HF_TOKEN', baseUrlEnv: 'HF_BASE_URL', modelEnv: 'HF_MODEL', defaultBaseUrl: 'https://router.huggingface.co/v1' },
  { id: 'llmsrelay', name: 'LLMsRelay', apiKeyEnv: 'LLMSRELAY_API_KEY', baseUrlEnv: 'LLMSRELAY_BASE_URL', modelEnv: 'LLMSRELAY_MODEL', defaultBaseUrl: 'https://api.llmsrelay.com/v1', defaultModel: 'claude-sonnet-4.6' },
  { id: 'ollama', name: 'Ollama', apiKeyEnv: 'OLLAMA_AUTH_TOKEN', baseUrlEnv: 'OLLAMA_BASE_URL', modelEnv: 'OLLAMA_MODEL' },
];

const providers: AIProvider[] = [
  new GeminiProvider(),
  new AnthropicProvider(),
  ...compatibleProviders.map((config) => new OpenAICompatibleProvider(config)),
  mimoProvider,
];

/**
 * Normalize the UI/API "auto" sentinel to an omitted model so providers use
 * their own configured defaults. Explicit model IDs remain exact and strict.
 */
export function getProviderEndpointUrl(providerId: string): string | null {
  if (providerId === mimoProvider.id) return MIMO_BASE;
  if (providerId === 'gemini') return 'https://generativelanguage.googleapis.com';
  if (providerId === 'anthropic') return 'https://api.anthropic.com';
  const provider = providers.find((entry) => entry.id === providerId);
  return provider instanceof OpenAICompatibleProvider ? provider.endpointUrl() : null;
}

export function normalizeRequestedModel(requestedModel?: string): string | undefined {
  const normalized = requestedModel?.trim();
  return !normalized || normalized.toLowerCase() === 'auto' ? undefined : normalized;
}

/**
 * With a discovery catalog, only the models it currently advertises may run.
 * Adapter configuration declares intent; it cannot override a catalog that no
 * longer lists that model. Without discovery, the static list is descriptive.
 */
export function isProviderModelEligible(
  provider: AIProvider,
  requestedModel?: string,
  discoveredModels?: readonly string[],
): boolean {
  if (provider.id === mimoProvider.id) return false;
  const model = normalizeRequestedModel(requestedModel);
  if (!model) return true;
  // Only Gemini catalog identifiers use this resource prefix. The same
  // spelling may denote a different model on any other provider.
  const canonicalModelId = (value: string) => provider.id === 'gemini' ? value.replace(/^models\//, '') : value;
  const canonicalRequestedModel = canonicalModelId(model);
  return (discoveredModels ?? provider.models())
    .some((advertised) => canonicalModelId(advertised) === canonicalRequestedModel);
}

export function filterRequiredProvider<T extends { id: string }>(
  candidates: readonly T[],
  requiredProvider?: string,
): T[] {
  return requiredProvider
    ? candidates.filter((candidate) => candidate.id === requiredProvider)
    : [...candidates];
}

const providerCooldownUntil = new Map<string, number>();
const providerLastFailure = new Map<string, string>();
const isProviderEligible = (provider: AIProvider, discovery: Map<string, DiscoveredProvider>, capability?: string): boolean => {
  const entry = discovery.get(provider.id);
  const explicitlyAuthorizedNvidia = provider.id === 'nvidia' && process.env.NVIDIA_AUTHORIZED === 'true';
  // A configured authorization flag is not enough: the latest read-only
  // discovery must be healthy, and the provider credential must be accepted.
  // NVIDIA is the sole exception because its model-list endpoint does not
  // authenticate inference; an explicit owner authorization permits the
  // actual requested inference to perform that separate credential check.
  return Boolean(entry
    && entry.availability === 'available'
    && (entry.authenticated || explicitlyAuthorizedNvidia)
    && (entry.authorization === 'configured' || explicitlyAuthorizedNvidia)
    && (!capability || entry.capabilities.includes(capability)));
};

/** Recheck the effective credential configuration and model at the dispatch boundary. */
export function isProviderReadyForInference(provider: AIProvider, model: string, capability?: string): boolean {
  if (provider.id === mimoProvider.id) return false;
  const discovery = new Map(getGlobalProviderDiscoverySnapshot().map(entry => [entry.id, entry]));
  return provider.status() === 'connected'
    && isProviderEligible(provider, discovery, capability)
    && isProviderModelEligible(provider, model, discovery.get(provider.id)?.models);
}

const parseRetryAfterMs = (error: unknown): number | null => {
  const message = error instanceof Error ? error.message : String(error);
  const match = message.match(/retry(?: after| in)?\s+(\d+(?:\.\d+)?)\s*s/i);
  if (!match) return null;
  return Math.min(Math.max(Number(match[1]) * 1000, 5_000), 15 * 60_000);
};

const getProviderAvailability = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null || !('providerAvailability' in error)) return undefined;
  const availability = error.providerAvailability;
  return typeof availability === 'string' ? availability : undefined;
};

const cooldownFor = (error: unknown): number => {
  const retryAfter = parseRetryAfterMs(error);
  if (retryAfter) return retryAfter;
  const message = error instanceof Error ? error.message : String(error);
  const rules: Array<[RegExp, number]> = [
    [/429|RESOURCE_EXHAUSTED|quota|rate.?limit/i, 60_000],
    [/402|insufficient_quota|credit_balance_exhausted|no credits/i, 15 * 60_000],
    [/503|UNAVAILABLE|overloaded|high demand/i, 30_000],
  ];
  return rules.find(([pattern]) => pattern.test(message))?.[1] ?? 10_000;
};

const isCoolingDown = (providerId: string): boolean => {
  const until = providerCooldownUntil.get(providerId) || 0;
  if (until <= Date.now()) {
    providerCooldownUntil.delete(providerId);
    return false;
  }
  return true;
};

export function getProviderCircuitStatus() {
  const now = Date.now();
  return providers.map((provider) => {
    const cooldownUntil = providerCooldownUntil.get(provider.id) || 0;
    return {
      id: provider.id,
      name: provider.name,
      configured: provider.status() === 'connected',
      circuit: cooldownUntil > now ? 'cooldown' : 'available',
      cooldownUntil: cooldownUntil > now ? new Date(cooldownUntil).toISOString() : null,
      lastFailure: providerLastFailure.get(provider.id) || null,
    };
  });
}

export function listProviders(): ProviderRegistryEntry[] {
  return providers.map((provider) => ({
    id: provider.id,
    name: provider.name,
    status: provider.status(),
    models: provider.models(),
  }));
}

export function getProvider(id: AIProviderId): AIProvider {
  const provider = providers.find((candidate) => candidate.id === id);
  if (!provider) throw new Error(`Unknown AI provider: ${id}`);
  return provider;
}

export function getConnectedProviders(): AIProvider[] {
  return providers.filter((provider) => provider.status() === 'connected');
}

export interface ProviderExecutionRequest {
  messages: import('./types').AIMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  preferredProvider?: AIProviderId;
  requiredProvider?: AIProviderId;
  capability?: string;
  policy?: Partial<ProviderExecutionPolicy>;
}

export type OrchestrationFallbackMode = 'governed-only';

export interface ProviderExecutionPolicy {
  fallbackMode: OrchestrationFallbackMode;
  allowImplicitSystemFallback: false;
  allowImplicitProviderFallback: false;
  allowImplicitModelFallback: false;
  refreshDiscoveryBeforeExhaustion: true;
  maxDiscoveryRefreshes: number;
  maxAttempts: number;
  /** @deprecated An unconfirmed dispatch is never retried, regardless of this value. */
  retryTransientFailures: boolean;
}

export const DEFAULT_PROVIDER_EXECUTION_POLICY: ProviderExecutionPolicy = {
  fallbackMode: 'governed-only',
  allowImplicitSystemFallback: false,
  allowImplicitProviderFallback: false,
  allowImplicitModelFallback: false,
  refreshDiscoveryBeforeExhaustion: true,
  maxDiscoveryRefreshes: 1,
  maxAttempts: 1,
  retryTransientFailures: false,
};

export type ProviderExecutionOutcome = 'not-dispatched' | 'unconfirmed' | 'incomplete' | 'completed';

export interface ProviderExecutionResult {
  executionOutcome: ProviderExecutionOutcome;
  /** Present only for a response that may be used as a finished answer. */
  response?: import('./types').AIResponse;
  /** Partial output of an incomplete response, kept as evidence; never a finished answer. */
  partialResponse?: import('./types').AIResponse;
  /** Provider-neutral termination evidence for the dispatched inference, when known. */
  completion?: AICompletion;
  provider: string;
  attemptedProviders: string[];
  errors: string[];
  providerStatuses: Record<string, 'connected' | 'unavailable' | 'error'>;
}

interface ProviderExecutionState {
  attemptedProviders: string[];
  errors: string[];
  providerStatuses: Record<string, 'connected' | 'unavailable' | 'error'>;
  attempts: number;
  incomplete?: IncompleteProviderResponseError;
}

const isDiscoveryUnavailable = (entry: DiscoveredProvider | undefined): boolean =>
  Boolean(entry && ['quota_exhausted', 'auth_failure', 'unreachable', 'unconfigured'].includes(entry.availability));

const recordProviderSkip = (
  provider: AIProvider,
  discovery: Map<string, DiscoveredProvider>,
  state: ProviderExecutionState,
): boolean => {
  const entry = discovery.get(provider.id);
  if (isDiscoveryUnavailable(entry)) {
    state.attemptedProviders.push(provider.id);
    state.providerStatuses[provider.id] = 'unavailable';
    state.errors.push(`${provider.id}: discovery=${entry?.availability}`);
    return true;
  }
  if (!isCoolingDown(provider.id)) return false;
  state.attemptedProviders.push(provider.id);
  state.providerStatuses[provider.id] = 'unavailable';
  state.errors.push(`${provider.id}: circuit cooldown active until ${providerCooldownUntil.get(provider.id)}`);
  return true;
};

const isRateLimitedError = (message: string, error: unknown): boolean =>
  /429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(message) || parseRetryAfterMs(error) !== null;

const isTransientProviderError = (message: string): boolean =>
  /408|425|500|502|503|504|timeout|temporar|overloaded|unavailable/i.test(message);

// Provider messages can contain arbitrary upstream data. Classify them locally
// without retaining raw bodies in circuit state, telemetry, or API results.
const handleProviderFailure = (provider: AIProvider, error: unknown, state: ProviderExecutionState): void => {
  const message = error instanceof Error ? error.message : String(error);
  const unavailable = getProviderAvailability(error) === 'unavailable';
  const diagnostic = isRateLimitedError(message, error) ? 'provider rate limit or quota reached'
    : isTransientProviderError(message) ? 'provider temporarily unavailable'
      : unavailable ? 'provider unavailable' : 'provider request failed';
  state.providerStatuses[provider.id] = unavailable ? 'unavailable' : 'error';
  state.errors.push(`${provider.id}: ${diagnostic}; execution outcome unconfirmed; not retried.`);
  providerCooldownUntil.set(provider.id, Date.now() + cooldownFor(error));
  providerLastFailure.set(provider.id, diagnostic);
};

const tryProvider = async (
  providers: AIProvider[],
  request: ProviderExecutionRequest,
  policy: ProviderExecutionPolicy,
  discovery: Map<string, DiscoveredProvider>,
  state: ProviderExecutionState,
): Promise<import('./types').AIResponse | undefined> => {
  if (request.signal?.aborted || state.attempts !== 0 || policy.maxAttempts <= 0) return undefined;
  const eligible = providers.filter(provider => {
    if (!isProviderEligible(provider, discovery, request.capability)) return false;
    if (!isProviderModelEligible(provider, request.model, discovery.get(provider.id)?.models)) {
      state.providerStatuses[provider.id] = 'unavailable';
      state.errors.push(`${provider.id}: requested model is not advertised by this provider.`);
      return false;
    }
    return !recordProviderSkip(provider, discovery, state);
  });
  const provider = eligible.find(candidate => {
    const model = request.model ?? normalizeRequestedModel(candidate.models()[0]);
    return Boolean(model && isProviderReadyForInference(candidate, model, request.capability));
  });
  if (!provider) return undefined;
  const model = request.model ?? normalizeRequestedModel(provider.models()[0]);
  if (!model || request.signal?.aborted || !isProviderReadyForInference(provider, model, request.capability)) return undefined;

  return dispatchOnce(provider, model, request, state);
};

/** Enter the adapter exactly once and classify what came back. Callers select and authorize first. */
const dispatchOnce = async (
  provider: AIProvider,
  model: string,
  request: ProviderExecutionRequest,
  state: ProviderExecutionState,
): Promise<import('./types').AIResponse | undefined> => {
  const recordVerification = captureProviderInferenceVerification(provider.id);
  if (provider.id === 'nvidia' && !recordVerification) return undefined;

  state.attemptedProviders.push(provider.id);
  state.providerStatuses[provider.id] = 'connected';
  // Once the adapter is entered, lack of a usable response cannot prove it
  // never ran. Do not retry, refresh and redispatch, or select an alternative.
  state.attempts += 1;
  try {
    const response = await provider.generate({ ...request, model, disableRetries: true });
    if (request.signal?.aborted || !response.text?.trim() || response.provider !== provider.id || response.model !== model) {
      state.providerStatuses[provider.id] = 'error';
      state.errors.push(`${provider.id}: unusable response; execution outcome unconfirmed; not retried.`);
      return undefined;
    }
    if (recordVerification) await recordVerification(response.model, response.servedModel);
    providerCooldownUntil.delete(provider.id);
    providerLastFailure.delete(provider.id);
    return response;
  } catch (error) {
    if (isIncompleteProviderResponseError(error) && request.signal?.aborted) {
      // The caller cancelled; the provider still answered, so this is not an outage.
      state.errors.push(`${provider.id}: request cancelled after an incomplete response; not retried.`);
      return undefined;
    }
    if (isIncompleteProviderResponseError(error)) {
      // The provider answered but ended early. Keep the partial text as evidence, do not
      // cool the provider down, record no inference verification, and never re-dispatch.
      state.incomplete = error;
      state.errors.push(`${provider.id}: response incomplete (${describeCompletion(error.completion)}); partial output preserved; not retried.`);
      return undefined;
    }
    handleProviderFailure(provider, error, state);
    return undefined;
  }
};

const assertGovernedFallbackPolicy = (policy: ProviderExecutionPolicy): void => {
  const implicitFallback = policy.allowImplicitSystemFallback
    || policy.allowImplicitProviderFallback
    || policy.allowImplicitModelFallback;
  if (implicitFallback) {
    throw new Error('Implicit system/provider/model fallback is forbidden by GLORIFIER orchestration policy.');
  }
};

const buildExecutionResult = (
  provider: string,
  response: import('./types').AIResponse | undefined,
  state: ProviderExecutionState,
): ProviderExecutionResult => ({
  executionOutcome: response ? 'completed' : state.incomplete ? 'incomplete' : state.attempts > 0 ? 'unconfirmed' : 'not-dispatched',
  ...(response ? { response } : {}),
  ...(state.incomplete ? {
    partialResponse: {
      provider: state.incomplete.provider,
      model: state.incomplete.model,
      ...(state.incomplete.servedModel !== undefined ? { servedModel: state.incomplete.servedModel } : {}),
      text: state.incomplete.partialText,
      completion: state.incomplete.completion,
      ...(state.incomplete.requestId !== undefined ? { requestId: state.incomplete.requestId } : {}),
      ...(state.incomplete.usage !== undefined ? { usage: state.incomplete.usage } : {}),
    },
    completion: state.incomplete.completion,
  } : response?.completion ? { completion: response.completion } : {}),
  provider,
  attemptedProviders: state.attemptedProviders,
  errors: state.errors,
  providerStatuses: state.providerStatuses,
});

const resolveExecutionPolicy = (request: ProviderExecutionRequest): ProviderExecutionPolicy => ({
  ...DEFAULT_PROVIDER_EXECUTION_POLICY,
  ...(request.policy || {}),
});

const createProviderExecutionState = (): ProviderExecutionState => ({
  attemptedProviders: [],
  errors: [],
  providerStatuses: {},
  attempts: 0,
});

const TRACE_PROVIDER_IDS = new Set([
  'gemini', 'anthropic', mimoProvider.id, ...compatibleProviders.map((provider) => provider.id),
]);

const safeTraceProviderId = (value: string): string => TRACE_PROVIDER_IDS.has(value) ? value : 'unknown';

export const buildProviderRegistryTraceInputs = (request: ProviderExecutionRequest): Record<string, unknown> => ({
  messageCount: Array.isArray(request.messages) ? request.messages.length : 0,
  messageRoles: Array.isArray(request.messages)
    ? [...new Set(request.messages.map((message) =>
        typeof message?.role === 'string' && ['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role)
          ? message.role
          : 'unknown'))]
    : [],
  // Never transmit caller-controlled model/capability text in telemetry.
  hasRequestedModel: Boolean(request.model),
  hasPreferredProvider: Boolean(request.preferredProvider),
  hasRequiredProvider: Boolean(request.requiredProvider),
  hasCapability: Boolean(request.capability),
  maxTokens: typeof request.maxTokens === 'number' && Number.isFinite(request.maxTokens) ? request.maxTokens : null,
});

export const summarizeProviderRegistryTrace = (result: ProviderExecutionResult): Record<string, unknown> => ({
  success: Boolean(result.response),
  selectedProvider: safeTraceProviderId(result.provider),
  attemptedProviderCount: result.attemptedProviders.length,
  attemptedProviders: result.attemptedProviders.map(safeTraceProviderId),
  providerStatuses: Object.fromEntries(Object.entries(result.providerStatuses)
    .filter(([provider, status]) => TRACE_PROVIDER_IDS.has(provider)
      && ['connected', 'unavailable', 'error'].includes(status))
    .map(([provider, status]) => [provider, status])),
  executionOutcome: result.executionOutcome,
  ...(result.completion ? {
    completionStatus: completionEvidence(result.completion).completionStatus,
    completionReason: completionEvidence(result.completion).completionReason,
  } : {}),
  errorCount: result.errors.length,
});

/** Apply the real registry metadata allowlist to an execution result before tracing it. */
export const withProviderRegistryTrace = (
  request: ProviderExecutionRequest,
  operation: () => Promise<ProviderExecutionResult>,
): Promise<ProviderExecutionResult> => withLangSmithTrace(
  'GLORIFIER Provider Registry',
  buildProviderRegistryTraceInputs(request),
  operation,
  summarizeProviderRegistryTrace,
);

const requiredProviderUnavailableReason = (
  requiredId: string,
  allConnected: AIProvider[],
  discovery: Map<string, DiscoveredProvider>,
  capability?: string,
): string | undefined => {
  const isKnownProvider = providers.some((provider) => provider.id === requiredId);
  const connectedAdapter = allConnected.find((provider) => provider.id === requiredId);
  const entry = discovery.get(requiredId);
  if (!isKnownProvider) return 'unknown provider';
  if (!connectedAdapter) return 'not connected (credentials or adapter unavailable)';
  if (entry && capability && !entry.capabilities.includes(capability)) {
    return `does not advertise requested capability "${capability}"`;
  }
  if (entry && entry.availability !== 'available') {
    return `provider discovery is ${entry.availability}`;
  }
  if (!isProviderEligible(connectedAdapter, discovery, capability)) {
    return entry?.authorization === 'not-configured' || !entry
      ? 'not configured or not authorized'
      : 'not authorized or not yet verified for execution';
  }
  return undefined;
};

/** Select before dispatch, then permit at most one inference per invocation. */
const executeEnabledProviderRegistry = async (
  request: ProviderExecutionRequest,
): Promise<ProviderExecutionResult> => withProviderRegistryTrace(request, async () => {
  const executionRequest = { ...request, model: normalizeRequestedModel(request.model) };
  const policy = resolveExecutionPolicy(executionRequest);
  assertGovernedFallbackPolicy(policy);
  const state = createProviderExecutionState();
  const noResponse = () => buildExecutionResult('provider-registry-exhausted', undefined, state);
  if (request.signal?.aborted || policy.maxAttempts <= 0) return noResponse();

  // A preferred provider names the authorized destination, not permission to
  // transfer input elsewhere. Explicit required provider retains precedence.
  const pinned = request.requiredProvider ?? request.preferredProvider;
  const allConnected = getConnectedProviders();
  const connected = filterRequiredProvider(allConnected, pinned);
  const discovery = new Map(getGlobalProviderDiscoverySnapshot().map(entry => [entry.id, entry]));
  if (pinned) {
    const reason = requiredProviderUnavailableReason(pinned, allConnected, discovery, request.capability);
    if (reason) {
      state.providerStatuses[pinned] = 'unavailable';
      state.errors.push(`${pinned}: required provider is ${reason}; alternate providers and independent compute are disabled for this request.`);
      return noResponse();
    }
  }

  let response = await tryProvider(connected, executionRequest, policy, discovery, state);
  // Discovery may supply a verified route before any inference has started.
  if (!response && state.attempts === 0 && !request.signal?.aborted
    && policy.refreshDiscoveryBeforeExhaustion && policy.maxDiscoveryRefreshes > 0) {
    try {
      const refreshed = await discoverGlobalProviders('provider-registry-pre-exhaustion', { persistConnections: false });
      response = await tryProvider(filterRequiredProvider(getConnectedProviders(), pinned), executionRequest, policy,
        new Map(refreshed.map(entry => [entry.id, entry])), state);
    } catch {
      state.errors.push('provider-discovery refresh failed');
    }
  }
  if (response) return buildExecutionResult(response.provider, response, state);
  return state.incomplete ? buildExecutionResult(state.incomplete.provider, undefined, state) : noResponse();
});

/** Refuse disabled MiMo before prompt inspection, tracing, discovery or credentials. */
export const executeThroughProviderRegistry = async (
  request: ProviderExecutionRequest,
): Promise<ProviderExecutionResult> => {
  if ((request.requiredProvider ?? request.preferredProvider) !== mimoProvider.id) {
    return await executeEnabledProviderRegistry(request);
  }
  const policy = resolveExecutionPolicy(request);
  assertGovernedFallbackPolicy(policy);
  const state = createProviderExecutionState();
  if (!request.signal?.aborted && policy.maxAttempts > 0) {
    state.providerStatuses[mimoProvider.id] = 'unavailable';
    state.errors.push('mimo: required provider is disabled pending verified zero-cost access; alternate providers and independent compute are disabled for this request.');
  }
  return buildExecutionResult('provider-registry-exhausted', undefined, state);
};

/** Why the standing jobs can't use free Gemini right now, or null. */
const standingGeminiProblem = (): string | null => {
  const entry = getGlobalProviderDiscoverySnapshot().find(({ id }) => id === 'gemini');
  return standingGeminiTierProblem()
    ?? (entry?.availability !== 'available' || !entry.authenticated ? `the latest check of the key says ${entry?.availability ?? 'unknown'}` : null)
    ?? (isProviderModelEligible(getProvider('gemini'), STANDING_GEMINI_MODEL, entry?.models) ? null : `Google does not list ${STANDING_GEMINI_MODEL} for the key`)
    ?? (isCoolingDown('gemini') ? 'waiting after a failed request' : null);
};

export type StandingGeminiPlan =
  | { status: 'blocked'; reason: string }
  | { status: 'not-due'; nextRunAt: string }
  | { status: 'ready'; run: () => Promise<ProviderExecutionResult> };

/**
 * The one way to Gemini without GEMINI_AUTHORIZED, which would also open it to what customers type.
 * It takes no text and no model from the caller, and has no other provider to fall back to. Without the
 * public list of failed checks there is nothing to ask. The slot is used by run(), right before the
 * request, so a caller that stops before that leaves it free.
 */
export const planStandingGeminiMission = async (mission: StandingGeminiMission): Promise<StandingGeminiPlan> => {
  const reason = standingGeminiProblem();
  if (reason) return { status: 'blocked', reason };
  const nextRunAt = await nextStandingGeminiSlot(mission);
  if (nextRunAt) return { status: 'not-due', nextRunAt };
  let publicList: string;
  try {
    publicList = await readPublicRepairList();
  } catch (error) {
    return { status: 'blocked', reason: error instanceof Error ? error.message : String(error) };
  }

  const messages = standingGeminiMessages(mission, publicList);
  const request: ProviderExecutionRequest = {
    messages,
    model: STANDING_GEMINI_MODEL,
    requiredProvider: 'gemini',
    maxTokens: STANDING_GEMINI_MAX_OUTPUT_TOKENS,
    temperature: 0.2,
  };
  const slotProblem = async () => {
    try {
      return await takeStandingGeminiSlot(mission, messages) ? null : 'the request of this time slot is already used';
    } catch (error) {
      console.error('[StandingGemini] The request could not be counted and is not sent:', error);
      return 'the request could not be counted';
    }
  };
  return {
    status: 'ready',
    run: () => withProviderRegistryTrace(request, async () => {
      const state = createProviderExecutionState();
      // A durable quota reservation can await PostgreSQL while the owner
      // withdraws confirmation, changes the key or reaches its expiry.
      // Recheck immediately before dispatch and never refund the counted slot.
      const problem = standingGeminiProblem() ?? await slotProblem() ?? standingGeminiProblem();
      if (problem) state.errors.push(`gemini: ${problem}`);
      const response = problem ? undefined : await dispatchOnce(getProvider('gemini'), STANDING_GEMINI_MODEL, request, state);
      return buildExecutionResult(response || state.incomplete ? 'gemini' : 'provider-registry-exhausted', response, state);
    }),
  };
};
