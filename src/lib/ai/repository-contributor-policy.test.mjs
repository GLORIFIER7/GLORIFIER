import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  buildRepositoryCouncilAssignments,
  evaluateRepositoryProviderAttestation,
  getRepositoryFreeContributorPolicy,
  listEligibleRepositoryContributors,
  normalizeRepositoryProviderId,
  normalizeRepositoryProviderEndpoint,
  isSafeRepositoryContributionInput,
  isRepositoryMissionPublicContentApproved,
  listRepositoryApprovedMissionIds
} from './repository-contributor-policy.mjs';

const NOW = '2026-11-16T15:00:00.000Z';
const BASE = {
  status: 'owner-attested',
  planName: 'Free',
  evidenceUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
  attestedAt: '2026-11-16T14:00:00.000Z',
  expiresAt: '2026-11-16T16:00:00.000Z',
  monthlyPaidSpendLimitUsd: 0,
  autoTopUpEnabled: false,
  payAsYouGoEnabled: false,
  paidFallbackEnabled: false,
  monthlyInvoicingEnabled: false,
  requestsPerMinute: 10,
  requestsPerDay: 100,
  maxTokensPerDay: 60000,
  maxInputTokens: 12000,
  maxOutputTokens: 2048
};

const PROVIDER_ENDPOINTS = Object.freeze({
  gemini: 'https://generativelanguage.googleapis.com',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  anthropic: 'https://api.anthropic.com',
  xai: 'https://api.x.ai/v1',
  meta: 'http://127.0.0.1:8000/v1',
  openai: 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  huggingface: 'https://router.huggingface.co/v1',
  ollama: 'http://127.0.0.1:11434/v1',
  mistral: 'https://api.mistral.ai/v1',
  qwen: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  deepseek: 'https://api.deepseek.com/v1',
  together: 'https://api.together.ai/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  llmsrelay: 'https://api.llmsrelay.com/v1',
  cloudflare_workers_ai: 'https://api.cloudflare.com/client/v4'
});

function attestation(providerId, mode, overrides = {}) {
  return {
    ...BASE,
    providerId,
    mode,
    endpointUrl: PROVIDER_ENDPOINTS[providerId],
    modelId: providerId + '-free-model',
    ...overrides
  };
}

test('MiMo cannot self-attest promotional credit into a free repository route', () => {
  const result = evaluateRepositoryProviderAttestation('mimo', {
    ...BASE, providerId: 'mimo', modelId: 'mimo-v2.6-flash', mode: 'promotional-credits',
    endpoint: 'https://api.xiaomimimo.com/v1', evidenceUrl: 'https://mimo.mi.com/docs/en-US/pricing',
  }, NOW);
  assert.equal(result.eligible, false);
  assert.deepEqual(result.reasons, ['unsupported-provider']);
});

test('normalizes common provider aliases without inventing unknown providers', () => {
  assert.equal(normalizeRepositoryProviderId('GPT'), 'openai');
  assert.equal(normalizeRepositoryProviderId('Grok'), 'xai');
  assert.equal(normalizeRepositoryProviderId('Llama'), 'meta');
  assert.equal(normalizeRepositoryProviderId('NVIDIA'), 'nvidia');
  assert.equal(normalizeRepositoryProviderId('Gemini'), 'gemini');
  assert.equal(normalizeRepositoryProviderId('not-a-provider'), null);
});

test('accepts Gemini only with current free-tier proof and billing disabled', () => {
  const valid = attestation('gemini', 'vendor-free-tier', {
    evidenceUrl: 'https://ai.google.dev/gemini-api/docs/rate-limits',
    billingEnabled: false,
    modelFree: true
  });
  assert.equal(evaluateRepositoryProviderAttestation('gemini', valid, NOW).eligible, true);

  assert.match(
    evaluateRepositoryProviderAttestation('gemini', { ...valid, billingEnabled: true }, NOW).reasons.join(' '),
    /billing/i
  );
  assert.match(
    evaluateRepositoryProviderAttestation('gemini', { ...valid, modelFree: false }, NOW).reasons.join(' '),
    /Free Tier eligible model/i
  );
});

