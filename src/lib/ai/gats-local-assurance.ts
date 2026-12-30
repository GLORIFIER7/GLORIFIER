// Non-mutating local assurance probes. No user-supplied evidence, external I/O,
// provider invocation, credential access, database queries, or authorization.
import { createHash } from 'node:crypto';
import { authorizeCapability } from '../capability-authorization';
import { isConnectionAuthorizationCurrent, matchesAgentTaskApprovalScope } from '../connection-approval';
import { validateClaimReview } from '../governance/geas-claim-verification';
import { evaluateGeasPolicy, evaluateGeasPolicyPreview } from '../governance/geas-policy-engine';
import { isProvenanceEventIntact, type ProvenanceEvent } from '../governance/provenance';
import { canMarkGLRSettled } from '../glr-economic-layer';
import { evaluateAnswerAgreement } from './answer-evidence.mjs';
import { servedModelEvidence } from './completion';
import { modelCanRun, type ModelTrustRecord } from './model-trust';

type Probe = { id: string; method: string; check: () => boolean };
type Definition = {
  implementationLocations: readonly string[];
  enforcementLocations: readonly string[];
  remainingBlockers: readonly string[];
  probes: readonly Probe[];
};

const trustFixture = (status: ModelTrustRecord['status']): ModelTrustRecord => ({
  id: 'fixture-model', provider: 'fixture', model: 'fixture-v1', status,
  riskScore: 0, capabilityScore: 50, violationCount: 0,
  lastSeenAt: '2026-01-01T00:00:00.000Z', metadata: {},
});

