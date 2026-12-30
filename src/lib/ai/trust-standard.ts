import { inspectGatsControl } from './gats-local-assurance';

export const GLORIFIER_AI_TRUST_STANDARD_VERSION = 'GATS-0.2';

function freezeDeclaration<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeDeclaration(child);
    Object.freeze(value);
  }
  return value;
}

export const glorifierAiTrustStandard = freezeDeclaration({
  id: 'GATS',
  name: 'GLORIFIER AI Trust Standard',
  version: GLORIFIER_AI_TRUST_STANDARD_VERSION,
  status: 'framework-draft',
  statement: 'A machine-readable control framework for model identity, capability boundaries, evidence integrity, multi-model verification, rogue-model defense, human authority, auditability, and economic truth.',
  notIsoCertified: true,
  controls: [
    { id: 'GATS-001', name: 'Model Identity', requirement: 'Every observed model must be identified by provider and model name and recorded in the trust registry.' },
    { id: 'GATS-002', name: 'Trust State', requirement: 'Models have an explicit lifecycle state; quarantined models cannot execute through the governed orchestrator.' },
    { id: 'GATS-003', name: 'Capability Boundaries', requirement: 'Model/provider routing is capability-aware and must not silently expand privileges.' },
    { id: 'GATS-004', name: 'Evidence Integrity', requirement: 'Claims presented as verified require traceable source evidence.' },
    { id: 'GATS-005', name: 'Multi-Model Verification', requirement: 'Material disagreement between independent model responses is surfaced for reconciliation and human review.' },
    { id: 'GATS-006', name: 'Rogue-Model Defense', requirement: 'Security events can degrade or quarantine models based on defined risk thresholds.' },
    { id: 'GATS-007', name: 'Human Authority', requirement: 'Consequential and irreversible actions remain subject to human authorization.' },
    { id: 'GATS-008', name: 'Auditability', requirement: 'Trust changes, security events, evidence, approvals, and consequential actions must be auditable.' },
    { id: 'GATS-009', name: 'Economic Truth', requirement: 'Estimated value, market value, contracts, invoices, payments, and verified revenue remain distinct states.' },
    { id: 'GATS-010', name: 'Connection-to-Action Governance', requirement: 'External connections, credentials, capabilities, agents, evidence, and actions are linked through explicit authorization boundaries.' }
  ],
  lifecycle: ['observe', 'probation', 'trusted', 'degraded', 'quarantined', 'human-reviewed'],
  economicTruthRules: {
    estimatedIsNotRevenue: true,
    marketValueIsNotRevenue: true,
    missingEvidenceIsNotZero: true,
    verifiedRevenueRequiresEvidence: true
  },
  governance: {
    humanAuthority: true,
    irreversibleActionsApprovalGated: true,
    autonomousTradingDisabled: true,
    autonomousFundMovementDisabled: true,
    autonomousContractingDisabled: true
  },
  certification: {
    programName: 'GLORIFIER Certified AI Trust',
    currentClaim: 'Internal assessment only; full conformance is not established',
    isoCertificationClaimAllowed: false
  }
} as const);

export function getGlorifierAiTrustStandard() {
  return glorifierAiTrustStandard;
}

export function getGlorifierAiTrustControls() {
  return glorifierAiTrustStandard.controls;
}

// This read-only report has no trusted receipt importer. These are release
// acceptance gates, not action grants, fixture results, or statements that an
// external environment is unavailable. Keep them blocked until qualifying
// authenticated evidence is actually evaluated.
function releaseAssurance() {
  const gates = [
    { id: 'live-provider-acceptance', requiredEvidence: [
      'Exact deployed revision and requested/served model identity for each authorized route',
      'Account-specific zero-cost limits, sanitized receipt and completion/usage evidence',
      'Isolated expiry, revocation, degradation, cancellation and withheld-output checks',
    ] },
    { id: 'postgresql-durability', requiredEvidence: [
      'Isolated real PostgreSQL concurrent state transitions, atomic event rollback and restart readback',
      'Revocation and containment during governed execution, independently attributable receipts',
    ] },
    { id: 'cross-language-parity', requiredEvidence: [
      'Shared contract fixtures executed by each actual applicable native/polyglot implementation',
      'Equivalent trust, capability, containment and conformance results; explicit missing counterpart gaps',
    ] },
    { id: 'independent-verification', requiredEvidence: [
      'Independent eligible reviewer and qualifying exact-revision evidence, not implementation-owned tests',
      'Authenticated live, runtime, recovery and audit results with unresolved findings preserved',
    ] },
  ].map(gate => ({ ...gate, status: 'NOT_VERIFIED' as const, receipt: null }));
  return { status: 'BLOCKED' as const, gates, executionAuthorized: false as const };
}