test('accepts NVIDIA only for an active developer program and prototype scope', () => {
  const valid = attestation('nvidia', 'developer-program', {
    evidenceUrl: 'https://docs.api.nvidia.com/nim/docs/product',
    planName: 'NVIDIA Developer Program',
    developerProgramActive: true,
    nonProduction: true,
    billingEnabled: false
  });
  assert.equal(evaluateRepositoryProviderAttestation('nvidia', valid, NOW).eligible, true);
  assert.match(
    evaluateRepositoryProviderAttestation('nvidia', { ...valid, nonProduction: false }, NOW).reasons.join(' '),
    /prototype|non-production/i
  );
});

test('requires a positive promotional grant and a hard no-billing boundary for GPT, Claude and Grok', () => {
  for (const providerId of ['openai', 'anthropic', 'xai']) {
    const valid = attestation(providerId, 'promotional-credits', {
      evidenceUrl: providerId === 'openai'
        ? 'https://platform.openai.com/settings/organization/billing'
        : providerId === 'anthropic'
          ? 'https://platform.claude.com/settings/billing'
          : 'https://console.x.ai/team/default/billing',
      planName: 'Promotional API credits',
      billingEnabled: false,
      remainingFreeCreditsUsd: 2
    });
    assert.equal(evaluateRepositoryProviderAttestation(providerId, valid, NOW).eligible, true);
    assert.match(
      evaluateRepositoryProviderAttestation(providerId, { ...valid, remainingFreeCreditsUsd: 0 }, NOW).reasons.join(' '),
      /credit|grant/i
    );
  }
});

test('blocks Grok, GPT or Claude when invoicing, top-up, pay-as-you-go or fallback is enabled', () => {
  const valid = attestation('xai', 'promotional-credits', {
    evidenceUrl: 'https://console.x.ai/team/default/billing',
    remainingFreeCreditsUsd: 2,
    billingEnabled: false
  });
  for (const override of [
    { autoTopUpEnabled: true },
    { payAsYouGoEnabled: true },
    { paidFallbackEnabled: true },
    { monthlyInvoicingEnabled: true },
    { monthlyPaidSpendLimitUsd: 1 }
  ]) {
    assert.equal(evaluateRepositoryProviderAttestation('xai', { ...valid, ...override }, NOW).eligible, false);
  }
});

test('allows Llama only on an existing local runtime with no paid compute or network egress', () => {
  const valid = attestation('meta', 'local-self-hosted', {
    evidenceUrl: 'https://ai.meta.com/resources/models-and-libraries/llama-downloads/',
    planName: 'Local Llama runtime',
    localExecution: true,
    endpointKind: 'loopback',
    cloudComputePaid: false,
    incrementalComputeCostUsd: 0,
    modelLicenseReviewed: true,
    networkEgress: false,
    billingEnabled: false
  });
  assert.equal(evaluateRepositoryProviderAttestation('meta', valid, NOW).eligible, true);
  assert.equal(
    evaluateRepositoryProviderAttestation('meta', { ...valid, endpointKind: 'public-cloud' }, NOW).eligible,
    false
  );
});

test('enforces OpenRouter free-model identifiers and documented free-plan request ceilings', () => {
  const valid = attestation('openrouter', 'free-model', {
    evidenceUrl: 'https://openrouter.ai/pricing',
    modelId: 'meta-llama/llama-3.3-70b-instruct:free',
    planName: 'Free',
    billingEnabled: false,
    creditsPurchased: false,
    requestsPerMinute: 20,
    requestsPerDay: 50
  });
  assert.equal(evaluateRepositoryProviderAttestation('openrouter', valid, NOW).eligible, true);
  assert.equal(evaluateRepositoryProviderAttestation('openrouter', { ...valid, modelId: 'openai/gpt-4o' }, NOW).eligible, false);
  assert.equal(evaluateRepositoryProviderAttestation('openrouter', { ...valid, requestsPerDay: 51 }, NOW).eligible, false);
  assert.equal(evaluateRepositoryProviderAttestation('openrouter', { ...valid, requestsPerMinute: 21 }, NOW).eligible, false);
});

test('caps Hugging Face monthly free grant at ten cents and disables pay-as-you-go', () => {
  const valid = attestation('huggingface', 'monthly-credit-grant', {
    evidenceUrl: 'https://huggingface.co/docs/inference-providers/pricing',
    planName: 'Free user monthly grant',
    monthlyFreeGrantUsd: 0.1,
    remainingFreeCreditsUsd: 0.05,
    billingEnabled: false
  });
  assert.equal(evaluateRepositoryProviderAttestation('huggingface', valid, NOW).eligible, true);
  assert.equal(evaluateRepositoryProviderAttestation('huggingface', { ...valid, monthlyFreeGrantUsd: 0.11 }, NOW).eligible, false);
  assert.equal(evaluateRepositoryProviderAttestation('huggingface', { ...valid, payAsYouGoEnabled: true }, NOW).eligible, false);
});

