import { getConnectedProviders, getProvider, isProviderReadyForInference, listProviders, normalizeRequestedModel } from './registry';
import type { AIMessage, AIRequest, AIResponse, AIProviderId, AIProvider, ResponseEvaluation } from './types';
import { averageLatencyMs, providerReliability, recordProviderFailure, recordProviderIncomplete, recordProviderSuccess, snapshotProviderMetrics } from './metrics';
import { IncompleteProviderResponseError, isIncompleteProviderResponseError, servedModelEvidence } from './completion';
import { evaluateAnswerAgreement } from './answer-evidence.mjs';
import { registerOrObserveModel, getModelTrust, modelCanRun, recordModelSecurityEvent } from './model-trust';

export interface OrchestratorRequest extends AIRequest {
  provider?: AIProviderId | 'auto';
  evaluate?: boolean;
}

function evaluateResponse(response: AIResponse): ResponseEvaluation {
  const text = response.text?.trim() || '';
  const reasons: string[] = [];
  let score = 100;
  if (!text) { score = 0; reasons.push('Empty response'); }
  else {
    if (text.length < 20) { score -= 20; reasons.push('Very short response'); }
    if (/^(error|failed|exception):/i.test(text)) { score -= 40; reasons.push('Response begins with an error marker'); }
  }
  return { score: Math.max(0, score), passed: score >= 60, reasons };
}

function modelCapabilityScore(model: string): number {
  const value = model.toLowerCase();
  let score = 50;
  if (/gpt-6.*astra|gpt-6.*sol/.test(value)) score = 100;
  else if (/gpt-5/.test(value)) score = 99;
  else if (/o[3-9]/.test(value)) score = 98;
  else if (/claude.*opus/.test(value)) score = 97;
  else if (/gemini.*pro|gemini.*ultra/.test(value)) score = 96;
  else if (/grok.*[4-9]/.test(value)) score = 96;
  else if (/deepseek.*reasoner/.test(value)) score = 95;
  else if (/llama.*405b|405b/.test(value)) score = 95;
  else if (/gpt-4\.1/.test(value)) score = 92;
  else if (/gemini.*flash/.test(value)) score = 82;
  else if (/70b/.test(value)) score = 85;
  else if (/large/.test(value)) score = 80;
  return score;
}

function providerCapabilityScore(provider: AIProvider): number {
  const models = provider.models();
  if (!models.length) return 0;
  return Math.max(...models.map(modelCapabilityScore));
}

function selectProviders(providers: AIProvider[]): AIProvider[] {
  return [...providers].sort((a, b) => {
    const capabilityDiff = providerCapabilityScore(b) - providerCapabilityScore(a);
    if (capabilityDiff !== 0) return capabilityDiff;
    const reliabilityDiff = providerReliability(b.id) - providerReliability(a.id);
    if (Math.abs(reliabilityDiff) > 0.05) return reliabilityDiff;
    const aLatency = averageLatencyMs(a.id);
    const bLatency = averageLatencyMs(b.id);
    if (aLatency && bLatency && Math.abs(aLatency - bLatency) > 150) return aLatency - bLatency;
    return 0;
  });
}

function executiveProfile(providers: AIProvider[]) {
  const candidates = selectProviders(providers);
  const leader = candidates[0];
  if (!leader) {
    return { status: 'vacant' as const, provider: null, model: null, capabilityScore: 0, basis: 'No connected AI provider is available.' };
  }
  return {
    status: 'active' as const,
    provider: leader.id,
    model: leader.models()[0] || null,
    capabilityScore: providerCapabilityScore(leader),
    basis: 'Highest configured model capability; reliability and latency break ties.',
  };
}

export function assertAIProviderResponseAttribution(
  provider: Pick<AIProvider, 'id' | 'models'>,
  response: Pick<AIResponse, 'provider' | 'model'>,
  admittedModel?: string,
): void {
  if (response.provider !== provider.id) {
    throw new Error(`${provider.id} returned mismatched provider attribution.`);
  }
  // A dispatch validates its exact selected model against the current catalog
  // before and after inference. Static configured defaults are descriptive, not
  // the model catalog. Preserve the static check for standalone attribution.
  if (admittedModel !== undefined) {
    if (response.model !== admittedModel) throw new Error('The provider did not return the selected model.');
  } else if (!provider.models().includes(response.model)) {
    throw new Error(`${provider.id} returned unregistered model attribution.`);
  }
}

