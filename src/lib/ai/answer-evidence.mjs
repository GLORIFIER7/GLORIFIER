/** Bounded exact-text comparison of already-returned provider observations.
 *  This is not semantic agreement, factual accuracy, provenance or authorization.
 *  It does not call providers, interpret output as instructions or retain answer text.
 */
import { types } from 'node:util';

const ownData = (value, key) => {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field && Object.hasOwn(field, 'value') ? field.value : undefined;
};

const MAX_PROVIDERS = 16;
const MAX_ANSWER_CHARS = 24_000;
const PROVIDER_ID = /^[a-z][a-z0-9_-]{0,63}$/;

export function evaluateAnswerAgreement(input) {
  const base = {
    agreementRatio: null,
    comparedProviderCount: 0,
    completedProviderCount: 0,
    pairCount: 0,
    matchingPairCount: 0,
    comparisonMethod: 'exact-text',
    consensusRequiresHumanReview: true,
    verified: false,
    authorization: false,
  };
  const expected = ownData(input, 'expectedProviderCount');
  const responses = ownData(input, 'responses');
  if (!Number.isInteger(expected) || expected < 0 || expected > MAX_PROVIDERS
    || types.isProxy(responses) || !Array.isArray(responses) || Object.getPrototypeOf(responses) !== Array.prototype
    || responses.length > expected || Reflect.ownKeys(responses).length !== responses.length + 1) {
    return { ...base, agreementStatus: 'INVALID_EVIDENCE' };
  }

  const providers = new Set();
  const completed = [];
  for (let i = 0; i < responses.length; i++) {
    const response = ownData(responses, String(i));
    const provider = ownData(response, 'provider');
    const text = ownData(response, 'text');
    const completion = ownData(response, 'completion');
    if (typeof provider !== 'string' || !PROVIDER_ID.test(provider) || providers.has(provider)
      || typeof text !== 'string' || text.length > MAX_ANSWER_CHARS) {
      return { ...base, agreementStatus: 'INVALID_EVIDENCE' };
    }
    providers.add(provider);
    if (ownData(completion, 'status') === 'complete' && ownData(completion, 'reason') === 'stop'
      && text.trim().length > 0) completed.push(text);
  }
  if (expected < 2 || completed.length !== expected) {
    return { ...base, completedProviderCount: completed.length, agreementStatus: 'INSUFFICIENT_EVIDENCE' };
  }

  let matchingPairCount = 0;
  const pairCount = expected * (expected - 1) / 2;
  for (let i = 0; i < completed.length; i++) {
    for (let j = i + 1; j < completed.length; j++) {
      // Preserve whitespace, casing, punctuation and code differences.
      if (completed[i] === completed[j]) matchingPairCount++;
    }
  }
  return {
    ...base,
    agreementStatus: matchingPairCount === pairCount ? 'EXACT_AGREEMENT' : 'DISAGREEMENT',
    agreementRatio: matchingPairCount / pairCount,
    comparedProviderCount: completed.length,
    completedProviderCount: completed.length,
    pairCount,
    matchingPairCount,
  };
}