test('rejects stale, expired, unpinned, unsupported and over-budget attestations', () => {
  const valid = attestation('gemini', 'vendor-free-tier', {
    evidenceUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
    billingEnabled: false,
    modelFree: true
  });
  assert.equal(evaluateRepositoryProviderAttestation('gemini', { ...valid, attestedAt: '2026-11-15T10:00:00.000Z' }, NOW).eligible, false);
  assert.equal(evaluateRepositoryProviderAttestation('gemini', { ...valid, expiresAt: '2026-11-16T14:59:00.000Z' }, NOW).eligible, false);
  assert.equal(evaluateRepositoryProviderAttestation('gemini', { ...valid, evidenceUrl: 'https://example.com/claims' }, NOW).eligible, false);
  assert.equal(evaluateRepositoryProviderAttestation('gemini', { ...valid, monthlyPaidSpendLimitUsd: 0.01 }, NOW).eligible, false);
  assert.equal(evaluateRepositoryProviderAttestation('gemini', { ...valid, status: 'verified-by-model' }, NOW).eligible, false);
});

test('only configured providers with valid attestations enter the repository contribution pool', () => {
  const attestations = [
    attestation('gemini', 'vendor-free-tier', {
      evidenceUrl: 'https://ai.google.dev/gemini-api/docs/rate-limits',
      billingEnabled: false,
      modelFree: true
    }),
    attestation('nvidia', 'developer-program', {
      evidenceUrl: 'https://docs.api.nvidia.com/nim/docs/product',
      developerProgramActive: true,
      nonProduction: true,
      billingEnabled: false
    }),
    attestation('xai', 'promotional-credits', {
      evidenceUrl: 'https://console.x.ai/team/default/billing',
      remainingFreeCreditsUsd: 0
    })
  ];
  const configured = [
    { id: 'gemini', status: 'connected', models: ['gemini-free-model'] },
    { id: 'nvidia', status: 'connected', models: ['nvidia-free-model'] },
    { id: 'xai', status: 'connected', models: ['xai-free-model'] },
    { id: 'openai', status: 'disconnected', models: ['gpt-4o'] }
  ];
  const pool = listEligibleRepositoryContributors({ attestations, configuredProviders: configured, now: NOW });
  assert.deepEqual(pool.map((entry) => entry.providerId), ['gemini', 'nvidia']);
});


test('assigns every eligible provider an explicit model and a review role without duplication', () => {
  const providers = [
    { providerId: 'gemini', modelId: 'gemini-flash' },
    { providerId: 'nvidia', modelId: 'nemotron' },
    { providerId: 'anthropic', modelId: 'claude-haiku' },
    { providerId: 'xai', modelId: 'grok-mini' },
    { providerId: 'openai', modelId: 'gpt-mini' },
    { providerId: 'meta', modelId: 'llama-local' },
    { providerId: 'groq', modelId: 'llama-fast' },
    { providerId: 'openrouter', modelId: 'provider/free' },
    { providerId: 'huggingface', modelId: 'hf-free' },
    { providerId: 'ollama', modelId: 'llama3-local' },
    { providerId: 'mistral', modelId: 'mistral-free' },
    { providerId: 'qwen', modelId: 'qwen-free' },
    { providerId: 'deepseek', modelId: 'deepseek-credit' },
    { providerId: 'together', modelId: 'together-credit' },
    { providerId: 'fireworks', modelId: 'fireworks-credit' },
    { providerId: 'llmsrelay', modelId: 'llmsrelay-credit' },
    { providerId: 'cloudflare_workers_ai', modelId: 'workers-ai-free' }
  ];
  const roles = [
    { id: 'engineering-scientist' },
    { id: 'software-architect' }
  ];
  const assignments = buildRepositoryCouncilAssignments(providers, roles);
  assert.equal(assignments.length, 16);
  assert.deepEqual(assignments.map((entry) => entry.providerId), providers.slice(0, 16).map((entry) => entry.providerId));
  assert.equal(
    assignments.find((entry) => entry.providerId === 'anthropic')?.role.id,
    'software-architect',
  );
  assert.equal(
    assignments.filter((entry) => entry.providerId !== 'anthropic')
      .every((entry) => entry.role.id === 'engineering-scientist'),
    true,
  );
  assert.equal(new Set(assignments.map((entry) => entry.providerId)).size, assignments.length);
});

