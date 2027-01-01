import assert from 'node:assert/strict';
import type { AIProvider } from './types.ts';
import { getProvider, isProviderModelEligible, listProviders, normalizeRequestedModel } from './registry.ts';
import {
  normalizeSavedModelPreference,
  resolveExecutableModelPreference,
  isIndependentComputeFallbackAllowed,
  reconcileDiscoveredModelPreference,
  modelPreferenceLabel,
} from './model-selection.ts';
import test from 'node:test';

const configuredProvider: AIProvider = {
  id: 'openai', name: 'OpenAI', status: () => 'connected', models: () => ['gpt-4o'],
  generate: async () => ({ provider: 'openai', model: 'gpt-4o', text: 'ok' }),
};
const dynamicallyDiscoveredProvider: AIProvider = {
  id: 'qwen', name: 'Alibaba Qwen', status: () => 'connected', models: () => [],
  generate: async () => ({ provider: 'qwen', model: 'qwen-plus', text: 'ok' }),
};
const geminiProvider: AIProvider = {
  id: 'gemini', name: 'Google Gemini', status: () => 'connected', models: () => ['gemini-3.1-flash-lite'],
  generate: async () => ({ provider: 'gemini', model: 'gemini-3.1-flash-lite', text: 'ok' }),
};

test('requested model identifiers are normalized without hidden provider substitution', () => {
  assert.equal(normalizeRequestedModel(undefined), undefined);
  assert.equal(normalizeRequestedModel(''), undefined);
  assert.equal(normalizeRequestedModel('  auto  '), undefined);
  assert.equal(normalizeRequestedModel(' gpt-4o '), 'gpt-4o');
  assert.equal(isProviderModelEligible(configuredProvider), true);
  assert.equal(isProviderModelEligible(configuredProvider, 'gpt-4o'), true);
  assert.equal(isProviderModelEligible(configuredProvider, 'gpt-4.1'), false);
  assert.equal(isProviderModelEligible(configuredProvider, 'claude-sonnet'), false);
  assert.equal(isProviderModelEligible(configuredProvider, 'auto'), true);
});

test('dynamic provider model discovery is required for eligibility', () => {
  assert.equal(isProviderModelEligible(dynamicallyDiscoveredProvider, 'qwen-plus', ['qwen-plus']), true);
  assert.equal(isProviderModelEligible(dynamicallyDiscoveredProvider, 'qwen-plus'), false);
  assert.equal(isProviderModelEligible(geminiProvider, 'gemini-2.5-flash', ['models/gemini-2.5-flash']), true);
});

test('saved model preferences normalize to automatic routing when stale or blank', () => {
  assert.equal(normalizeSavedModelPreference(undefined), 'auto');
  assert.equal(normalizeSavedModelPreference(''), 'auto');
  assert.equal(normalizeSavedModelPreference('   '), 'auto');
  assert.equal(normalizeSavedModelPreference('AUTO'), 'auto');
  assert.equal(normalizeSavedModelPreference('all-models'), 'auto');
  assert.equal(normalizeSavedModelPreference('consensus'), 'auto');
  assert.equal(normalizeSavedModelPreference(' gpt-4o '), 'gpt-4o');
  assert.equal(resolveExecutableModelPreference('gpt-4o', ['gpt-4o']), 'gpt-4o');
  assert.equal(resolveExecutableModelPreference('stale-model', ['gpt-4o']), 'auto');
  assert.equal(resolveExecutableModelPreference('AUTO', ['gpt-4o']), 'auto');
});