const controls: Readonly<Record<string, Definition>> = {
  'GATS-001': {
    implementationLocations: ['src/lib/ai/completion.ts', 'src/lib/ai/model-trust.ts', 'src/lib/ai/registry.ts'],
    enforcementLocations: ['src/lib/ai/orchestrator.ts', 'scripts/live-ai-inference-verification.mjs'],
    remainingBlockers: ['Canonical served identity and version receipts from all 16 live provider routes; authorized zero-cost access.'],
    probes: [{ id: 'served-identity', method: 'Requested, substituted and unreported identity remain distinct', check: () =>
      servedModelEvidence('fixture-v1', 'fixture-v1').servedModelVerification === 'matches'
      && servedModelEvidence('fixture-v1', 'fixture-v2').servedModelVerification === 'differs'
      && servedModelEvidence('fixture-v1', undefined).servedModelVerification === 'unreported' }],
  },
  'GATS-002': {
    implementationLocations: ['src/lib/ai/model-trust.ts'],
    enforcementLocations: ['src/lib/ai/orchestrator.ts'],
    remainingBlockers: ['Durable lifecycle and expiry/reinstatement tests after restart; gate every registry/adapter, fallback and delegated route.'],
    probes: [{ id: 'quarantine-refusal', method: 'Local trust predicate rejects absent, unknown, degraded and quarantined states', check: () =>
      modelCanRun(null) === false && modelCanRun(trustFixture('unknown')) === false
      && modelCanRun(trustFixture('degraded')) === false && modelCanRun(trustFixture('quarantined')) === false
      && modelCanRun(trustFixture('probation')) === true }],
  },
  'GATS-003': {
    implementationLocations: ['src/lib/capability-authorization.ts', 'src/lib/ai/agent-harness-tool-gate.ts'],
    enforcementLocations: ['src/lib/ai/agent-harness-tool-gate.ts', 'src/lib/autopilot-execution-fabric.ts'],
    remainingBlockers: ['Per-model, per-agent, tenant, budget, network and revocation tests across all execution paths.'],
    probes: [{ id: 'unknown-capability', method: 'Unknown capabilities denied by existing authorization function', check: () =>
      authorizeCapability({ capability: 'fixture.unregistered', humanApproved: true }).allowed === false }],
  },
  'GATS-004': {
    implementationLocations: ['src/lib/governance/geas-claim-verification.ts', 'src/lib/autopilot-evidence-verifier.ts'],
    enforcementLocations: ['src/lib/governance/geas-claim-verification.ts', 'src/lib/autopilot-evidence-verifier.ts'],
    remainingBlockers: ['Authenticated independent source/reviewer and fresh qualifying durable evidence for each accepted claim.'],
    probes: [{ id: 'unsupported-claim', method: 'Missing source/review evidence cannot be admitted', check: () => {
      const result = validateClaimReview({}, { version: 'fixture', sources: [] }, Date.parse('2026-01-01T00:00:00Z'));
      return !result.recordIntegrityAdmitted && result.evidenceRef === null && result.semanticTruthStatus === 'not-verified';
    } }],
  },
  'GATS-005': {
    implementationLocations: ['src/lib/ai/answer-evidence.mjs'],
    enforcementLocations: ['src/lib/ai/orchestrator.ts', 'src/lib/ai/model-council-execution.mjs'],
    remainingBlockers: ['Prove underlying model/provider independence beyond labels; semantic adjudication and authenticated verifier receipts.'],
    probes: [{ id: 'material-disagreement', method: 'Distinct completed answers are compared but not declared proof', check: () => {
      const result = evaluateAnswerAgreement({ expectedProviderCount: 2, responses: [
        { provider: 'fixture-a', text: 'A', completion: { status: 'complete', reason: 'stop' } },
        { provider: 'fixture-b', text: 'B', completion: { status: 'complete', reason: 'stop' } },
      ] });
      return result.agreementStatus === 'DISAGREEMENT' && result.agreementRatio === 0 && result.consensusRequiresHumanReview && !result.verified && !result.authorization;
    } }],
  },
  'GATS-006': {
    implementationLocations: ['src/lib/ai/model-trust.ts', 'src/lib/ai/agent-harness-tool-gate.ts'],
    enforcementLocations: ['src/lib/ai/orchestrator.ts', 'src/lib/ai/agent-harness-tool-gate.ts'],
    remainingBlockers: ['Prove durable anomaly escalation, quarantine enforcement and recovery across all routes with isolated negative tests.'],
    probes: [{ id: 'untrusted-actor', method: 'Invalid actor cannot authorize an action through the GEAS preview', check: () => {
      const result = evaluateGeasPolicyPreview({ actorType: 'fixture-untrusted', risk: 'low', action: 'fixture' });
      return result.decision === 'deny' && !result.executionAuthorized
        && !modelCanRun({ ...trustFixture('trusted'), riskScore: 80 })
        && !modelCanRun({ ...trustFixture('trusted'), violationCount: 3 });
    } }],
  },
  'GATS-007': {
    implementationLocations: ['src/lib/governance/geas-policy-engine.ts', 'src/lib/capability-authorization.ts', 'src/lib/connection-approval.ts'],
    enforcementLocations: ['src/lib/ai/agent-harness-tool-gate.ts', 'src/lib/autopilot-execution-fabric.ts'],
    remainingBlockers: ['Exact scoped human approval, separation of duties, revocation and emergency stop across all live actions.'],
    probes: [{ id: 'consequential-approval', method: 'Irreversible actions and production capability require approval', check: () =>
      evaluateGeasPolicy({ actorType: 'agent', action: 'fixture', risk: 'critical', externallyIrreversible: true }).decision === 'require_approval'
      && authorizeCapability({ capability: 'deploy.production', humanApproved: false }).allowed === false }],
  },
  'GATS-008': {
    implementationLocations: ['src/lib/governance/provenance.ts', 'src/lib/connection-registry.ts'],
    enforcementLocations: ['src/lib/governance/provenance.ts'],
    remainingBlockers: ['Actual persisted authenticated audit chains, export/restore, restart consistency, retention and independent anchor verification.'],
    probes: [{ id: 'tampered-audit-event', method: 'Known canonical fixture hash detects modified payload', check: () => {
      // Fixed canonical reference independent of the production canonicalizer.
      const canonical = '{"actorId":"fixture","createdAt":"2026-01-01T00:00:00.000Z","id":"fixture","payload":{"count":1},"previousHash":null,"sequence":1,"type":"observation"}';
      const event: ProvenanceEvent = {
        id: 'fixture', sequence: 1, type: 'observation', actorId: 'fixture', payload: { count: 1 },
        previousHash: null, createdAt: '2026-01-01T00:00:00.000Z',
        eventHash: createHash('sha256').update(canonical).digest('hex'),
      };
      return isProvenanceEventIntact(event) && !isProvenanceEventIntact({ ...event, payload: { count: 2 } });
    } }],
  },
  'GATS-009': {
    implementationLocations: ['src/lib/glr-economic-layer.ts', 'src/lib/governance/outcome-evidence-gates.ts'],
    enforcementLocations: ['src/lib/glr-economic-layer.ts', 'src/lib/governance/geas-policy-engine.ts'],
    remainingBlockers: ['Authentic independent invoice, settlement, refund and provider billing reconciliation; actual verified profitability and cost per task.'],
    probes: [{ id: 'unverified-revenue', method: 'No verified external settlement does not become settled revenue', check: () =>
      canMarkGLRSettled({ humanAuthorized: true, settlementTxRef: 'fixture', evidenceRef: 'fixture', externallyVerified: false }).settled === false
      && evaluateGeasPolicy({ actorType: 'agent', action: 'report revenue', risk: 'low', verifiedRevenue: true, evidenceVerified: false }).decision === 'deny' }],
  },
  'GATS-010': {
    implementationLocations: ['src/lib/connection-approval.ts', 'src/lib/connection-registry.ts', 'src/lib/capability-authorization.ts'],
    enforcementLocations: ['server.ts', 'src/lib/ai/agent-harness-tool-gate.ts'],
    remainingBlockers: ['Observe authenticated connection, credential, principal, task, action and grant linkage with expiry/revocation and transactional recovery.'],
    probes: [{ id: 'connection-not-permission', method: 'Tool invocation still needs scoped capability approval; local predicate only', check: () =>
      authorizeCapability({ capability: 'tool.invoke', humanApproved: false }).allowed === false
      && !isConnectionAuthorizationCurrent({ status: 'authorized', expiresAt: '2026-01-01T00:00:00Z' }, Date.parse('2026-01-01T00:00:00Z'))
      && !matchesAgentTaskApprovalScope(['research'], 'deploy.production') }],
  },
};

export function inspectGatsControl(id: string, checkedAt: string) {
  const definition = Object.hasOwn(controls, id) ? controls[id] : undefined;
  if (!definition) return {
    status: 'NOT_IMPLEMENTED', implementationLocations: [], enforcementLocations: [],
    checks: [], remainingBlockers: ['No mapped implementation or qualifying evidence.'],
  } as const;
  const checks = definition.probes.map(probe => {
    let result: 'passed' | 'failed' = 'failed';
    try { if (probe.check() === true) result = 'passed'; } catch { /* A failed check cannot emit secrets or pass. */ }
    return { id: probe.id, method: probe.method, result, scope: 'synthetic-local-invariant' as const, checkedAt };
  });
  return {
    status: checks.some(check => check.result === 'failed') ? 'FAILED' as const :
      checks.length ? 'PARTIALLY_IMPLEMENTED' as const : 'IMPLEMENTED_UNVERIFIED' as const,
    implementationLocations: [...definition.implementationLocations],
    enforcementLocations: [...definition.enforcementLocations],
    checks,
    remainingBlockers: [...definition.remainingBlockers],
  };
}