/**
 * Running bounded synthetic invariants is useful evidence, not a deployment
 * attestation, independent verification, or authorization grant. The endpoint
 * accepts no caller-supplied evidence and emits no secrets or provider data.
 */
export function evaluateGlorifierAiTrustConformance() {
  const checkedAt = new Date().toISOString();
  const results = glorifierAiTrustStandard.controls.map(control => {
    const observation = inspectGatsControl(control.id, checkedAt);
    const failed = observation.checks.some(check => check.result === 'failed');
    const localStatus = failed ? 'FAILED' : observation.checks.length ? 'PASSED' : 'NOT_OBSERVED';
    return {
      ...control, ...observation,
      standardVersion: glorifierAiTrustStandard.version,
      verificationMethod: 'local deterministic invariant probes, not full-control acceptance',
      // Source locators are already provided above; they are not receipts.
      evidenceReferences: [] as string[],
      evidenceClasses: {
        declaration: { status: 'DECLARED' as const },
        localInvariant: { status: localStatus, checkedAt },
        fixtureIntegration: { status: 'NOT_OBSERVED' as const, receipt: null },
        liveRuntime: { status: 'NOT_OBSERVED' as const, receipt: null },
        independentVerification: { status: 'NOT_OBSERVED' as const, receipt: null },
      },
      testResults: { passed: observation.checks.filter(check => check.result === 'passed').length,
        failed: observation.checks.filter(check => check.result === 'failed').length,
        skipped: 0, scope: 'synthetic-local-invariant' },
      runtimeResults: null,
      localObservationTimestamp: checkedAt,
      verificationTimestamp: null,
      evidenceFreshness: 'not-established' as const,
      independentVerifier: null,
      gitCommitSha: null,
    };
  });
  // Full-control counts are derived from qualifying statuses, not from the
  // 10 declared identifiers or the number of scoped probes. This evaluator
  // does not have authenticated deployed-revision/independent evidence.
  const countStatus = (statuses: readonly string[]) => results.filter(result => statuses.includes(result.status)).length;
  const localProbePassCount = results.filter(result => result.checks.length > 0 && result.checks.every(check => check.result === 'passed')).length;
  return {
    standardId: glorifierAiTrustStandard.id,
    evidenceSemanticsVersion: 1,
    releaseAssurance: releaseAssurance(),
    version: glorifierAiTrustStandard.version,
    status: results.some(result => result.status === 'FAILED') ? 'checks-failed' : 'assessment-incomplete',
    implementedCount: countStatus(['IMPLEMENTED_UNVERIFIED', 'VERIFIED_OFFLINE', 'VERIFIED_LIVE', 'INDEPENDENTLY_VERIFIED']),
    partiallyImplementedCount: countStatus(['PARTIALLY_IMPLEMENTED']),
    localProbePassCount,
    runtimeEnforcedCount: countStatus(['VERIFIED_LIVE', 'INDEPENDENTLY_VERIFIED']),
    offlineVerifiedCount: countStatus(['VERIFIED_OFFLINE']),
    liveVerifiedCount: countStatus(['VERIFIED_LIVE']),
    independentVerifiedCount: countStatus(['INDEPENDENTLY_VERIFIED']),
    controlCount: results.length,
    executionAuthorized: false as boolean,
    controls: results,
    disclaimer: 'Scoped local checks are not full control verification, deployed revision evidence, runtime authorization or ISO or third-party certification.',
  };
}
