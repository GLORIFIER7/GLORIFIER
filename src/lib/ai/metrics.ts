import type { AIProviderId } from './types';
import type { AICompletionReason } from './completion';

export interface ProviderMetrics {
  requests: number;
  successes: number;
  failures: number;
  /** Responses the provider ended before a normal stop; not successes and not availability failures. */
  incompletes: number;
  lastIncompleteReason?: AICompletionReason;
  totalLatencyMs: number;
  lastLatencyMs?: number;
  estimatedCostUsd: number;
  lastUsedAt?: string;
}

const metrics = new Map<AIProviderId, ProviderMetrics>();

function get(id: AIProviderId): ProviderMetrics {
  const current = metrics.get(id);
  if (current) return current;
  const fresh = { requests: 0, successes: 0, failures: 0, incompletes: 0, totalLatencyMs: 0, estimatedCostUsd: 0 };
  metrics.set(id, fresh);
  return fresh;
}

function rate(name: string): number {
  const value = Number(process.env[name] || 0);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export function recordProviderSuccess(
  provider: AIProviderId,
  latencyMs: number,
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
) {
  const item = get(provider);
  item.requests += 1;
  item.successes += 1;
  item.totalLatencyMs += latencyMs;
  item.lastLatencyMs = latencyMs;
  item.lastUsedAt = new Date().toISOString();
  item.estimatedCostUsd += estimateCostUsd(provider, usage);
}

function estimateCostUsd(provider: AIProviderId, usage?: { inputTokens?: number; outputTokens?: number }): number {
  const input = usage?.inputTokens || 0;
  const output = usage?.outputTokens || 0;
  const inputRate = rate(provider === 'gemini' ? 'GEMINI_INPUT_COST_PER_1K' : provider === 'meta' ? 'META_INPUT_COST_PER_1K' : 'OPENAI_INPUT_COST_PER_1K');
  const outputRate = rate(provider === 'gemini' ? 'GEMINI_OUTPUT_COST_PER_1K' : provider === 'meta' ? 'META_OUTPUT_COST_PER_1K' : 'OPENAI_OUTPUT_COST_PER_1K');
  return (input / 1000) * inputRate + (output / 1000) * outputRate;
}

/** The provider answered but ended early; record the termination without counting a success. */
export function recordProviderIncomplete(
  provider: AIProviderId,
  reason: AICompletionReason,
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number },
) {
  const item = get(provider);
  item.requests += 1;
  item.incompletes += 1;
  item.lastIncompleteReason = reason;
  item.lastUsedAt = new Date().toISOString();
  // A truncated generation is still billed: account for its tokens like any other answer.
  item.estimatedCostUsd += estimateCostUsd(provider, usage);
}

export function recordProviderFailure(provider: AIProviderId) {
  const item = get(provider);
  item.requests += 1;
  item.failures += 1;
  item.lastUsedAt = new Date().toISOString();
}

export function providerReliability(provider: AIProviderId): number {
  const item = get(provider);
  // An early-terminated answer says nothing about availability, so it is excluded here.
  const decided = item.successes + item.failures;
  if (!decided) return 0.5;
  return item.successes / decided;
}

export function averageLatencyMs(provider: AIProviderId): number {
  const item = get(provider);
  return item.successes ? item.totalLatencyMs / item.successes : 0;
}

export function snapshotProviderMetrics() {
  return Array.from(metrics.entries()).map(([provider, item]) => ({
    provider,
    ...item,
    reliability: Number(providerReliability(provider).toFixed(4)),
    averageLatencyMs: Math.round(averageLatencyMs(provider)),
  }));
}