test('assigns Anthropic Claude to the software architecture specialist when that role is selected', () => {
  const providers = [
    { providerId: 'anthropic', modelId: 'claude-free-model' },
    { providerId: 'gemini', modelId: 'gemini-flash' },
    { providerId: 'nvidia', modelId: 'nemotron' }
  ];
  const roles = [
    { id: 'engineering-scientist' },
    { id: 'software-architect' },
    { id: 'cybersecurity-scientist' }
  ];
  const assignments = buildRepositoryCouncilAssignments(providers, roles);
  assert.deepEqual(assignments.map(({ providerId, modelId, role }) => [providerId, modelId, role.id]), [
    ['anthropic', 'claude-free-model', 'software-architect'],
    ['gemini', 'gemini-flash', 'engineering-scientist'],
    ['nvidia', 'nemotron', 'cybersecurity-scientist']
  ]);
});

test('keeps specialist fallback roles stable when eligible provider order changes', () => {
  const providers = [
    { providerId: 'nvidia', modelId: 'nemotron' },
    { providerId: 'openai', modelId: 'gpt-free' },
    { providerId: 'gemini', modelId: 'gemini-flash' },
    { providerId: 'anthropic', modelId: 'claude-free-model' }
  ];
  const roles = [
    { id: 'engineering-scientist' },
    { id: 'software-architect' },
    { id: 'cybersecurity-scientist' },
    { id: 'data-scientist' }
  ];
  const project = (assignments) => Object.fromEntries(assignments.map(({ providerId, modelId, role }) => [
    providerId,
    { modelId, roleId: role.id }
  ]));

  assert.deepEqual(
    project(buildRepositoryCouncilAssignments(providers, roles)),
    project(buildRepositoryCouncilAssignments([...providers].reverse(), roles))
  );
});

test('does not reserve the architecture role when Claude is not an eligible contributor', () => {
  const providers = [
    { providerId: 'gemini', modelId: 'gemini-flash' },
    { providerId: 'nvidia', modelId: 'nemotron' }
  ];
  const roles = [
    { id: 'engineering-scientist' },
    { id: 'software-architect' },
    { id: 'cybersecurity-scientist' }
  ];
  const assignments = buildRepositoryCouncilAssignments(providers, roles);
  assert.deepEqual(assignments.map(({ role }) => role.id), [
    'engineering-scientist',
    'software-architect'
  ]);
});

test('requires an explicit repository-only free mode and $0 paid-inference policy', () => {
  const env = {
    GLORIFIER_REPOSITORY_AI_FREE_ONLY: 'true',
    GLORIFIER_REPOSITORY_PUBLIC_CODE_EGRESS: 'true',
    GLORIFIER_MONTHLY_AI_BUDGET_USD: '0',
    GLORIFIER_PAID_INFERENCE_AUTHORIZED: 'false',
    GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS: 'false'
  };
  assert.equal(getRepositoryFreeContributorPolicy({ env, configuredProviders: [], now: NOW }).authorized, true);
  assert.equal(getRepositoryFreeContributorPolicy({ env: { ...env, GLORIFIER_PAID_INFERENCE_AUTHORIZED: 'true' }, configuredProviders: [], now: NOW }).authorized, false);
  assert.equal(getRepositoryFreeContributorPolicy({ env: { ...env, GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS: 'true' }, configuredProviders: [], now: NOW }).authorized, false);
  assert.equal(getRepositoryFreeContributorPolicy({ env: { ...env, GLORIFIER_MONTHLY_AI_BUDGET_USD: '1' }, configuredProviders: [], now: NOW }).authorized, false);
});

// Capture the entire documented assignment, including malformed values, so an
// invalid duplicate cannot disappear from the consistency check.
function assertDocumentedFlag(documentation, flag, value) {
  const assignments = [...documentation.matchAll(new RegExp(flag + '=([^`\\r\\n]*)', 'g'))];
  assert.deepEqual(assignments.map(match => match[1]), [value], flag);
}