test('discovered saved-model preferences are reconciled explicitly', () => {
  assert.deepEqual(
    reconcileDiscoveredModelPreference('gpt-4o', 'auto', false, ['gpt-4o']),
    { model: 'gpt-4o', persistModel: false, savedPreferenceUnavailable: false },
  );
  assert.deepEqual(
    reconcileDiscoveredModelPreference('stale-model', 'auto', false, ['gpt-4o']),
    { model: 'auto', persistModel: true, savedPreferenceUnavailable: true },
  );
  assert.deepEqual(
    reconcileDiscoveredModelPreference('gpt-4o', 'gpt-4o', true, ['gpt-4.1']),
    { model: 'auto', persistModel: true, savedPreferenceUnavailable: false },
  );
  assert.equal(modelPreferenceLabel('auto'), 'automatic provider routing');
  assert.equal(modelPreferenceLabel('all-models'), 'automatic provider routing');
  assert.equal(modelPreferenceLabel('consensus'), 'automatic provider routing');
  assert.equal(modelPreferenceLabel('gpt-4o'), 'gpt-4o');
});

test('independent compute fallback is denied for pinned provider or unavailable model', () => {
  assert.equal(isIndependentComputeFallbackAllowed(undefined), false);
  assert.equal(isIndependentComputeFallbackAllowed('auto'), false);
  assert.equal(isIndependentComputeFallbackAllowed('auto', undefined, undefined, { authorized: true, priorOutcome: 'not-dispatched' }), true);
  assert.equal(isIndependentComputeFallbackAllowed('auto', undefined, undefined, { authorized: true, priorOutcome: 'unconfirmed' }), false);
  assert.equal(isIndependentComputeFallbackAllowed('unknown-model'), false);
  assert.equal(isIndependentComputeFallbackAllowed('auto', 'openai'), false);
  assert.equal(isIndependentComputeFallbackAllowed(undefined, undefined, 'openai'), false);
  assert.equal(isIndependentComputeFallbackAllowed('all-models'), false);
  assert.equal(isIndependentComputeFallbackAllowed('consensus', 'openai'), false);
});

test('configured intent cannot expand a discovered model catalog', () => {
  assert.equal(isProviderModelEligible(configuredProvider, 'gpt-4o', ['gpt-4.1']), false);
  assert.equal(isProviderModelEligible(configuredProvider, 'gpt-4o', []), false);
  assert.equal(isProviderModelEligible(configuredProvider, 'gpt-4.1', ['gpt-4.1']), true);
});

test('DeepSeek never selects a model implicitly and honors an explicit model setting', () => {
  const previous = process.env.DEEPSEEK_MODEL;
  try {
    const provider = getProvider('deepseek');
    delete process.env.DEEPSEEK_MODEL;
    assert.deepEqual(provider.models(), []);
    process.env.DEEPSEEK_MODEL = 'deepseek-flash';
    assert.deepEqual(provider.models(), ['deepseek-flash']);
    assert.equal(isProviderModelEligible(provider, 'deepseek-flash', ['different-model']), false);
  } finally {
    if (previous === undefined) delete process.env.DEEPSEEK_MODEL;
    else process.env.DEEPSEEK_MODEL = previous;
  }
});

test('all sixteen provider routes use exact catalog identities, except the documented Gemini resource prefix', () => {
  const providerIds = ['openai', 'gemini', 'anthropic', 'meta', 'qwen', 'xai', 'mistral', 'deepseek',
    'groq', 'together', 'fireworks', 'openrouter', 'huggingface', 'llmsrelay', 'nvidia', 'ollama'];
  assert.deepEqual(listProviders().map(provider => provider.id).sort(), [...providerIds, 'mimo'].sort());
  for (const id of providerIds) {
    const provider = getProvider(id);
    assert.equal(provider.id, id);
    assert.equal(isProviderModelEligible(provider, 'fixture-model', ['fixture-model']), true, id);
    assert.equal(isProviderModelEligible(provider, 'fixture-model', ['fixture-model-v2']), false, id);
    assert.equal(isProviderModelEligible(provider, 'fixture-model', ['models/fixture-model']), id === 'gemini', id);
    assert.equal(isProviderModelEligible(provider, 'models/fixture-model', ['fixture-model']), id === 'gemini', id);
    assert.equal(isProviderModelEligible(provider, 'models/fixture-model', ['models/fixture-model']), true, id);
  }
});