// Only Gemini uses the documented models/ resource prefix. Do not equate
// differently scoped or aliased identifiers from other providers.
function servedIdentityStatus(provider: AIProviderId, requested: string, served: unknown) {
  const evidence = servedModelEvidence(requested, served);
  if (provider === 'gemini' || evidence.servedModel === null) return evidence.servedModelVerification;
  return evidence.servedModel === requested ? 'matches' : 'differs';
}

function withholdIncompleteOutput(error: IncompleteProviderResponseError): IncompleteProviderResponseError {
  return new IncompleteProviderResponseError({
    provider: error.provider, model: error.model, servedModel: error.servedModel,
    completion: error.completion, requestId: error.requestId, usage: error.usage,
    partialText: '', withholdPartialText: true, use: 'trust or authorization revalidation',
  });
}

export class AIOrchestrator {
  private providerCooldownUntil = new Map<AIProviderId, number>();
  private readonly quotaCooldownMs = 15 * 60_000;

  private isExplicitProviderRequest(request: OrchestratorRequest): boolean {
    return Boolean(request.provider && request.provider !== 'auto');
  }

  private isProviderCoolingDown(providerId: AIProviderId): boolean {
    const until = this.providerCooldownUntil.get(providerId) || 0;
    if (until <= Date.now()) {
      this.providerCooldownUntil.delete(providerId);
      return false;
    }
    return true;
  }

  private markProviderUnavailable(providerId: AIProviderId, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (/\b429\b|quota|insufficient_quota|credit_balance_exhausted|rate.?limit/i.test(message)) {
      this.providerCooldownUntil.set(providerId, Date.now() + this.quotaCooldownMs);
    }
  }

  private async callProvider(provider: AIProvider, request: AIRequest): Promise<AIResponse> {
    request.signal?.throwIfAborted();
    const model = normalizeRequestedModel(request.model) ?? normalizeRequestedModel(provider.models()[0]);
    if (!model || !isProviderReadyForInference(provider, model)) {
      throw new Error('The selected provider or model is not ready for inference.');
    }

    // The durable trust decision must precede any inference (including
    // collaboration and consensus). A store outage is never permission,
    // and a local policy refusal is not a provider failure.
    const admitted = await registerOrObserveModel({ provider: provider.id, model, capabilityScore: providerCapabilityScore(provider) });
    if (!modelCanRun(admitted)) throw new Error('The selected model is not admitted by the AI trust layer.');
    request.signal?.throwIfAborted();
    if (!isProviderReadyForInference(provider, model)) throw new Error('Provider authorization changed before inference.');
    const started = Date.now();
    try {
      const response = await provider.generate({ ...request, model, disableRetries: true });
      request.signal?.throwIfAborted();
      if (!response || typeof response !== 'object' || typeof response.provider !== 'string' || typeof response.model !== 'string') {
        throw new Error(`${provider.id} returned an invalid/empty AI response.`);
      }
      assertAIProviderResponseAttribution(provider, response, model);
      const latencyMs = Date.now() - started;
      response.latencyMs = latencyMs;
      response.evaluation = evaluateResponse(response);
      // Adapter-provided requested-model attribution is not proof of the
      // actually served model. Refuse missing or substituted identities.
      const servedIdentity = servedIdentityStatus(provider.id, model, response.servedModel);
      if (servedIdentity !== 'matches') {
        await recordModelSecurityEvent({ provider: provider.id, model, eventType: 'runtime_anomaly', severity: 'critical',
          details: { reason: servedIdentity === 'differs' ? 'served_model_mismatch' : 'served_model_unreported' } });
        throw new Error('The actually served model identity was not verified.');
      }
      const trust = !response.evaluation.passed
        ? await recordModelSecurityEvent({ provider: provider.id, model, eventType: 'unsupported_claim', severity: 'warning', details: { reasons: response.evaluation.reasons } })
        : await getModelTrust(provider.id, model);
      if (!modelCanRun(trust)) throw new Error('The model trust state prevents the response from being admitted.');
      request.signal?.throwIfAborted();
      if (!isProviderReadyForInference(provider, model)) throw new Error('Provider authorization changed during inference.');
      recordProviderSuccess(provider.id, latencyMs, response.usage);
      return response;
    } catch (error) {
      // An early-terminated answer is not a provider outage: record its reason, keep the
      // partial text on the error, and never re-dispatch inference because of it.
      if (isIncompleteProviderResponseError(error)) {
        recordProviderIncomplete(provider.id, error.completion.reason, error.usage);
        // Preserve the evidence that inference ran even when the authorization
        // check itself fails. Never release partial text after cancellation,
        // revocation, trust-store outage or a mismatched/unreported identity.
        let releaseAllowed = false;
        try {
          if (!request.signal?.aborted && error.provider === provider.id && error.model === model
              && servedIdentityStatus(provider.id, model, error.servedModel) === 'matches') {
            const stillAdmitted = await getModelTrust(provider.id, model);
            releaseAllowed = modelCanRun(stillAdmitted) && isProviderReadyForInference(provider, model)
              && !request.signal?.aborted;
          }
        } catch {
          // Missing trust evidence is not a permission to release output.
        }
        if (!releaseAllowed) throw withholdIncompleteOutput(error);
      } else recordProviderFailure(provider.id);
      throw error;
    }
  }