test('documentation flag validation rejects partial values and invalid duplicates', () => {
  const flag = 'GLORIFIER_PAID_INFERENCE_AUTHORIZED';
  const budget = 'GLORIFIER_MONTHLY_AI_BUDGET_USD';
  const assignment = (name, value) => '`' + name + '=' + value + '`';
  assertDocumentedFlag(assignment(flag, 'false'), flag, 'false');
  assertDocumentedFlag(assignment(budget, '0'), budget, '0');
  for (const [name, expected, invalid] of [
    [flag, 'false', 'falsey'],
    [flag, 'false', 'false true'],
    [flag, 'false', 'false/true'],
    [budget, '0', '01'],
    [budget, '0', '0.5'],
    [budget, '0', '0e1'],
    [budget, '0', ''],
  ]) {
    assert.throws(() => assertDocumentedFlag(assignment(name, invalid), name, expected), { code: 'ERR_ASSERTION' });
    assert.throws(() => assertDocumentedFlag(assignment(name, expected) + ' ' + assignment(name, invalid), name, expected), { code: 'ERR_ASSERTION' });
  }
});

test('runtime documentation specifies one consistent free-only inference gate', () => {
  const documentation = readFileSync(new URL('../../../AGENT_RUNTIME.md', import.meta.url), 'utf8');
  const flags = {
    GLORIFIER_REPOSITORY_AI_FREE_ONLY: 'true',
    GLORIFIER_REPOSITORY_PUBLIC_CODE_EGRESS: 'true',
    GLORIFIER_MONTHLY_AI_BUDGET_USD: '0',
    GLORIFIER_PAID_INFERENCE_AUTHORIZED: 'false',
    GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS: 'false'
  };
  for (const [flag, value] of Object.entries(flags)) {
    assertDocumentedFlag(documentation, flag, value);
  }
  assert.equal(getRepositoryFreeContributorPolicy({ env: flags, now: NOW }).authorized, true);
  assert.doesNotMatch(documentation, /all three owner-controlled environment flags must be explicitly set to `true`/);
  assert.match(documentation, /owner must verify that the complete mission objective and all context.*are public before egress/);
  assert.match(documentation, /mission-ID allowlist is not a privacy filter/);
  assert.match(documentation, /If any context is private, sensitive, unknown or changes after verification, do not authorize egress/);
});

test('does not expose provider API keys or secrets in contributor status', () => {
  const syntheticCanary = randomUUID();
  const env = {
    GLORIFIER_REPOSITORY_AI_FREE_ATTESTATIONS_JSON: JSON.stringify([
      attestation('gemini', 'vendor-free-tier', {
        evidenceUrl: 'https://ai.google.dev/gemini-api/docs/rate-limits',
        billingEnabled: false,
        modelFree: true
      })
    ]),
    GEMINI_API_KEY: syntheticCanary
  };
  const result = getRepositoryFreeContributorPolicy({
    env: { ...env, GLORIFIER_REPOSITORY_AI_FREE_ONLY: 'true', GLORIFIER_REPOSITORY_PUBLIC_CODE_EGRESS: 'true', GLORIFIER_MONTHLY_AI_BUDGET_USD: '0', GLORIFIER_PAID_INFERENCE_AUTHORIZED: 'false', GLORIFIER_ALLOW_EXTERNAL_DATA_EGRESS: 'false' },
    configuredProviders: [{ id: 'gemini', status: 'connected', models: ['gemini-free-model'] }],
    now: NOW
  });
  assert.equal(JSON.stringify(result).includes(syntheticCanary), false);
});


test('Mistral and Qwen promotional-credit attestations require a positive remaining grant', () => {
  for (const [providerId, evidenceUrl] of [
    ['mistral', 'https://console.mistral.ai/billing/'],
    ['qwen', 'https://dashscope.console.aliyun.com/billing'],
  ]) {
    const profile = getRepositoryFreeContributorPolicy({ env: {}, now: NOW }).providerProfiles.find((row) => row.providerId === providerId);
    assert.deepEqual(profile.freeModes, ['promotional-credits']);
    const funded = attestation(providerId, 'promotional-credits', {
      evidenceUrl,
      planName: 'Promotional API credits',
      billingEnabled: false,
      remainingFreeCreditsUsd: 0.25,
    });
    assert.equal(evaluateRepositoryProviderAttestation(providerId, funded, NOW).eligible, true);
    const legacy = evaluateRepositoryProviderAttestation(providerId, { ...funded, mode: 'vendor-free-tier' }, NOW);
    assert.equal(legacy.eligible, false);
    assert.ok(legacy.reasons.includes('unsupported-free-entitlement-mode'));
    for (const invalidGrant of [0, null, undefined, Number.NaN, -0.01]) {
      const result = evaluateRepositoryProviderAttestation(
        providerId,
        { ...funded, remainingFreeCreditsUsd: invalidGrant },
        NOW,
      );
      assert.equal(result.eligible, false);
      assert.match(result.reasons.join(' '), /positive promotional API credit grant/i);
    }
  }
});

