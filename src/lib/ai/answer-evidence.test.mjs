import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateAnswerAgreement } from './answer-evidence.mjs';

const response = (provider, text, completion = { status: 'complete', reason: 'stop' }) => ({ provider, text, completion });
const compare = (responses, expectedProviderCount = responses.length) => evaluateAnswerAgreement({ expectedProviderCount, responses });

test('zero, single, missing or incomplete provider responses have no agreement ratio', () => {
  for (const evidence of [compare([]), compare([response('meta', 'x')]), compare([response('meta', 'x')], 2),
    compare([response('meta', 'x'), response('openai', 'x', { status: 'unknown', reason: 'unreported' })]),
    compare([response('meta', 'x'), response('openai', 'x', { status: 'complete', reason: 'max_output_tokens' })]),
    compare([response('meta', 'x'), response('openai', ' ')])]) {
    assert.equal(evidence.agreementStatus, 'INSUFFICIENT_EVIDENCE');
    assert.equal(evidence.agreementRatio, null);
    assert.equal(evidence.consensusRequiresHumanReview, true);
    assert.equal(evidence.authorization, false);
  }
});

test('even identical responses from distinct providers are not factual verification', () => {
  const evidence = compare([response('meta', 'synthetic matched fact'), response('openai', 'synthetic matched fact')]);
  assert.equal(evidence.agreementStatus, 'EXACT_AGREEMENT');
  assert.equal(evidence.agreementRatio, 1);
  assert.equal(evidence.verified, false);
  assert.equal(evidence.consensusRequiresHumanReview, true);
  assert.equal(evidence.authorization, false);
  assert.doesNotMatch(JSON.stringify(evidence), /synthetic matched fact/);
});

test('disagreement is exact and pairwise; whitespace is not normalized', () => {
  const evidence = compare([response('meta', 'x'), response('openai', 'x'), response('gemini', ' x')]);
  assert.equal(evidence.agreementStatus, 'DISAGREEMENT');
  assert.equal(evidence.agreementRatio, 1 / 3);
  assert.equal(evidence.pairCount, 3);
  assert.equal(evidence.matchingPairCount, 1);
  assert.equal(evidence.verified, false);
});

test('duplicates and malformed or oversized evidence fail closed', () => {
  for (const evidence of [compare([response('meta', 'x'), response('meta', 'x')]),
    compare([response('meta', 'x'.repeat(24_001))]), compare([response('META', 'x')]),
    compare([response('meta', 'x')], 0), compare([], 17), compare([], Infinity),
    evaluateAnswerAgreement(null), evaluateAnswerAgreement({ expectedProviderCount: 2, responses: 'bad' })]) {
    assert.equal(evidence.agreementStatus, 'INVALID_EVIDENCE');
    assert.equal(evidence.agreementRatio, null);
    assert.equal(evidence.authorization, false);
    assert.equal(evidence.verified, false);
  }
});

test('untrusted evidence accessor and proxy traps are not invoked', () => {
  let touched = false;
  const trap = () => { touched = true; throw Error('proxy trap'); };
  const response = {provider:'openai',text:'fixture',completion:{status:'complete',reason:'stop'}};
  const proxy = new Proxy(response,{get:trap,ownKeys:trap,getOwnPropertyDescriptor:trap});
  const accessor = {...response,get text(){return trap();}};
  for(const item of [proxy,accessor]) {
    const result = evaluateAnswerAgreement({expectedProviderCount:1,responses:[item]});
    assert.equal(result.agreementStatus,'INVALID_EVIDENCE');
  }
  assert.equal(touched,false);
});