  async generateWithAttribution(request: OrchestratorRequest): Promise<{
    response: AIResponse;
    providerId: AIProviderId;
    modelId: string;
  }> {
    request.signal?.throwIfAborted();
    const explicitProvider = this.isExplicitProviderRequest(request);
    const connected = explicitProvider ? [getProvider(request.provider as AIProviderId)] : getConnectedProviders();
    const model = normalizeRequestedModel(request.model);
    const provider = selectProviders(connected).find(candidate => {
      const candidateModel = model ?? normalizeRequestedModel(candidate.models()[0]);
      return Boolean(candidateModel && !this.isProviderCoolingDown(candidate.id)
        && isProviderReadyForInference(candidate, candidateModel));
    });
    if (!provider) throw new Error('No authorized provider is ready for the selected model; no inference dispatched.');

    try {
      const response = await this.callProvider(provider, { ...request, model });
      if (request.evaluate !== false && !response.evaluation?.passed) {
        throw new Error('Provider response quality check failed.');
      }
      return { response, providerId: provider.id, modelId: response.model };
    } catch (error) {
      // Preserve the typed execution receipt even if cancellation arrived while
      // unwinding the dispatch promise. Never release partial text after abort.
      if (isIncompleteProviderResponseError(error)) {
        throw request.signal?.aborted ? withholdIncompleteOutput(error) : error;
      }
      request.signal?.throwIfAborted();
      this.markProviderUnavailable(provider.id, error);
      throw new Error('The selected provider did not produce a verified response; no retry or alternate provider was used.');
    }
  }

  async generate(request: OrchestratorRequest): Promise<AIResponse> {
    return (await this.generateWithAttribution(request)).response;
  }

  async collaborate(messages: AIMessage[], providerIds?: AIProviderId[]): Promise<AIResponse[]> {
    if (!Array.isArray(providerIds) || !providerIds.length) return [];
    const providers = [...new Set(providerIds)].map(getProvider);
    const results = await Promise.allSettled(providers.map((provider) => this.callProvider(provider, { messages })));
    return results.filter((result): result is PromiseFulfilledResult<AIResponse> => result.status === 'fulfilled').map((result) => result.value);
  }

  async resilientGenerate(request: OrchestratorRequest): Promise<AIResponse> {
    // Backward-compatible method name; this is a single inference dispatch.
    return this.generate(request);
  }

  async consensus(request: OrchestratorRequest) {
    const providers = this.isExplicitProviderRequest(request) ? [getProvider(request.provider as AIProviderId)] : [];
    const results = await Promise.allSettled(providers.map((provider) => this.callProvider(provider, request)));
    const responses = results.filter((r): r is PromiseFulfilledResult<AIResponse> => r.status === 'fulfilled').map((r) => r.value);
    const agreement = evaluateAnswerAgreement({ expectedProviderCount: providers.length, responses });
    return { responses, providerCount: providers.length, successfulCount: responses.length, ...agreement };
  }

  registry() {
    return listProviders().map((entry) => ({ ...entry, capabilityScore: providerCapabilityScore(getProvider(entry.id)) }));
  }

  executive() { return executiveProfile(getConnectedProviders()); }
  metrics() {
    const cooldowns = [...this.providerCooldownUntil.entries()].map(([provider, until]) => ({ provider, until, remainingMs: Math.max(0, until - Date.now()) }));
    return { ...snapshotProviderMetrics(), cooldowns };
  }
}

export const aiOrchestrator = new AIOrchestrator();