test('OpenRouter fails closed when request ceilings are missing, null, zero, or unsafe', () => {
  const valid = attestation('openrouter', 'free-model', {
    evidenceUrl: 'https://openrouter.ai/pricing',
    modelId: 'meta-llama/llama-3.3-70b-instruct:free',
    planName: 'Free',
    billingEnabled: false,
    creditsPurchased: false,
    requestsPerMinute: 20,
    requestsPerDay: 50,
  });
  for (const override of [
    { requestsPerMinute: undefined },
    { requestsPerMinute: null },
    { requestsPerDay: undefined },
    { requestsPerDay: null },
    { requestsPerMinute: 0 },
    { requestsPerDay: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.equal(evaluateRepositoryProviderAttestation('openrouter', { ...valid, ...override }, NOW).eligible, false);
  }
});

test('Cloudflare Workers AI stays excluded without the approved authoritative billing-read mechanism', () => {
  const attestationValue = attestation('cloudflare_workers_ai', 'cloudflare-workers-free', {
    evidenceUrl: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
    planName: 'Free',
    authoritativeWorkersFreePlanRead: true,
    modelFree: true,
    accountQuotaHardCapEnforced: true,
  });
  assert.equal(evaluateRepositoryProviderAttestation('cloudflare_workers_ai', attestationValue, NOW).eligible, false);
});


test('attestation endpoint must match the provider host and local modes must use loopback HTTP only', () => {
  assert.equal(
    normalizeRepositoryProviderEndpoint('gemini', 'https://generativelanguage.googleapis.com/v1beta'),
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(
    normalizeRepositoryProviderEndpoint('ollama', 'http://127.0.0.1:11434/v1'),
    'http://127.0.0.1:11434/v1',
  );
  assert.equal(normalizeRepositoryProviderEndpoint('ollama', 'https://ollama.example/v1'), null);
  assert.equal(normalizeRepositoryProviderEndpoint('ollama', 'http://192.168.1.10:11434/v1'), null);
  assert.equal(normalizeRepositoryProviderEndpoint('gemini', 'https://api.openai.com/v1'), null);
  assert.equal(normalizeRepositoryProviderEndpoint('gemini', 'https://user@generativelanguage.googleapis.com'), null);
  assert.equal(normalizeRepositoryProviderEndpoint('gemini', 'https://generativelanguage.googleapis.com?redirect=1'), null);
});

test('owner attestation endpoint URL is required and normalized before provider eligibility', () => {
  const valid = attestation('gemini', 'vendor-free-tier', {
    evidenceUrl: 'https://ai.google.dev/gemini-api/docs/rate-limits',
    billingEnabled: false,
    modelFree: true,
  });
  assert.equal(evaluateRepositoryProviderAttestation('gemini', valid, NOW).eligible, true);
  const mismatch = evaluateRepositoryProviderAttestation(
    'gemini',
    { ...valid, endpointUrl: 'https://api.openai.com/v1' },
    NOW,
  );
  assert.equal(mismatch.eligible, false);
  assert.match(mismatch.reasons.join(' '), /provider-endpoint/i);
});


test('screens the combined provider conversation for split credentials and bearer tokens', () => {
  const githubToken = 'ghp_' + 'A'.repeat(24);
  assert.equal(isSafeRepositoryContributionInput([
    { role: 'system', content: 'Public repository maintenance.' },
    { role: 'user', content: githubToken.slice(0, 4) },
    { role: 'assistant', content: githubToken.slice(4) },
  ]), false);
  const bearer = 'Authorization: ' + 'Bearer ' + 'opaque-token-value-123456789';
  assert.equal(isSafeRepositoryContributionInput([
    { role: 'system', content: bearer.slice(0, 14) },
    { role: 'user', content: bearer.slice(14) },
  ]), false);
  assert.equal(isSafeRepositoryContributionInput([
    { role: 'user', content: 'x'.repeat(12_500) },
    { role: 'assistant', content: 'y'.repeat(12_500) },
  ]), false);
});

test('only exact owner-approved public mission IDs authorize mission-content egress', () => {
  const env = {
    GLORIFIER_REPOSITORY_PUBLIC_CONTENT_APPROVED_MISSION_IDS_JSON: JSON.stringify(['mission-public-1']),
  };
  assert.equal(isRepositoryMissionPublicContentApproved(env, 'mission-public-1'), true);
  assert.equal(isRepositoryMissionPublicContentApproved(env, 'mission-private-2'), false);
  assert.equal(isRepositoryMissionPublicContentApproved({}, 'mission-public-1'), false);
  assert.equal(isRepositoryMissionPublicContentApproved({
    GLORIFIER_REPOSITORY_PUBLIC_CONTENT_APPROVED_MISSION_IDS_JSON: '{"mission-public-1":true}',
  }, 'mission-public-1'), false);
});


test('invalid mission ID inputs are refused before accessing the approval setting', () => {
  let accesses = 0;
  const env = {
    get GLORIFIER_REPOSITORY_PUBLIC_CONTENT_APPROVED_MISSION_IDS_JSON() {
      accesses += 1;
      return JSON.stringify(['mission-public-1', 'a'.repeat(128)]);
    },
  };
  for (const invalid of [
    undefined, null, 42, true, [], ['mission-public-1'], Object('mission-public-1'),
    { toString: () => 'mission-public-1' }, '', '*', ' mission-public-1', 'mission-public-1/',
    'a'.repeat(129),
  ]) assert.equal(isRepositoryMissionPublicContentApproved(env, invalid), false);
  assert.equal(accesses, 0, 'invalid mission IDs must be rejected before parsing approvals');
  assert.equal(isRepositoryMissionPublicContentApproved(env, 'mission-public-1'), true);
  assert.equal(isRepositoryMissionPublicContentApproved(env, 'a'.repeat(128)), true);
  assert.equal(accesses, 2);
});

test('non-object approval environments cannot authorize public mission content', () => {
  const env = Object.assign(() => {}, {
    GLORIFIER_REPOSITORY_PUBLIC_CONTENT_APPROVED_MISSION_IDS_JSON: '["mission-public-1"]',
  });
  for (const invalid of [undefined, null, false, 42, 'mission-public-1', env]) {
    assert.deepEqual(listRepositoryApprovedMissionIds(invalid), []);
    assert.equal(isRepositoryMissionPublicContentApproved(invalid, 'mission-public-1'), false);
  }
});

test('the approved mission IDs are listed only when the whole setting is valid', () => {
  const list = (value) => listRepositoryApprovedMissionIds({
    GLORIFIER_REPOSITORY_PUBLIC_CONTENT_APPROVED_MISSION_IDS_JSON: value,
  });
  assert.deepEqual(list('["mission-1","mission-2"]'), ['mission-1', 'mission-2']);
  const hundred = Array.from({ length: 100 }, (_, index) => `mission-${index}`);
  assert.deepEqual(list(JSON.stringify(hundred)), hundred);
  for (const invalid of [
    undefined, '', '[]', 'null', 'mission-1', '["mission-1"', '{"mission-1":true}',
    '["mission-1",2]', '["mission-1","*"]', '["mission-1",""]',
    JSON.stringify([...hundred, 'mission-100']),
    JSON.stringify(['a'.repeat(128), ' '.repeat(8_000)]),
  ]) assert.deepEqual(list(invalid), [], String(invalid).slice(0, 40));
  assert.deepEqual(listRepositoryApprovedMissionIds(undefined), []);
});

test('requires the exact attested model ID to be present in the configured provider catalog', () => {
  const valid = attestation('gemini', 'vendor-free-tier', {
    evidenceUrl: 'https://ai.google.dev/gemini-api/docs/rate-limits',
    billingEnabled: false,
    modelFree: true,
  });
  const eligible = listEligibleRepositoryContributors({
    attestations: [valid],
    configuredProviders: [{ id: 'gemini', status: 'connected', models: ['different-model'] }],
    now: NOW,
  });
  assert.deepEqual(eligible, []);
});

test('a mission public-content approval can be revoked before a subsequent provider request', () => {
  const env = {
    GLORIFIER_REPOSITORY_PUBLIC_CONTENT_APPROVED_MISSION_IDS_JSON: JSON.stringify(['mission-revocable']),
  };
  assert.equal(isRepositoryMissionPublicContentApproved(env, 'mission-revocable'), true);
  env.GLORIFIER_REPOSITORY_PUBLIC_CONTENT_APPROVED_MISSION_IDS_JSON = '[]';
  assert.equal(isRepositoryMissionPublicContentApproved(env, 'mission-revocable'), false);
});


test('normalizes endpoint path separators with a bounded scan', () => {
  const source = readFileSync(new URL('./repository-contributor-policy.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('url.pathname.replace('), false);

  const repeatedSlashes = 'https://generativelanguage.googleapis.com/v1' + '/'.repeat(100_000);
  assert.equal(
    normalizeRepositoryProviderEndpoint('gemini', repeatedSlashes),
    'https://generativelanguage.googleapis.com/v1',
  );
});

test('Qwen accepts only supported workspace hosts and the compatible API path alongside DashScope', () => {
  const normalize = (url) => normalizeRepositoryProviderEndpoint('qwen', url);
  for (const region of ['cn-beijing', 'ap-southeast-1', 'ap-northeast-1', 'eu-central-1', 'us-east-1', 'cn-hongkong']) {
    const url = 'https://llm-123abc.' + region + '.maas.aliyuncs.com/compatible-mode/v1';
    assert.equal(normalize(url + '/'), url);
    assert.equal(normalizeRepositoryProviderEndpoint('deepseek', url), null);
  }
  assert.equal(normalize(PROVIDER_ENDPOINTS.qwen), PROVIDER_ENDPOINTS.qwen);
  const valid = 'https://llm-123abc.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1';
  for (const url of [
    valid.replace('https:', 'http:'), valid.replace('123abc', ''), valid.replace('llm-', 'trial.'),
    valid.replace('llm-123abc', 'trial'), valid.replace('llm-', 'extra.llm-'),
    valid.replace('ap-southeast-1', 'unlisted'), valid.replace('.com/', '.com.example/'),
    valid.replace('llm-', 'user@llm-'), valid.replace('.com/', '.com:8000/'),
    valid.replace('compatible-mode', 'api'), valid + '/chat/completions', valid + '?x=1', valid + '#x',
  ]) assert.equal(normalize(url), null, url);
});

test('Qwen advertises only the grant that its free-only evaluator accepts', () => {
  const policy = getRepositoryFreeContributorPolicy({ env: {}, now: NOW });
  const qwen = policy.providerProfiles.find((profile) => profile.providerId === 'qwen');
  assert.deepEqual(qwen.freeModes, ['promotional-credits']);
  const unapproved = attestation('qwen', 'vendor-free-tier', {
    evidenceUrl: 'https://dashscope.console.aliyun.com/billing', billingEnabled: false,
  });
  assert.equal(evaluateRepositoryProviderAttestation('qwen', unapproved, NOW).eligible, false);
});

test('Qwen keeps shared API hosts separate from interactive plans and arbitrary subdomains', () => {
  const normalize = (url) => normalizeRepositoryProviderEndpoint('qwen', url);
  for (const host of ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com',
    'dashscope-us.aliyuncs.com', 'cn-hongkong.dashscope.aliyuncs.com']) {
    const url = 'https://' + host + '/compatible-mode/v1';
    assert.equal(normalize(url), url);
    assert.equal(normalize('https://other.' + host + '/compatible-mode/v1'), null);
    assert.equal(normalize('https://' + host + '/apps/anthropic'), null);
  }
  assert.equal(normalize('https://coding-intl.dashscope.aliyuncs.com/v1'), null);
  assert.equal(normalize('https://coding-intl.dashscope.aliyuncs.com/compatible-mode/v1'), null);
  const grant = attestation('qwen', 'promotional-credits', {
    evidenceUrl: 'https://modelstudio.console.alibabacloud.com/',
    billingEnabled: false, remainingFreeCreditsUsd: 0.1,
  });
  assert.equal(evaluateRepositoryProviderAttestation('qwen', grant, NOW).eligible, true);
  assert.equal(evaluateRepositoryProviderAttestation('qwen', { ...grant, billingEnabled: true }, NOW).eligible, false);
});
