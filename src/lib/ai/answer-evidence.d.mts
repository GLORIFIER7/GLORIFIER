export type AnswerAgreementEvidence = {
  agreementStatus: 'INVALID_EVIDENCE' | 'INSUFFICIENT_EVIDENCE' | 'EXACT_AGREEMENT' | 'DISAGREEMENT';
  agreementRatio: number | null;
  comparedProviderCount: number;
  completedProviderCount: number;
  pairCount: number;
  matchingPairCount: number;
  comparisonMethod: 'exact-text';
  consensusRequiresHumanReview: true;
  verified: false;
  authorization: false;
};
export function evaluateAnswerAgreement(input: unknown): AnswerAgreementEvidence;
