import { stripHtmlTags } from '../linear-string.js';
import { createHash, randomUUID } from 'node:crypto';
import { getPostgresPool } from '../db/postgres';
import { applySchema } from '../db/schema-setup';
import { GLORIFIER_ARCHITECTURE_MODEL } from './glorifier-architecture';
import type {
  IndependentVerificationEvidence as ReconciliationVerificationEvidence,
  ReconciliationStatus,
  StateEvidence as ReconciliationStateEvidence,
} from './geas-architecture-reconciliation';

export type ArchitectureDomain =
  | 'enterprise-architecture'
  | 'cloud'
  | 'ai'
  | 'data'
  | 'cybersecurity'
  | 'networking'
  | 'software'
  | 'platform-engineering'
  | 'observability'
  | 'reliability'
  | 'finops'
  | 'iot'
  | 'edge'
  | 'blockchain'
  | 'integration'
  | 'governance'
  | 'emerging-technology';

export type EvidenceClass = 'observed-fact' | 'analysis' | 'recommendation';
export type DriftStatus = 'aligned' | 'partial' | 'drift' | 'unknown';
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type EvidenceStatus = 'source-available' | 'content-matched' | 'claim-supported' | 'not-observed' | 'unavailable';
export type ArchitectureState = 'desired' | 'declared' | 'deployed' | 'observed' | 'verified';
export type EvidenceSensitivity = 'public' | 'internal' | 'confidential' | 'restricted';

export interface EvidenceGovernance { sensitivity: EvidenceSensitivity; retentionDays: number; disclosure: 'full' | 'redacted' | 'selective'; minimizationRequired: boolean; }
export interface AgentTelemetryContract { version: 'GEAS-OTEL-GENAI-1'; operation: 'create_agent' | 'invoke_agent' | 'execute_tool' | 'invoke_workflow' | 'plan'; traceId: string; agentId: string; provider?: string; model?: string; tool?: string; policyDecisionRef?: string; evidenceRefs: string[]; }
export interface FinOpsEvidenceContract { specification: 'FOCUS-1.4'; workloadId: string; provider: string; usageQuantity?: number; usageUnit?: string; billedCost?: number; currency?: string; invoiceRef?: string; billingPeriod?: string; commitmentRef?: string; verifiedOutcomeRef?: string; }
export interface ArchitectureReconciliationContract {
  resourceId: string;
  desired: Record<string, unknown>;
  declared: Record<string, unknown>;
  deployed: Record<string, unknown>;
  observed: Record<string, unknown>;
  verified: Record<string, unknown>;
  status: ReconciliationStatus;
  /** Optional independent attestation; it is not trusted until an injected verifier authenticates it. */
  verificationEvidence?: ReconciliationVerificationEvidence;
  /** Aggregate references are traceability-only; every state also needs snapshot-bound evidence. */
  evidenceRefs: string[];
  evidenceByState: Record<ArchitectureState, ReconciliationStateEvidence>;
}

export interface ArchitectureSource {
  id: string;
  authority: string;
  domain: ArchitectureDomain;
  url: string;
  patternIds: string[];
  cadenceHours: number;
  /** Claim types explicitly permitted by the authoritative source registry. */
  claimsAllowed: string[];
}

export interface ClaimSupportAttestation {
  /** Integrity reference returned by the claim-review record validator. */
  evidenceRef: string;
  claimId: string;
  /** Claim type checked against the source registry's claimsAllowed policy. */
  claimType: string;
  /** The exact architecture pattern this claim review supports. */
  patternId: string;
  sourceId: string;
  sourceRegistryVersion: string;
  sourceContentHash: string;
  supportingExcerptHash: string;
  /** Authenticated reviewer identity reference, not a display name. */
  reviewerIdentityRef: string;
  /** Independent semantic-verifier attestation reference. */
  semanticVerifierRef: string;
  observedAt: string;
  validUntil: string;
  decision: 'supported';
}

/**
 * Trusted adapter must resolve evidenceRef to the exact claim-review record and verify its
 * claimId/claimType, source-policy digest, reviewer identity, and independent semantic verdict.
 * The deterministic admission gate separately enforces source claimsAllowed and pattern binding.
 */
export type ClaimSupportAuthenticator = (
  attestation: Readonly<ClaimSupportAttestation>,
) => boolean;

export interface SourceObservation {
  sourceId: string;
  ok: boolean;
  status: number | null;
  contentHash: string | null;
  observedAt: string;
  finalUrl?: string;
  etag?: string | null;
  lastModified?: string | null;
  reusedCachedObservation?: boolean;
  revalidatedNotModified?: boolean;
  evidenceExcerpt: string | null;
  evidenceStatus: EvidenceStatus;
  /** Optional claim-level attestation; never trusted without the injected authenticator. */
  claimSupportAttestation?: ClaimSupportAttestation;
  error?: string;
}

export interface CachedSourceObservation {
  observed_at: string | Date;
  ok: boolean;
  status: number | null;
  content_hash: string | null;
  evidence_excerpt: string | null;
  evidence_status: EvidenceStatus;
  error?: string | null;
  final_url?: string | null;
  etag?: string | null;
  last_modified?: string | null;
  source_url?: string | null;
}

export interface ArchitecturePattern {
  id: string;
  title: string;
  domain: ArchitectureDomain;
  evidenceClass: EvidenceClass;
  sourceId: string;
  evidenceUrl: string;
  evidenceExcerpt: string;
  pattern: string;
  GLORIFIERMapping: string;
  controlIds: string[];
  lastReviewed: string;
  evidenceGovernance?: EvidenceGovernance;
}

export interface ArchitectureControl {
  id: string;
  name: string;
  family: string;
  requirement: string;
  enforcement: 'observe' | 'gate' | 'human-approval';
  irreversibleChangeAllowed: false;
}

export interface DriftFinding {
  id: string;
  controlId: string;
  status: DriftStatus;
  severity: RiskLevel;
  intended: string;
  observed: string;
  evidenceRefs: string[];
  recommendation: string;
  createdAt: string;
}

export interface ArchitectureEvidence {
  id: string;
  sourceId: string;
  sourceUrl: string;
  observedAt: string;
  contentHash: string;
  excerpt: string;
  evidenceClass: EvidenceClass;
  sourceStatus: number;
  /** Source-declared discovery associations; they do not establish claim support. */
  patternIds: string[];
}

export interface ArchitectureScanResult {
  scanId: string;
  repositoryRevision: string;
  startedAt: string;
  completedAt: string;
  sources: SourceObservation[];
  evidence: ArchitectureEvidence[];
  patterns: ArchitecturePattern[];
  drift: DriftFinding[];
  recommendations: string[];
  coverage: Record<
    ArchitectureDomain,
    {
      /** Configured source observations attempted for this domain. */
      sources: number;
      availableSources: number;
      unavailableSources: number;
      discoveredPatterns: number;
      analysisPatterns: number;
      claimSupportedPatterns: number;
      recommendationPatterns: number;
      status: 'source-unavailable' | 'discovery-covered' | 'no-discovered-pattern';
    }
  >;
  irreversibleChangesExecuted: false;
  architectureStateModel: ArchitectureState[];
  sourcePolicyVersion: 'GEAS-AUTHORITY-2';
}

export interface AgentIdentityContract {
  identityType: 'human' | 'agent' | 'service' | 'provider' | 'execution';
  subject: string;
  issuer?: string;
  audience?: string;
  scope: string[];
  delegatedFrom?: string;
  expiresAt?: string;
  revocationRef?: string;
  keyBinding?: string;
}

export interface TokenLifecycleContract {
  issuer: string;
  audience: string;
  scope: string[];
  issuedAt: string;
  expiresAt: string;
  keyId?: string;
  verificationRequired: boolean;
  replayProtectionRequired: boolean;
  revocationRef?: string;
}

export interface GovernedActionEvidencePackage {
  id: string;
  actorIdentity: string;
  authorityRef: string;
  capability: string;
  policyDecisionRef: string;
  actionHash: string;
  executionIdentity: string;
  provider?: string;
  model?: string;
  tool?: string;
  traceId?: string;
  evidenceRefs: string[];
  outcomeRef?: string;
  economicImpactRef?: string;
  verificationStatus: 'UNKNOWN' | 'VERIFIED' | 'PARTIALLY_VERIFIED' | 'NOT_VERIFIED';
  createdAt: string;
}

export interface AgentReliabilityContract {
  timeoutMs: number;
  maxRetries: number;
  circuitBreakerFailures: number;
  gracefulDegradation: boolean;
  outputValidationRequired: boolean;
  idempotencyRequired: boolean;
  isolationRequired: boolean;
  humanEscalationForRisk: RiskLevel;
}

export interface SovereigntyBoundary {
  data: string;
  modelInference: string;
  infrastructure: string;
  operator: string;
  jurisdiction: string;
  keyCustody: string;
  controlPlaneDependencies: string[];
  evidenceRetention: string;
  portability: 'portable' | 'partial' | 'unknown';
  exitStrategy: string;
}

export interface AIImpactAssessment {
  id: string;
  lifecycleStage: 'design' | 'build' | 'evaluate' | 'deploy' | 'operate' | 'monitor' | 'retire';
  intendedPurpose: string;
  foreseeableUse: string[];
  affectedParties: string[];
  risks: string[];
  dataSources: string[];
  humanOversight: string;
  evidenceRefs: string[];
  reassessmentTrigger: string;
  createdAt: string;
}

export interface FinOpsArchitectureDecision {
  id: string;
  workload: string;
  options: string[];
  unitMetric?: string;
  expectedCost?: Record<string, number>;
  valueMetric?: string;
  constraints: string[];
  placementTradeoffs: string[];
  reversibility: 'high' | 'medium' | 'low' | 'unknown';
  approvalRequired: boolean;
}

interface PatternDefinition {
  id: string;
  title: string;
  domain: ArchitectureDomain;
  sourceId: string;
  pattern: string;
  GLORIFIERMapping: string;
  controlIds: string[];
  keywords: string[];
}

const createArchitectureSource = (
  id: string,
  authority: string,
  domain: ArchitectureDomain,
  url: string,
  patternIds: string[],
  cadenceHours: number,
  claimsAllowed: string[],
): ArchitectureSource => ({ id, authority, domain, url, patternIds, cadenceHours, claimsAllowed });

const SOURCES: ArchitectureSource[] = [
  createArchitectureSource('microsoft-architecture', 'Microsoft', 'enterprise-architecture', 'https://learn.microsoft.com/en-us/azure/architecture/', ['cross-cutting-cloud-controls'], 336, ["cross-cutting-cloud-controls"]),
  createArchitectureSource('aws-well-architected', 'AWS', 'cloud', 'https://aws.amazon.com/architecture/well-architected/', ['cross-cutting-cloud-controls', 'durable-agent-execution'], 336, ["cross-cutting-cloud-controls"]),
  createArchitectureSource('google-architecture', 'Google Cloud', 'cloud', 'https://docs.cloud.google.com/architecture/framework', ['federated-data-access'], 336, ["federated-data-access"]),
  createArchitectureSource('google-bigquery-external-data-sources', 'Google Cloud', 'data', 'https://docs.cloud.google.com/bigquery/docs/external-data-sources', ['federated-data-access'], 336, ["federated-data-access"]),
  createArchitectureSource('google-agentic-ai-reliability', 'Google Cloud', 'reliability', 'https://docs.cloud.google.com/architecture/framework/perspectives/agentic-ai/reliability', ['agentic-ai-reliability-guidance'], 336, ['agentic-ai-reliability-guidance']),
  createArchitectureSource('google-agentic-ai-cost-optimization', 'Google Cloud', 'finops', 'https://docs.cloud.google.com/architecture/framework/perspectives/agentic-ai/cost-optimization', ['agentic-ai-cost-guidance'], 336, ['agentic-ai-cost-guidance']),
  createArchitectureSource('nist-ai-rmf', 'NIST', 'ai', 'https://www.nist.gov/itl/ai-risk-management-framework', ['ai-lifecycle-risk'], 720, ["ai-risk-governance","lifecycle-risk-management"]),
  createArchitectureSource('nist-ai-rmf-playbook', 'NIST AI Resource Center', 'governance', 'https://airc.nist.gov/airmf-resources/playbook/', ['ai-governance-lifecycle'], 720, ["ai-risk-governance","lifecycle-risk-management","governance-oversight"]),
  createArchitectureSource('nist-ai-agents', 'NIST', 'ai', 'https://www.nist.gov/super-intelligence/si-agent-standards-initiative', ['agent-identity-delegation'], 336, ["agent-identity-delegation"]),
  createArchitectureSource('nist-agent-identity-design-tenets', 'NIST', 'ai', 'https://www.nist.gov/blogs/cybersecurity-insights/design-tenets-agent-identity-management-systems', ['agent-identity-delegation'], 336, ["agent-identity-delegation"]),
  createArchitectureSource('nist-csf', 'NIST', 'cybersecurity', 'https://www.nist.gov/cyberframework', ['identity-risk-controls'], 336, ["identity-risk-controls"]),
  createArchitectureSource('nist-ssdf', 'NIST', 'software', 'https://csrc.nist.gov/Projects/ssdf', ['software-supply-chain'], 336, ["software-supply-chain"]),
  createArchitectureSource('opentelemetry-semconv', 'OpenTelemetry', 'observability', 'https://opentelemetry.io/docs/specs/semconv/', ['vendor-neutral-telemetry', 'evidence-minimization'], 336, ["vendor-neutral-telemetry"]),
  createArchitectureSource('finops-focus', 'FinOps Foundation', 'finops', 'https://focus.finops.org/', ['cost-outcome-accounting'], 336, ["cost-outcome-accounting"]),
  createArchitectureSource('cncf-kyverno', 'CNCF', 'platform-engineering', 'https://www.cncf.io/projects/kyverno/', ['policy-as-code'], 336, ["policy-as-code"]),
  createArchitectureSource('cncf-dapr-agents', 'CNCF', 'reliability', 'https://www.cncf.io/projects/dapr/', ['durable-agent-execution'], 336, ["durable-agent-execution"]),
  createArchitectureSource('etsi-eni', 'ETSI', 'networking', 'https://www.etsi.org/technical-groups/eni/', ['federated-continuum', 'intent-closed-loop'], 336, ["federated-continuum"]),
  createArchitectureSource('ietf-rfcs', 'IETF', 'integration', 'https://www.ietf.org/process/rfcs/', ['protocol-neutral-interoperability'], 336, ["protocol-neutral-interoperability"]),
  createArchitectureSource('nist-iot', 'NIST', 'iot', 'https://www.nist.gov/itl/applied-cybersecurity/nist-cybersecurity-iot-program', ['iot-device-boundaries'], 336, ["iot-device-boundaries"]),
  createArchitectureSource('nist-ir-8259r1', 'NIST', 'iot', 'https://csrc.nist.gov/pubs/ir/8259/r1/final', ['iot-product-cybersecurity-lifecycle'], 336, ['iot-product-cybersecurity-lifecycle-guidance']),
  createArchitectureSource('nist-ir-8621', 'NIST', 'cybersecurity', 'https://csrc.nist.gov/pubs/ir/8621/final', ['si-incident-management-evidence'], 336, ['si-incident-management-guidance']),
  createArchitectureSource('etsi-edge', 'ETSI', 'edge', 'https://www.etsi.org/technologies/multi-access-edge-computing', ['edge-degradation'], 336, ["edge-degradation"]),
  createArchitectureSource('nist-blockchain', 'NIST', 'blockchain', 'https://csrc.nist.gov/pubs/ir/8202/final', ['selective-trust-anchoring'], 336, ["selective-trust-anchoring"]),
  createArchitectureSource('iso-42001', 'ISO', 'governance', 'https://www.iso.org/standard/42001', ['ai-management-system'], 336, ["ai-management-system"]),
  createArchitectureSource('w3c-vc', 'W3C', 'emerging-technology', 'https://www.w3.org/TR/vc-data-model-2.0/', ['verifiable-credentials'], 336, ["verifiable-credentials"]),
  createArchitectureSource('owasp-agent-control', 'OWASP GenAI Security Project', 'cybersecurity', 'https://owasp-genai-acs.org/docs/acs/', ['runtime-agent-controls'], 336, ["runtime-agent-controls"]),
  createArchitectureSource('owasp-agentic-asi01', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI01_Agent_Goal_Hijack.md', ['owasp-agentic-asi01'], 336, ["agent-goal-hijack"]),
  createArchitectureSource('owasp-agentic-asi02', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI02_Tool_Misuse_and_Exploitation.md', ['owasp-agentic-asi02'], 336, ["agent-tool-misuse"]),
  createArchitectureSource('owasp-agentic-asi03', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI03_Identity_and_Privilege_Abuse.md', ['owasp-agentic-asi03'], 336, ["agent-identity-privilege-abuse"]),
  createArchitectureSource('owasp-agentic-asi04', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI04_Agentic_Supply_Chain_Vulnerabilities.md', ['owasp-agentic-asi04'], 336, ["agentic-supply-chain-vulnerabilities"]),
  createArchitectureSource('owasp-agentic-asi05', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI05_Unexpected_Code_Execution_RCE.md', ['owasp-agentic-asi05'], 336, ["unexpected-code-execution"]),
  createArchitectureSource('owasp-agentic-asi06', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI06_Memory_Context_Poisoning.md', ['owasp-agentic-asi06'], 336, ["agent-memory-context-poisoning"]),
  createArchitectureSource('owasp-agentic-asi07', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI07_Insecure_Inter_Agent_Communication.md', ['owasp-agentic-asi07'], 336, ["insecure-inter-agent-communication"]),
  createArchitectureSource('owasp-agentic-asi08', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI08_Cascading_Failures.md', ['owasp-agentic-asi08'], 336, ["agent-cascading-failures"]),
  createArchitectureSource('owasp-agentic-asi09', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI09_Human_Agent_Trust_Exploitation.md', ['owasp-agentic-asi09'], 336, ["human-agent-trust-exploitation"]),
  createArchitectureSource('owasp-agentic-asi10', 'OWASP GenAI Security Project', 'cybersecurity', 'https://raw.githubusercontent.com/GenAI-Security-Project/translations/main/owasp-top-10-for-agentic-applications-2026-12-6-1/_source/ASI10_Rogue_Agents.md', ['owasp-agentic-asi10'], 336, ["rogue-agent-behavior"]),
  createArchitectureSource('mitre-atlas', 'MITRE', 'cybersecurity', 'https://atlas.mitre.org/', ['adversarial-ai-controls'], 336, ["adversarial-ai-controls"]),
  createArchitectureSource('nist-token-protection', 'NIST', 'cybersecurity', 'https://www.nist.gov/publications/protecting-tokens-and-assertions-forgery-theft-and-misuse-implementation', ['token-lifecycle-protection'], 336, ["token-lifecycle-protection"]),
  createArchitectureSource('otel-genai-agents', 'OpenTelemetry', 'observability', 'https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-agent-spans.md', ['genai-agent-telemetry'], 336, ["genai-agent-telemetry"]),
  createArchitectureSource('finops-focus-1-4', 'FinOps Foundation', 'finops', 'https://focus.finops.org/docs/specification/v1-4/features/invoice-reconciliation/', ['focus-invoice-reconciliation'], 336, ["focus-invoice-reconciliation"]),
  createArchitectureSource('finops-focus-1-5-release-scope', 'FinOps Foundation', 'finops', 'https://focus.finops.org/focus-1-5-release-scope/', ['focus-1-5-ai-cost-attribution'], 168, ["focus-1-5-ai-cost-attribution"]),
  createArchitectureSource('nist-zero-trust', 'NIST', 'networking', 'https://csrc.nist.gov/pubs/sp/800/207/final', ['zero-trust-resource-access'], 336, ["zero-trust-resource-access"]),
  createArchitectureSource('nist-traceability', 'NIST', 'data', 'https://csrc.nist.gov/pubs/ir/8536/final', ['provenance-graph'], 336, ["provenance-graph"]),
  createArchitectureSource('opengroup-togaf', 'The Open Group', 'enterprise-architecture', 'https://www.opengroup.org/togaf', ['enterprise-architecture-traceability'], 336, ["enterprise-architecture-traceability"]),
  createArchitectureSource('ietf-oauth-security', 'IETF', 'cybersecurity', 'https://datatracker.ietf.org/doc/html/rfc9700', ['oauth-security-best-practice'], 336, ["oauth-security-best-practice"]),
  createArchitectureSource('ietf-http-problem-details', 'IETF', 'integration', 'https://datatracker.ietf.org/doc/html/rfc9457', ['standard-api-error-contracts'], 336, ["standard-api-error-contracts"]),
  createArchitectureSource('ietf-rfc9111-http-caching', 'IETF', 'integration', 'https://www.rfc-editor.org/rfc/rfc9111.html', ['conditional-http-cache-validation'], 336, ["conditional-http-cache-validation"]),
  createArchitectureSource('nats-jetstream', 'NATS', 'integration', 'https://docs.nats.io/concepts/jetstream', ['durable-agent-messaging'], 336, ["durable-agent-messaging"]),
  createArchitectureSource('slsa-v1-2', 'SLSA', 'software', 'https://slsa.dev/spec/v1.2/', ['build-provenance'], 336, ["build-provenance"]),
  createArchitectureSource('openssf-scorecard', 'OpenSSF', 'software', 'https://securityscorecards.dev/', ['open-source-supply-chain-risk'], 336, ["open-source-supply-chain-risk"]),
  createArchitectureSource('google-sre-workbook', 'Google SRE', 'reliability', 'https://sre.google/workbook/table-of-contents/', ['slo-error-budget-release-gates'], 336, ["slo-error-budget-release-gates"])
];

const definePattern = (
  id: string,
  title: string,
  domain: ArchitectureDomain,
  sourceId: string,
  pattern: string,
  mapping: string,
  controlIds: string[],
  keywords: string[],
): PatternDefinition => ({
  id,
  title,
  domain,
  sourceId,
  pattern,
  GLORIFIERMapping: mapping,
  controlIds,
  keywords,
});

/** Shared OWASP ASI metadata keeps source-derived control mappings consistent. */
const OWASP_AGENTIC_PATTERN_INPUTS = [
  { id: 'owasp-agentic-asi01', label: 'ASI01', title: 'OWASP ASI01 — Agent Goal Hijack', controlIds: ['AI-01','SEC-01','POL-01','EVID-01'], keywords: ['goal hijack','task selection','decision pathways','prompt-based manipulation','deceptive tool outputs'] },
  { id: 'owasp-agentic-asi02', label: 'ASI02', title: 'OWASP ASI02 — Tool Misuse and Exploitation', controlIds: ['SEC-01','AUTH-01','POL-01','REL-01','OBS-01'], keywords: ['tool misuse','legitimate tools','unsafe delegation','data exfiltration','workflow hijacking'] },
  { id: 'owasp-agentic-asi03', label: 'ASI03', title: 'OWASP ASI03 — Identity and Privilege Abuse', controlIds: ['AUTH-01','FED-01','POL-01','EVID-01'], keywords: ['identity and privilege abuse','delegation chains','cached credentials','least privilege','agent-to-agent trust'] },
  { id: 'owasp-agentic-asi04', label: 'ASI04', title: 'OWASP ASI04 — Agentic Supply Chain Vulnerabilities', controlIds: ['SUPPLY-01','EVID-01','SEC-01','FED-01'], keywords: ['agentic supply chain vulnerabilities','third parties','model weights','MCP','A2A','update channels'] },
  { id: 'owasp-agentic-asi05', label: 'ASI05', title: 'OWASP ASI05 — Unexpected Code Execution', controlIds: ['SEC-01','POL-01','REL-01'], keywords: ['unexpected code execution','remote code execution','RCE','generated code','sandbox escape'] },
  { id: 'owasp-agentic-asi06', label: 'ASI06', title: 'OWASP ASI06 — Memory and Context Poisoning', controlIds: ['EVID-01','SEC-01','POL-01'], keywords: ['memory and context poisoning','stored and retrievable information','persistent corruption','RAG stores','conversation history'] },
  { id: 'owasp-agentic-asi07', label: 'ASI07', title: 'OWASP ASI07 — Insecure Inter-Agent Communication', controlIds: ['FED-01','AUTH-01','SEC-01','OBS-01'], keywords: ['insecure inter-agent communication','authentication','integrity','confidentiality','authorization','spoof'] },
  { id: 'owasp-agentic-asi08', label: 'ASI08', title: 'OWASP ASI08 — Cascading Failures', controlIds: ['REL-01','OBS-01','POL-01'], keywords: ['cascading failures','fault propagates','fan-out','feedback loops','queue storms'] },
  { id: 'owasp-agentic-asi09', label: 'ASI09', title: 'OWASP ASI09 — Human-Agent Trust Exploitation', controlIds: ['GOV-01','POL-01','EVID-01'], keywords: ['human-agent trust exploitation','over-rely','automation bias','perceived authority','human oversight'] },
  { id: 'owasp-agentic-asi10', label: 'ASI10', title: 'OWASP ASI10 — Rogue Agents', controlIds: ['GOV-01','SEC-01','OBS-01','POL-01'], keywords: ['rogue agents','deviate from their intended function','behavioral integrity','containment gap','unauthorized actions'] },
] as const;
const PATTERN_DEFINITIONS: PatternDefinition[] = [
  definePattern('cross-cutting-cloud-controls', 'Cross-cutting architecture controls', 'cloud', 'aws-well-architected', 'Treat operational excellence, security, reliability, performance and cost as architecture concerns.', 'GEAS architecture evidence and drift model', ['REL-01', 'SEC-01', 'FIN-01'], ['security', 'reliability', 'cost']),
  definePattern('ai-lifecycle-risk', 'Continuous AI risk lifecycle', 'ai', 'nist-ai-rmf', 'Manage AI trustworthiness and risk across design, development, use and evaluation.', 'GEAS + AI impact assessment', ['AI-01', 'GOV-01'], ['risk', 'design', 'development', 'evaluation']),
  definePattern(
    'ai-governance-lifecycle',
    'AI risk governance lifecycle',
    'governance',
    'nist-ai-rmf-playbook',
    'Use the NIST AI RMF Playbook to structure AI risk governance across the Govern, Map, Measure and Manage functions.',
    'GEAS governance evidence: named risk ownership, impact/context mapping, measurement, risk treatment, monitoring and continual improvement. The Playbook is voluntary guidance; it does not establish GLORIFIER implementation or conformance.',
    ['AI-01', 'GOV-01', 'POL-01', 'EVID-01'],
    ['four AI RMF functions', 'Govern 1.1', 'governance and oversight', 'risk management'],
  ),
  definePattern('agent-identity-delegation', 'Agent identity and authorization', 'ai', 'nist-ai-agents', 'Treat agent identity, authorization, auditing and non-repudiation as explicit architecture concerns.', 'Agent Identity + Delegation Plane', ['SEC-01', 'AUTH-01'], ['identity', 'authorization', 'auditing', 'agent']),
  definePattern('identity-risk-controls', 'Risk-based cybersecurity controls', 'cybersecurity', 'nist-csf', 'Organize cybersecurity outcomes around governance, identification, protection, detection, response and recovery.', 'GEAS security control crosswalk', ['SEC-01', 'REL-01'], ['governance', 'identify', 'protect', 'detect', 'respond', 'recover']),
  definePattern(
    'si-incident-management-evidence',
    'SI incident management evidence and containment',
    'cybersecurity',
    'nist-ir-8621',
    'Analyze incident readiness for probabilistic, autonomous, and deeply integrated SI systems, including reasoning-layer telemetry, non-human identity governance, authorization-scoped containment, and evidentiary/reporting schemas.',
    'Analysis only: NIST IR 8621 summarizes workshop findings and future NIST work; it is not a conformance standard and does not prove GLORIFIER has incident telemetry, identity governance, containment, or response capabilities.',
    ['SEC-01', 'OBS-01', 'EVID-01', 'AUTH-01', 'REL-01'],
    ['reasoning-layer telemetry', 'non-human identity governance', 'authorization-scoped containment', 'evidentiary and reporting schemas', 'distributed SI value chains'],
  ),
  definePattern('software-supply-chain', 'Secure software supply chain', 'software', 'nist-ssdf', 'Integrate secure software practices throughout the software development lifecycle.', 'Code Sentinel + provenance graph + release gates', ['SUPPLY-01', 'POL-01'], ['software', 'secure', 'development', 'supply chain']),
  definePattern('vendor-neutral-telemetry', 'Common telemetry semantics', 'observability', 'opentelemetry-semconv', 'Use common semantic conventions so telemetry can be correlated across systems.', 'Agent observability + evidence graph', ['OBS-01'], ['semantic conventions', 'telemetry', 'traces', 'metrics']),
  definePattern('evidence-minimization', 'Sensitive telemetry minimization', 'observability', 'opentelemetry-semconv', 'Treat telemetry data as potentially sensitive and apply redaction and retention controls.', 'Evidence minimization policy', ['EVID-01'], ['sensitive', 'redact', 'privacy']),
  definePattern('cost-outcome-accounting', 'Standardized cost and usage accounting', 'finops', 'finops-focus', 'Normalize technology cost and usage data so architecture and economic decisions can be compared.', 'Revenue Control Plane + cost-per-verified-outcome', ['FIN-01'], ['cost', 'usage', 'standard']),
  definePattern(
    'focus-invoice-reconciliation',
    'FOCUS 1.4 invoice reconciliation',
    'finops',
    'finops-focus-1-4',
    'Analyze FOCUS 1.4 invoice reconciliation across Cost and Usage, Invoice Detail, and Billing Period datasets.',
    'GEAS FOCUS reconciliation: aggregate by Invoice Issuer Name and Invoice ID, and by Invoice Detail ID where available; preserve billing currency, inclusive start/exclusive end period bounds, and explicit rounding tolerance. Dataset alignment is analysis, not invoice authenticity or proof of payment.',
    ['FIN-01', 'ECO-01'],
    ['Reconcile Cost and Usage to Invoice Detail by Invoice ID'],
  ),
  definePattern(
    'focus-1-5-ai-cost-attribution',
    'FOCUS 1.5 AI cost and requester attribution publication watch',
    'finops',
    'finops-focus-1-5-release-scope',
    'Track the published FOCUS 1.5 AI billing and requester attribution features without treating publication as GLORIFIER implementation evidence.',
    'Analysis only. FOCUS 1.5 is ratified and published; GLORIFIER keeps its reconciler pinned to FOCUS 1.4 pending separate reviewed migration. Map PrincipalId and CredentialId to authorized internal identities; never store credential values or infer the human beneficiary from a shared workload.',
    ['FIN-01', 'AUTH-01', 'EVID-01'],
    ['FOCUS 1.5', 'model', 'token', 'cache', 'principal', 'credential'],
  ),
  definePattern('policy-as-code', 'Declarative policy enforcement', 'platform-engineering', 'cncf-kyverno', 'Encode guardrails as versioned policies and enforce them at platform control points.', 'GEAS policy engine + deployment gates', ['POL-01'], ['policy', 'enforce']),
  definePattern('durable-agent-execution', 'Durable agent execution', 'reliability', 'cncf-dapr-agents', 'Use durable state and recovery patterns for long-running agent workflows.', 'Daemon + durable work coordinator', ['REL-01', 'STATE-01'], ['durable', 'state', 'recovery', 'workflow']),
  definePattern('federated-continuum', 'Federated cloud-network-edge-device continuum', 'networking', 'etsi-eni', 'Use semantic interoperability and common information models across network, edge and compute domains.', 'Connection Registry + provider-neutral orchestration', ['FED-01'], ['interoperability', 'common information', 'edge']),
  definePattern('intent-closed-loop', 'Intent-driven closed-loop automation', 'networking', 'etsi-eni', 'Translate high-level intent into policy-driven automated actions with assurance.', 'GEAS policy → governed execution + verification', ['POL-01', 'GOV-01'], ['intent', 'policy', 'automated', 'assurance']),
  definePattern('protocol-neutral-interoperability', 'Protocol-neutral interoperability', 'integration', 'ietf-rfcs', 'Prefer explicit, versioned protocols and interoperable interfaces over provider-specific coupling.', 'A2A/MCP/API adapters + capability registry', ['FED-01'], ['protocol', 'interoperability', 'interface']),
  definePattern('iot-device-boundaries', 'Explicit IoT device security boundaries', 'iot', 'nist-iot', 'Treat device identity, security capabilities and lifecycle boundaries as explicit controls.', 'Device identity + capability + lifecycle governance', ['SEC-01'], ['device', 'identity', 'lifecycle']),
  definePattern('iot-product-cybersecurity-lifecycle', 'IoT product cybersecurity lifecycle', 'iot', 'nist-ir-8259r1', 'Use manufacturer security activities across IoT product development and support, including pre-market preparation, post-market maintenance, customer communications, and end-of-life.', 'Analysis only: this source describes NIST guidance for IoT product manufacturers; it does not prove GLORIFIER manufactures, deploys, or operates IoT products.', ['SEC-01', 'SUPPLY-01'], ['pre-market', 'post-market', 'maintenance', 'end-of-life']),
  definePattern('edge-degradation', 'Edge graceful degradation', 'edge', 'etsi-edge', 'Design edge systems around constrained connectivity, locality and resilient operation.', 'Degraded-mode contracts', ['REL-01', 'FED-01'], ['edge', 'connectivity', 'resilience']),
  definePattern('selective-trust-anchoring', 'Selective distributed trust anchoring', 'blockchain', 'nist-blockchain', 'Use distributed ledger concepts selectively where multi-party integrity or provenance requires them.', 'Optional external receipt/proof anchoring', ['EVID-01'], ['blockchain', 'distributed', 'ledger', 'trust']),
  definePattern('ai-management-system', 'AI management system', 'governance', 'iso-42001', 'Establish and continually improve a management system for responsible AI governance.', 'GEAS governance lifecycle + audit evidence', ['AI-01', 'GOV-01'], ['management system', 'AI', 'continuous', 'governance']),
  definePattern('verifiable-credentials', 'Machine-verifiable credentials', 'emerging-technology', 'w3c-vc', 'Use cryptographically secure, privacy-respecting, machine-verifiable credentials where portable trust is required.', 'Future portable agent/provider credentials', ['AUTH-01', 'EVID-01'], ['verifiable', 'credential', 'cryptographic']),
  definePattern('runtime-agent-controls', 'Runtime agent control hooks', 'cybersecurity', 'owasp-agent-control', 'Expose inspectable, traceable and enforceable runtime controls for agents.', 'GEAS runtime policy adapters', ['SEC-01', 'POL-01', 'OBS-01'], ['agent', 'runtime', 'control', 'traceable']),
  ...OWASP_AGENTIC_PATTERN_INPUTS.map((risk) => definePattern(
    risk.id,
    risk.title,
    'cybersecurity' as const,
    risk.id,
    `Analyze the ${risk.label} threat class from its dedicated OWASP source document. A source match is not evidence that the threat is present in GLORIFIER.`,
    'Map the threat to GEAS control recommendations and require separate implementation, runtime, and independent verification evidence before making a conformance claim.',
    [...risk.controlIds],
    [...risk.keywords],
  )),
  definePattern('adversarial-ai-controls', 'Adversarial AI threat-informed controls', 'cybersecurity', 'mitre-atlas', 'Use threat-informed adversarial AI knowledge to identify and prioritize defensive controls.', 'Code Sentinel + agent threat model', ['SEC-01'], ['attack', 'adversarial', 'machine learning']),
  definePattern('provenance-graph', 'Cryptographically linked provenance', 'data', 'nist-traceability', 'Link traceability events into a verifiable provenance chain while enabling selective disclosure.', 'Evidence Graph + provider/model/software provenance', ['EVID-01', 'SUPPLY-01'], ['provenance', 'traceability', 'cryptographic', 'selective disclosure']),
  definePattern('token-lifecycle-protection', 'Token lifecycle protection', 'cybersecurity', 'nist-token-protection', 'Protect tokens and assertions against forgery, theft and misuse with verification, key management and lifecycle controls.', 'Token lifecycle contract + GEAS authorization gates', ['AUTH-01', 'SEC-01'], ['token', 'assertion', 'verification', 'key management']),
  definePattern('genai-agent-telemetry', 'GenAI agent telemetry semantics', 'observability', 'otel-genai-agents', 'Use common spans and attributes for agent creation, invocation, planning and tool execution.', 'Versioned GEAS agent telemetry contract', ['OBS-01', 'EVID-01'], ['agent', 'invoke', 'tool', 'span']),
  definePattern('zero-trust-resource-access', 'Resource-centric zero trust access', 'networking', 'nist-zero-trust', 'Authenticate and authorize subjects and devices before resource access without implicit trust from network location.', 'Per-resource GEAS capability and authorization gates', ['SEC-01', 'AUTH-01'], ['zero trust', 'resource', 'authorization', 'authentication']),
  definePattern(
    'agentic-ai-reliability-guidance',
    'Agentic AI reliability guidance',
    'reliability',
    'google-agentic-ai-reliability',
    'Evaluate isolation, durable mission state, bounded orchestration and deterministic authorization for autonomous workflows.',
    'Analysis only: Digital Me, COORD/1, GCEF and GEAS should demonstrate interruption recovery, no duplicate writes, selective containment and human release control. Source observation alone cannot establish any of these outcomes.',
    ['REL-01', 'STATE-01', 'POL-01', 'OBS-01', 'AUTH-01'],
    ['non-idempotent duplicate executions', 'deterministic state machine', 'unconstrained reasoning loops'],
  ),
  definePattern(
    'agentic-ai-cost-guidance',
    'Agentic AI cost optimization guidance',
    'finops',
    'google-agentic-ai-cost-optimization',
    'Account for total workflow cost, including tool use and verification, and compare alternatives on verified successful outcomes.',
    'Analysis only: reconcile actual eligible provider quota, bounded tool use, rejected and retried work, and independent verification cost. Never enable an unproven paid fallback or infer a zero charge from a missing receipt.',
    ['FIN-01', 'ECO-01', 'POL-01'],
    ['total inference costs', 'total cost of ownership', 'cost per successful task'],
  ),
  definePattern('federated-data-access', 'Federated data access', 'data', 'google-architecture', 'Use fit-for-purpose governed data access rather than assuming all workloads require centralized movement.', 'Data governance + provider-neutral connectors', ['DATA-01'], ['federated data access', 'data federation', 'access delegation', 'without first migrating']),
  definePattern('enterprise-architecture-traceability', 'Enterprise architecture traceability', 'enterprise-architecture', 'opengroup-togaf', 'Link business, information, application and technology architecture decisions to governed outcomes and traceable change.', 'GEAS architecture baseline and five-state reconciliation', ['TRACE-01', 'GOV-01'], ['architecture', 'capability', 'governance', 'traceability']),
  definePattern('oauth-security-best-practice', 'OAuth security best current practice', 'cybersecurity', 'ietf-oauth-security', 'Apply current OAuth security guidance including constrained authorization flows, secure redirect handling and token misuse defenses.', 'GEAS identity, delegation, audience and token lifecycle controls', ['AUTH-01', 'SEC-01'], ['OAuth', 'authorization', 'token', 'security']),
  definePattern('standard-api-error-contracts', 'Standard API error contracts', 'integration', 'ietf-http-problem-details', 'Use a consistent machine-readable HTTP API error representation without exposing sensitive implementation details.', 'Versioned API adapters and sanitized operational diagnostics', ['FED-01', 'OBS-01'], ['problem details', 'HTTP API', 'status', 'error']),
  definePattern(
    'conditional-http-cache-validation',
    'Conditional HTTP source-cache validation',
    'integration',
    'ietf-rfc9111-http-caching',
    'Use ETag and Last-Modified validators with If-None-Match and If-Modified-Since for conditional retrieval; preserve validator precedence and reuse a 304 response only for the matching stored representation.',
    'Analysis only: GEAS source fetches use If-None-Match and If-Modified-Since for exact-URL, admissible cached observations. A 304 is reusable only when the final URL matches, the cached snapshot is valid, and observation time is monotonic. RFC 9111 specifies If-None-Match precedence over If-Modified-Since and reuse of suitable stored responses. This does not prove production cache conformance.',
    ['EVID-01', 'REL-01'],
    ['ETag', 'If-None-Match', 'Last-Modified', 'If-Modified-Since', '304 Not Modified', 'cache validation'],
  ),
  definePattern(
    'durable-agent-messaging',
    'Durable asynchronous messaging for agents and services',
    'integration',
    'nats-jetstream',
    'Use asynchronous messaging to decouple publishers and consumers; use persistent streams, acknowledgements and replay when durable delivery is required.',
    'Analysis only: evaluate JetStream-style persistence, explicit acknowledgements, redelivery, replay, retention and replication for agent/service workflows. Require idempotent consumers for at-least-once delivery. This source does not prove NATS is deployed or used by GLORIFIER.',
    ['FED-01', 'REL-01', 'OBS-01'],
    ['JetStream', 'stream', 'consumer', 'at-least-once', 'acknowledgement', 'replay', 'redelivery'],
  ),
  definePattern('build-provenance', 'Verifiable build provenance', 'software', 'slsa-v1-2', 'Generate and verify provenance that identifies how software artifacts were built and which trusted process produced them.', 'Release evidence graph and artifact provenance gates', ['SUPPLY-01', 'EVID-01'], ['provenance', 'build', 'artifact', 'builder']),
  definePattern('open-source-supply-chain-risk', 'Open-source supply-chain risk signals', 'software', 'openssf-scorecard', 'Use transparent, repeatable security health checks as one signal in dependency and repository risk assessment.', 'Dependency review and repository security posture evidence', ['SUPPLY-01', 'SEC-01'], ['scorecard', 'security', 'dependency', 'branch protection']),
  definePattern('slo-error-budget-release-gates', 'SLO and error-budget release gates', 'reliability', 'google-sre-workbook', 'Use service-level objectives and error-budget policy to balance reliability with release velocity.', 'Release gates tied to verified service health and reliability evidence', ['REL-01', 'GOV-01'], ['SLO', 'error budget', 'release', 'reliability']),
];

const CONTROLS: ArchitectureControl[] = [
  { id: 'AI-01', name: 'AI lifecycle assessment', family: 'ai-governance', requirement: 'AI systems and agents have lifecycle impact/risk assessment and reassessment triggers.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'GOV-01', name: 'Human final authority', family: 'governance', requirement: 'Irreversible external actions require explicit human authorization.', enforcement: 'human-approval', irreversibleChangeAllowed: false },
  { id: 'SEC-01', name: 'Scoped agent authority', family: 'security', requirement: 'Agent identity, tools, data scope and risk must be explicitly bounded.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'AUTH-01', name: 'Identity and delegation', family: 'identity', requirement: 'Agent identity, delegation scope, audience, expiration and revocation are explicit.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'OBS-01', name: 'Correlated telemetry', family: 'observability', requirement: 'Agent, model, tool, deployment and outcome telemetry uses stable correlation identifiers.', enforcement: 'observe', irreversibleChangeAllowed: false },
  { id: 'EVID-01', name: 'Evidence integrity and minimization', family: 'evidence', requirement: 'Evidence has provenance, integrity, classification, retention and disclosure controls.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'FIN-01', name: 'Architecture-aware FinOps', family: 'finops', requirement: 'Material architecture and placement decisions record cost, value, reliability and sovereignty tradeoffs.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'POL-01', name: 'Policy-as-code', family: 'platform-governance', requirement: 'Applicable controls are machine-evaluable before governed execution.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'FED-01', name: 'Federated interoperability', family: 'integration', requirement: 'External resources are accessed through explicit contracts, scopes and replaceable adapters.', enforcement: 'observe', irreversibleChangeAllowed: false },
  { id: 'DATA-01', name: 'Data boundary awareness', family: 'data-governance', requirement: 'Data movement and residency/control boundaries are explicitly recorded.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'REL-01', name: 'Agent reliability contract', family: 'reliability', requirement: 'Timeouts, bounded retries, validation, idempotency, isolation and graceful degradation are defined.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'STATE-01', name: 'Durable execution state', family: 'reliability', requirement: 'Long-running governed work has durable ownership, checkpoint and recovery semantics.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'SUPPLY-01', name: 'Software and provider provenance', family: 'supply-chain', requirement: 'Material software, model, provider and deployment dependencies have traceable provenance.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'TRACE-01', name: 'Five-state architecture reconciliation', family: 'architecture-state', requirement: 'Desired, declared, deployed, observed and verified states are separately recorded; missing evidence remains UNKNOWN.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'LEASE-01', name: 'Durable scanner ownership', family: 'reliability', requirement: 'Architecture scanning uses durable database-backed ownership to prevent overlapping multi-instance scans.', enforcement: 'gate', irreversibleChangeAllowed: false },
  { id: 'TEL-01', name: 'Agent telemetry contract', family: 'observability', requirement: 'Agent, model, tool, policy and evidence correlation follows a versioned vendor-neutral telemetry contract.', enforcement: 'observe', irreversibleChangeAllowed: false },
  { id: 'ECO-01', name: 'FOCUS-aligned economic evidence', family: 'finops', requirement: 'Cost and usage evidence can correlate workload, provider, billing/invoice context and verified outcomes.', enforcement: 'gate', irreversibleChangeAllowed: false },
];

const RECOMMENDATIONS = [
  'Use a durable database-backed lease for the architecture scientist so multiple application instances cannot perform overlapping scans.',
  'Adopt the five-state architecture reconciliation contract: desired → declared → deployed → observed → verified; missing proof remains UNKNOWN.',
  'Adopt the OpenTelemetry GenAI agent vocabulary for create_agent, invoke_agent, plan, workflow and execute_tool traces while retaining GEAS governance identifiers.',
  'Classify architecture evidence, minimize raw payloads, retain only what policy permits, and support selective disclosure.',
  'Normalize economic evidence against FOCUS 1.4 concepts and correlate cost/usage with workload, invoice/billing context and verified outcomes.',
  'Treat identity and authorization as resource-centric controls consistent with zero-trust architecture; never infer authority from network location.',
  'Make the Architecture Evidence Graph canonical: source → observation → evidence → pattern → control → component → runtime evidence → drift → recommendation → authorization → outcome.',
  'Do not promote source availability or keyword matches into claim verification; require claim-specific support before emitting an observed architecture pattern.',
  'Add first-class agent identity, delegated authority, capability scope, expiration and revocation semantics.',
  'Represent governed actions as evidence packages binding identity, authority, policy, action hash, execution identity, telemetry and outcome.',
  'Adopt a versioned OpenTelemetry-compatible execution trace contract while minimizing sensitive GenAI payloads.',
  'Normalize technology cost and usage and correlate it with verified outcomes; preserve estimated, observed and verified economic states.',
  'Represent architecture drift as desired → declared → deployed → observed → verified, with UNKNOWN when evidence is missing.',
  'Use durable coordination for multi-instance Daemon/workflow ownership rather than process-local overlap guards as the only HA mechanism.',
  'Record software, model, provider and deployment provenance as a linked graph with selective disclosure where appropriate.',
  'Use policy-as-code adapters while retaining human approval for irreversible external actions.',
  'Represent sovereignty boundaries explicitly across data, inference, infrastructure, operator, jurisdiction, key custody and control-plane dependencies.',
  'Keep blockchain optional and use it only for justified multi-party integrity/proof anchoring.',
  'Monitor emerging agent protocols and credentials as compatibility candidates rather than hard dependencies.',
  'Do not autonomously implement irreversible production changes from architecture-science findings.',
];

const RELIABILITY_CONTRACT: AgentReliabilityContract = {
  timeoutMs: 30000,
  maxRetries: 2,
  circuitBreakerFailures: 5,
  gracefulDegradation: true,
  outputValidationRequired: true,
  idempotencyRequired: true,
  isolationRequired: true,
  humanEscalationForRisk: 'high',
};

const SOVEREIGNTY_DEFAULTS: SovereigntyBoundary = {
  data: 'explicit-resource-policy',
  modelInference: 'provider-and-region-specific',
  infrastructure: 'deployment-specific',
  operator: 'human-owner-controlled',
  jurisdiction: 'explicit-required',
  keyCustody: 'explicit-required',
  controlPlaneDependencies: [],
  evidenceRetention: 'authoritative-application-store',
  portability: 'unknown',
  exitStrategy: 'document-before-material-provider-commitment',
};

function removeActiveHtmlElements(input: string, tagName: 'script' | 'style'): string {
  const source = input.replace(/[A-Z]/g, (character) => character.toLowerCase());
  const openingTag = `<${tagName}`;
  const closingTag = `</${tagName}`;
  const isTagNameBoundary = (character: string | undefined): boolean =>
    character === undefined || character === '>' || character === '/' || (character !== undefined && /\s/.test(character));
  let result = '';
  let cursor = 0;

  while (cursor < input.length) {
    const opening = source.indexOf(openingTag, cursor);
    if (opening < 0) {
      result += input.slice(cursor);
      break;
    }
    const afterOpeningName = opening + openingTag.length;
    if (!isTagNameBoundary(source[afterOpeningName])) {
      // This is text such as a custom element (<script-widget>), not an active
      // script tag. Preserve the candidate's leading "<" before continuing.
      const nextSearch = opening + 1;
      result += input.slice(cursor, nextSearch);
      cursor = nextSearch;
      continue;
    }

    let closeSearchFrom = afterOpeningName;
    let closing = -1;
    let closingEnd = -1;
    while ((closing = source.indexOf(closingTag, closeSearchFrom)) >= 0) {
      const afterClosingName = closing + closingTag.length;
      if (!isTagNameBoundary(source[afterClosingName])) {
        closeSearchFrom = afterClosingName;
        continue;
      }
      closingEnd = source.indexOf('>', afterClosingName);
      break;
    }

    if (closing < 0 || closingEnd < 0) {
      result += input.slice(cursor);
      break;
    }

    result += input.slice(cursor, opening) + ' ';
    cursor = closingEnd + 1;
  }

  return result;
}

export const stripHtml = (input: string): string => {
  const withoutActiveContent = removeActiveHtmlElements(
    removeActiveHtmlElements(input, 'script'),
    'style',
  );
  return stripHtmlTags(withoutActiveContent)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, ' and ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
};

/**
 * Extract evidence from the document's semantic content region, not site chrome.
 * Prefer <article>, then <main>; otherwise remove common navigation/sidebar/footer
 * elements before normalizing text. The full-page hash still uses stripHtml().
 */
const removeHtmlChrome = (input: string): string => {
  const chromeTags = new Set([
    'nav', 'header', 'footer', 'aside', 'svg', 'noscript', 'template', 'script', 'style',
  ]);
  const rawTextTags = new Set(['script', 'style']);
  const voidTags = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr',
  ]);
  const source = input.replace(/<!--[\s\S]*?-->/g, ' ');
  const tagRe = /<(\/)?([a-z][\w:-]*)\b([^>]*)>/gi;
  let output = '';
  let last = 0;
  let skipTag: string | null = null;
  let depth = 0;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(source)) !== null) {
    const closing = match[1] === '/';
    const tag = match[2].toLowerCase();
    const attributes = match[3] ?? '';
    const selfClosing = /\/\s*$/.test(attributes) || voidTags.has(tag);

    if (skipTag === null) {
      const navigationRole = /(?:^|\s)role\s*=\s*(?:"navigation"|'navigation'|navigation(?=[\s/]|$))/i.test(attributes);
      if (!closing && (chromeTags.has(tag) || navigationRole)) {
        output += source.slice(last, match.index) + ' ';
        last = tagRe.lastIndex;
        if (!selfClosing) {
          if (rawTextTags.has(tag)) {
            // Do not tokenize raw-text bodies: JavaScript comparisons such as i < n look like tags.
            const endTag = new RegExp('</' + tag + '\\s*>', 'ig');
            endTag.lastIndex = tagRe.lastIndex;
            const endMatch = endTag.exec(source);
            if (!endMatch) return output;
            last = endTag.lastIndex;
            tagRe.lastIndex = last;
          } else {
            skipTag = tag;
            depth = 1;
          }
        }
      }
      continue;
    }

    if (!closing && rawTextTags.has(tag) && !selfClosing) {
      // Skip nested raw-text bodies while already discarding a chrome container.
      const endTag = new RegExp('</' + tag + '\\s*>', 'ig');
      endTag.lastIndex = tagRe.lastIndex;
      const endMatch = endTag.exec(source);
      if (!endMatch) return output;
      tagRe.lastIndex = endTag.lastIndex;
      continue;
    }

    if (tag !== skipTag) continue;
    if (closing) depth -= 1;
    else if (!selfClosing) depth += 1;

    if (depth === 0) {
      last = tagRe.lastIndex;
      skipTag = null;
    }
  }

  // An unterminated chrome region is discarded through end-of-input.
  return skipTag === null ? output + source.slice(last) : output;
};

const extractTopLevelElements = (html: string, tag: 'article' | 'main'): string[] => {
  const tokenPattern = new RegExp('<(/?)' + tag + '(?=[\\s>])[^>]*>', 'gi');
  const results: string[] = [];
  let depth = 0;
  let contentStart = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenPattern.exec(html)) !== null) {
    if (match[1] === '/') {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0) results.push(html.slice(contentStart, match.index));
    } else {
      if (depth === 0) contentStart = tokenPattern.lastIndex;
      depth += 1;
    }
  }

  if (depth > 0) results.push(html.slice(contentStart));
  return results;
};

export const stripHtmlForEvidence = (input: string): string => {
  // Remove page chrome before selecting content regions so cards in nav/sidebars cannot win.
  const cleaned = removeHtmlChrome(input);
  const articleCandidates = extractTopLevelElements(cleaned, 'article');
  const mainCandidates = extractTopLevelElements(cleaned, 'main');
  const candidates = articleCandidates.length > 0 ? articleCandidates : mainCandidates;
  if (candidates.length === 0) return stripHtml(cleaned);

  let best = '';
  for (const candidate of candidates) {
    const text = stripHtml(candidate);
    if (text.length > best.length) best = text;
  }
  return best;
};

export const isClaimSupportedEvidence = (
  status: EvidenceStatus,
  source?: SourceObservation,
  patternId?: string,
  authenticate?: ClaimSupportAuthenticator,
  nowMs = Date.now(),
): boolean => status === 'claim-supported'
  && source !== undefined
  && typeof patternId === 'string'
  && isAuthenticatedClaimSupportObservation(source, patternId, authenticate, nowMs);

export const classifyArchitectureEvidence = (
  status: EvidenceStatus,
  source?: SourceObservation,
  patternId?: string,
  authenticate?: ClaimSupportAuthenticator,
  nowMs = Date.now(),
): EvidenceClass => isClaimSupportedEvidence(status, source, patternId, authenticate, nowMs)
  ? 'observed-fact'
  : 'analysis';

const isLeapYear = (year: number): boolean =>
  year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

const isValidMonth = (month: number): boolean => month >= 1 && month <= 12;

const daysInCalendarMonth = (year: number, month: number): number => {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  const daysInMonth = [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return daysInMonth[month - 1] ?? 0;
};

const isValidCalendarDate = (year: number, month: number, day: number): boolean =>
  isValidMonth(month) && day >= 1 && day <= daysInCalendarMonth(year, month);

const isValidClockTime = (hour: number, minute: number, second: number): boolean =>
  hour <= 23 && minute <= 59 && second <= 59;

const isKnownUtcOffset = (offset: string): boolean => {
  if (offset === '-00:00') return false;
  if (offset === 'Z') return true;
  const [offsetHour, offsetMinute] = offset.slice(1).split(':').map(Number);
  return offsetHour <= 23 && offsetMinute <= 59;
};

const isValidSourceObservationTimestamp = (match: RegExpExecArray): boolean => {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  return isValidCalendarDate(year, month, day)
    && isValidClockTime(hour, minute, second)
    && isKnownUtcOffset(match[8]);
};

const parseSourceObservationTimestampText = (value: string): number | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !isValidSourceObservationTimestamp(match)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
};

/** Accept PostgreSQL TIMESTAMPTZ Date objects and the canonical persisted RFC 3339 text form. */
const parseSourceObservationTimestamp = (value: unknown): number | null => {
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }
  return typeof value === 'string' ? parseSourceObservationTimestampText(value) : null;
};

const isNonEmptyEvidenceReference = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/**
 * A source observation can become claim-supported only when a fresh attestation
 * binds the exact source snapshot and excerpt and a trusted adapter authenticates
 * both reviewer identity and independent semantic verification.
 */
const isAuthenticatedClaimSupportObservation = (
  source: SourceObservation,
  patternId: string,
  authenticate?: ClaimSupportAuthenticator,
  nowMs = Date.now(),
): boolean => {
  const attestation = source.claimSupportAttestation;
  const registeredSource = SOURCES.find((item) => item.id === source.sourceId);
  if (!authenticate || !attestation || !registeredSource || source.ok !== true) return false;
  if (!isNonEmptyEvidenceReference(patternId)
      || attestation.patternId !== patternId
      || !registeredSource.patternIds.includes(patternId)) return false;
  if (typeof source.status !== 'number' || !Number.isInteger(source.status) || source.status < 200 || source.status >= 300) return false;
  if (typeof source.evidenceExcerpt !== 'string' || !source.evidenceExcerpt.trim()) return false;
  if (typeof source.contentHash !== 'string' || !/^[a-f0-9]{64}$/i.test(source.contentHash)) return false;
  if (!Number.isSafeInteger(nowMs)
      || !Number.isSafeInteger(registeredSource.cadenceHours)
      || registeredSource.cadenceHours <= 0) return false;

  const observedAt = parseSourceObservationTimestamp(source.observedAt);
  const attestedAt = parseSourceObservationTimestamp(attestation.observedAt);
  const validUntil = parseSourceObservationTimestamp(attestation.validUntil);
  if (observedAt === null || attestedAt === null || validUntil === null) return false;

  const excerptHash = createHash('sha256')
    .update(source.evidenceExcerpt.replace(/\s+/g, ' ').trim(), 'utf8')
    .digest('hex');
  const cadenceMs = registeredSource.cadenceHours * 60 * 60 * 1000;
  if (!Number.isSafeInteger(cadenceMs)) return false;
  if (
    !isNonEmptyEvidenceReference(attestation.evidenceRef)
    || !/^claim-review-[a-f0-9]{24}$/i.test(attestation.evidenceRef)
    || !isNonEmptyEvidenceReference(attestation.claimId)
    || !isNonEmptyEvidenceReference(attestation.claimType)
    || !registeredSource.claimsAllowed.includes(attestation.claimType)
    || attestation.decision !== 'supported'
    || attestation.sourceId !== source.sourceId
    || attestation.sourceRegistryVersion !== 'GEAS-AUTHORITY-2'
    || typeof attestation.sourceContentHash !== 'string'
    || attestation.sourceContentHash.toLowerCase() !== source.contentHash.toLowerCase()
    || typeof attestation.supportingExcerptHash !== 'string'
    || attestation.supportingExcerptHash.toLowerCase() !== excerptHash
    || !isNonEmptyEvidenceReference(attestation.reviewerIdentityRef)
    || !isNonEmptyEvidenceReference(attestation.semanticVerifierRef)
    || attestation.observedAt !== source.observedAt
    || attestedAt !== observedAt
    || observedAt > nowMs
    || nowMs - observedAt >= cadenceMs
    || validUntil <= nowMs
    || validUntil < observedAt
    || validUntil - observedAt > cadenceMs
    || source.finalUrl !== registeredSource.url
  ) return false;

  try {
    const result: unknown = authenticate(Object.freeze({ ...attestation }));
    if (
      result !== null
      && (typeof result === 'object' || typeof result === 'function')
      && typeof (result as { then?: unknown }).then === 'function'
    ) {
      // Async authenticators are unsupported; observe rejection before failing closed.
      Promise.resolve(result).catch(() => undefined);
      return false;
    }
    return result === true;
  } catch {
    return false;
  }
};

const isValidSourceCadence = (cadenceHours: number, nowMs: number): boolean =>
  Number.isFinite(cadenceHours) && cadenceHours > 0 && Number.isFinite(nowMs);

const isSourceObservationExpired = (observedMs: number, cadenceHours: number, nowMs: number): boolean =>
  observedMs > nowMs || nowMs - observedMs >= cadenceHours * 60 * 60 * 1000;

const isParsedSourceObservationDue = (
  observedMs: number | null,
  cadenceHours: number,
  nowMs: number,
): boolean => observedMs === null || isSourceObservationExpired(observedMs, cadenceHours, nowMs);

export const isSourceObservationDue = (
  cadenceHours: number,
  observedAt: string | Date | null | undefined,
  nowMs = Date.now(),
): boolean => !isValidSourceCadence(cadenceHours, nowMs)
  || isParsedSourceObservationDue(parseSourceObservationTimestamp(observedAt), cadenceHours, nowMs);

const FAILED_SOURCE_RETRY_HOURS = 1;

type CachedSourceEvidence = {
  ok: boolean;
  status: number | null;
  contentHash: string | null;
  evidenceExcerpt: string | null;
  evidenceStatus: string;
};

const isSuccessfulHttpStatus = (status: number | null): boolean =>
  Number.isInteger(status) && status !== null
    && ((status >= 200 && status < 300) || status === 304);

const hasValidSha256ContentHash = (contentHash: string | null): boolean =>
  typeof contentHash === 'string' && /^[a-f0-9]{64}$/i.test(contentHash);

const PAGE_CHROME_MARKER_GROUPS: readonly (readonly string[])[] = [
  ['unauthorized frame window'],
  ['you are being redirected to'],
  ['news and announcements', 'aws blog', 'about aws'],
  ['member portal', 'search for'],
  ['initializing search'],
  ['the opentelemetry logo'],
  ['toggle theme light dark auto'],
  ['home docs specification adoption'],
  ['docs specification adoption'],
  ['join search cncf projects'],
  ['navigation menu sign in products platform'],
  ['products platform github repository hosting'],
  ['latest updates contacts'],
  ['announcement history blogs news releases resources'],
  ['how to submit a metric', 'technical reports'],
  ['career hr-resources'],
  ["for ai agents: the site's llms.txt is at"],
];

/** Reject known navigation/interstitial combinations without blacklisting ordinary prose. */
const isSubstantiveEvidenceExcerpt = (excerpt: string | null): excerpt is string => {
  if (typeof excerpt !== 'string' || excerpt.trim().length === 0) return false;
  const normalized = excerpt.toLowerCase();
  return !PAGE_CHROME_MARKER_GROUPS.some((group) => group.every((marker) => normalized.includes(marker)));
};

const isValidContentMatchedExcerpt = (excerpt: string | null): boolean =>
  isSubstantiveEvidenceExcerpt(excerpt);

const isValidSourceAvailableExcerpt = (excerpt: string | null): boolean =>
  excerpt === null || excerpt.trim().length === 0;

const isValidSuccessfulEvidenceShape = (input: CachedSourceEvidence): boolean =>
  (input.evidenceStatus === 'content-matched' && isValidContentMatchedExcerpt(input.evidenceExcerpt))
  || (input.evidenceStatus === 'source-available' && isValidSourceAvailableExcerpt(input.evidenceExcerpt));

const isAdmissibleSuccessfulCache = (input: CachedSourceEvidence): boolean =>
  isSuccessfulHttpStatus(input.status)
  && hasValidSha256ContentHash(input.contentHash)
  && isValidSuccessfulEvidenceShape(input);

const isAllowedFailedHttpStatus = (status: number | null): boolean =>
  status === null || (Number.isInteger(status) && !(status >= 200 && status < 300));

const isAdmissibleFailedCache = (input: CachedSourceEvidence): boolean => {
  if (input.evidenceStatus !== 'not-observed' && input.evidenceStatus !== 'unavailable') return false;
  if (!isAllowedFailedHttpStatus(input.status)) return false;
  return input.evidenceStatus !== 'not-observed' || input.status !== null;
};

const isAdmissibleCachedSourceObservation = (input: CachedSourceEvidence): boolean =>
  input.ok ? isAdmissibleSuccessfulCache(input) : isAdmissibleFailedCache(input);

const isMatchingCachedSourceUrl = (configuredUrl: string, cachedUrl: string | null | undefined): boolean =>
  typeof cachedUrl === 'string' && cachedUrl === configuredUrl;

const isFailedObservationRetryDue = (
  ok: boolean,
  observedAt: string | Date | null | undefined,
  nowMs: number,
): boolean => !ok && isSourceObservationDue(FAILED_SOURCE_RETRY_HOURS, observedAt, nowMs);

type SourceObservationReuseInput = {
  configuredUrl: string;
  cachedUrl: string | null | undefined;
  ok: boolean;
  status: number | null;
  contentHash: string | null;
  evidenceExcerpt: string | null;
  evidenceStatus: string;
  cadenceHours: number;
  observedAt: string | Date | null | undefined;
  nowMs?: number;
};

const isReusableSourceObservationIdentity = (input: SourceObservationReuseInput): boolean =>
  isMatchingCachedSourceUrl(input.configuredUrl, input.cachedUrl)
  && isAdmissibleCachedSourceObservation(input);

const isReusableSourceObservationTime = (input: SourceObservationReuseInput, nowMs: number): boolean =>
  !isFailedObservationRetryDue(input.ok, input.observedAt, nowMs)
  && !isSourceObservationDue(input.cadenceHours, input.observedAt, nowMs);

export const shouldReuseSourceObservation = (input: SourceObservationReuseInput): boolean => {
  const nowMs = input.nowMs ?? Date.now();
  return isReusableSourceObservationIdentity(input)
    && isReusableSourceObservationTime(input, nowMs);
};

const cachedSourceEvidence = (cached: CachedSourceObservation): CachedSourceEvidence => ({
  ok: cached.ok,
  status: cached.status,
  contentHash: cached.content_hash,
  evidenceExcerpt: cached.evidence_excerpt,
  evidenceStatus: cached.evidence_status,
});

const hasCurrentCacheObservationTimestamp = (cachedAt: number | null, nowMs: number): boolean =>
  Number.isFinite(nowMs) && cachedAt !== null && cachedAt <= nowMs;

const hasMatchingConditionalRequestUrl = (configuredUrl: string, cachedUrl: string | null | undefined): boolean =>
  cachedUrl === configuredUrl;

const hasReusableConditionalRequestEvidence = (cached: CachedSourceObservation): boolean =>
  cached.ok && isAdmissibleCachedSourceObservation(cachedSourceEvidence(cached));

const isConditionalRequestCacheUsable = (
  configuredUrl: string,
  cached: CachedSourceObservation,
  nowMs: number,
): boolean => {
  const hasCurrentTimestamp = hasCurrentCacheObservationTimestamp(
    parseSourceObservationTimestamp(cached.observed_at),
    nowMs,
  );
  return hasMatchingConditionalRequestUrl(configuredUrl, cached.source_url)
    && hasReusableConditionalRequestEvidence(cached)
    && hasCurrentTimestamp;
};

export const buildConditionalRequestHeaders = (
  configuredUrl: string,
  cached?: CachedSourceObservation | null,
  nowMs = Date.now(),
): Record<string, string> => {
  const headers: Record<string, string> = {};
  if (!cached || !isConditionalRequestCacheUsable(configuredUrl, cached, nowMs)) return headers;
  if (cached.etag?.trim()) headers['If-None-Match'] = cached.etag;
  if (cached.last_modified?.trim()) headers['If-Modified-Since'] = cached.last_modified;
  return headers;
};

export interface SourceFetchContext {
  /** One clock snapshot shared by conditional request construction and 304 cache validation. */
  nowMs: number;
  observedAt: string;
  conditionalHeaders: Record<string, string>;
}

export const createSourceFetchContext = (
  sourceUrl: string,
  cached?: CachedSourceObservation | null,
  nowMs = Date.now(),
): SourceFetchContext => {
  if (!Number.isFinite(nowMs)) throw new TypeError('source fetch clock must be a finite timestamp');
  return {
    nowMs,
    observedAt: new Date(nowMs).toISOString(),
    conditionalHeaders: buildConditionalRequestHeaders(sourceUrl, cached, nowMs),
  };
};

/**
 * A source-specific extractor change cannot repair an old source-available cache
 * row through a 304 response because the cached row has no excerpt to re-extract.
 * Force one body fetch for this known NIST migration case; keep every other
 * source and already substantive NIST cache entry on the normal validator path.
 */
export const shouldForceUnconditionalSourceRefresh = (
  sourceId: string,
  cached?: CachedSourceObservation | null,
): boolean => sourceId === 'nist-agent-identity-design-tenets'
  && cached?.ok === true
  && cached.evidence_status === 'source-available'
  && !cached.evidence_excerpt?.trim();

const isCachedObservationForSource = (
  source: Pick<ArchitectureSource, 'url'>,
  cached: CachedSourceObservation,
  finalUrl: string,
): boolean =>
  cached.source_url === source.url
  && cached.ok
  && isAdmissibleCachedSourceObservation(cachedSourceEvidence(cached))
  && typeof cached.final_url === 'string'
  && cached.final_url === finalUrl;

const isObservationTimestampCurrent = (timestamp: number | null, nowMs: number): boolean =>
  Number.isFinite(nowMs) && timestamp !== null && timestamp <= nowMs;

const isObservationTimestampMonotonic = (cachedAt: number | null, observedAt: number | null): boolean =>
  cachedAt !== null && observedAt !== null && observedAt >= cachedAt;

const isMonotonicObservationWindow = (
  cachedAt: number | null,
  observedAt: number | null,
  nowMs: number,
): boolean => [
  isObservationTimestampCurrent(cachedAt, nowMs),
  isObservationTimestampCurrent(observedAt, nowMs),
  isObservationTimestampMonotonic(cachedAt, observedAt),
].every(Boolean);

const buildRevalidatedSourceObservation = (
  source: Pick<ArchitectureSource, 'id'>,
  cached: CachedSourceObservation,
  response: { finalUrl: string; etag: string | null; lastModified: string | null },
  observedAt: string,
): SourceObservation => ({
  sourceId: source.id,
  ok: true,
  status: 304,
  contentHash: cached.content_hash,
  observedAt,
  finalUrl: response.finalUrl,
  etag: response.etag ?? cached.etag ?? null,
  lastModified: response.lastModified ?? cached.last_modified ?? null,
  revalidatedNotModified: true,
  evidenceExcerpt: cached.evidence_excerpt,
  evidenceStatus: cached.evidence_status,
});

const isValidNotModifiedRevalidation = (
  source: Pick<ArchitectureSource, 'url'>,
  cached: CachedSourceObservation,
  finalUrl: string,
  observedAt: string,
  nowMs: number,
): boolean => isCachedObservationForSource(source, cached, finalUrl)
  && isMonotonicObservationWindow(
    parseSourceObservationTimestamp(cached.observed_at),
    parseSourceObservationTimestamp(observedAt),
    nowMs,
  );

export const reuseNotModifiedSourceObservation = (
  source: Pick<ArchitectureSource, 'id' | 'url'>,
  cached: CachedSourceObservation | null | undefined,
  response: { finalUrl: string; etag: string | null; lastModified: string | null },
  observedAt: string,
  nowMs = Date.now(),
): SourceObservation | null => {
  if (!cached || !isValidNotModifiedRevalidation(source, cached, response.finalUrl, observedAt, nowMs)) {
    return null;
  }
  return buildRevalidatedSourceObservation(source, cached, response, observedAt);
};

const isAsciiAlphanumericCode = (code: number): boolean =>
  (code >= 48 && code <= 57)
  || (code >= 97 && code <= 122);

const isUppercaseAcronymKeyword = (keyword: string): boolean => {
  if (keyword.length < 2 || keyword.length > 5) return false;
  for (let index = 0; index < keyword.length; index += 1) {
    const code = keyword.charCodeAt(index);
    const isUppercaseLetter = code >= 65 && code <= 90;
    const isDigit = code >= 48 && code <= 57;
    if (!isUppercaseLetter && !isDigit) return false;
  }
  return true;
};

const findStandaloneAcronymIndex = (text: string, keyword: string): number => {
  let candidate = text.indexOf(keyword);
  while (candidate >= 0) {
    const before = candidate > 0 ? text.charCodeAt(candidate - 1) : -1;
    const afterIndex = candidate + keyword.length;
    const after = afterIndex < text.length ? text.charCodeAt(afterIndex) : -1;
    const beforeIsWordCharacter = isAsciiAlphanumericCode(before) || before === 45 || before === 95;
    const afterIsWordCharacter = isAsciiAlphanumericCode(after) || after === 45 || after === 95;
    if (!beforeIsWordCharacter && !afterIsWordCharacter) return candidate;
    candidate = text.indexOf(keyword, candidate + 1);
  }
  return -1;
};

export const findEarliestKeywordIndex = (text: string, keywords: string[]): number => {
  const lower = text.toLowerCase();
  let firstIndex = -1;
  for (const keyword of keywords) {
    const normalizedKeyword = keyword.toLowerCase();
    const matchIndex = isUppercaseAcronymKeyword(keyword)
      ? findStandaloneAcronymIndex(lower, normalizedKeyword)
      : lower.indexOf(normalizedKeyword);
    if (matchIndex >= 0 && (firstIndex < 0 || matchIndex < firstIndex)) firstIndex = matchIndex;
  }
  return firstIndex;
};

export function trimEvidenceExcerptToWordBoundaries(
  text: string,
  start: number,
  end: number,
): string {
  let startIndex = Math.max(0, Math.min(text.length, Math.trunc(start)));
  let endIndex = Math.max(startIndex, Math.min(text.length, Math.trunc(end)));

  if (
    startIndex > 0
    && startIndex < text.length
    && !/\s/u.test(text[startIndex - 1])
    && !/\s/u.test(text[startIndex])
  ) {
    while (startIndex > 0 && !/\s/u.test(text[startIndex - 1])) startIndex -= 1;
  }

  if (
    endIndex > startIndex
    && endIndex < text.length
    && !/\s/u.test(text[endIndex - 1])
    && !/\s/u.test(text[endIndex])
  ) {
    while (endIndex < text.length && !/\s/u.test(text[endIndex])) endIndex += 1;
  }

  return text.slice(startIndex, endIndex).trim();
}

const createEvidenceExcerpt = (text: string, matchIndex: number, contextBefore = 240): string => {
  const start = Math.max(0, matchIndex - contextBefore);
  const end = Math.min(text.length, matchIndex + 760);
  return trimEvidenceExcerptToWordBoundaries(text, start, end);
};

const extractEvidence = (body: string, keywords: string[]): string | null => {
  const text = stripHtmlForEvidence(body);
  const matchIndex = findEarliestKeywordIndex(text, keywords);
  const excerpt = matchIndex < 0 ? null : createEvidenceExcerpt(text, matchIndex);
  return isSubstantiveEvidenceExcerpt(excerpt) ? excerpt : null;
};

const SOURCE_MAX_BYTES = 2 * 1024 * 1024;
const SOURCE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const CURATED_SOURCE_ALLOWED_HOSTS = new Set([
  'airc.nist.gov',
  'atlas.mitre.org',
  'aws.amazon.com',
  'csrc.nist.gov',
  'datatracker.ietf.org',
  'docs.cloud.google.com',
  'docs.nats.io',
  'focus.finops.org',
  'genai.owasp.org',
  'owasp-genai-acs.org',
  'github.com',
  'learn.microsoft.com',
  'opentelemetry.io',
  'raw.githubusercontent.com',
  'securityscorecards.dev',
  'slsa.dev',
  'sre.google',
  'www.cncf.io',
  'www.etsi.org',
  'www.ietf.org',
  'www.iso.org',
  'www.nist.gov',
  'www.opengroup.org',
  'www.rfc-editor.org',
  'www.w3.org',
]);

const CURATED_SOURCE_URLS = new Set(SOURCES.map((source) => new URL(source.url).href));

const hasSecureSourceTransport = (url: URL): boolean => url.protocol === 'https:';

const hasNoSourceCredentials = (url: URL): boolean => !url.username && !url.password;

const hasAllowedSourcePort = (url: URL): boolean => !url.port || url.port === '443';

const usesCuratedSourceHost = (url: URL): boolean =>
  CURATED_SOURCE_ALLOWED_HOSTS.has(url.hostname.toLowerCase());

const isExactCuratedSourceUrl = (url: URL): boolean => CURATED_SOURCE_URLS.has(url.href);

const parseCuratedSourceUrl = (sourceUrl: string): URL | null => {
  try {
    return new URL(sourceUrl);
  } catch {
    return null;
  }
};

const TRUSTED_SOURCE_URL_CHECKS = [
  hasSecureSourceTransport,
  usesCuratedSourceHost,
  hasNoSourceCredentials,
  hasAllowedSourcePort,
  isExactCuratedSourceUrl,
] as const;

export const isTrustedArchitectureSourceUrl = (sourceUrl: string): boolean => {
  const url = parseCuratedSourceUrl(sourceUrl);
  return url !== null && TRUSTED_SOURCE_URL_CHECKS.every((check) => check(url));
};

const validateCuratedSourceUrl = (sourceUrl: string): URL => {
  if (!isTrustedArchitectureSourceUrl(sourceUrl)) {
    throw new Error('curated source URL must use HTTPS on an approved hostname without credentials or unsafe ports');
  }
  return new URL(sourceUrl);
};

const normalizeCuratedPath = (pathname: string): string => {
  let normalized = pathname;
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
};

/**
 * Only source-specific canonical redirects may leave the originally curated path.
 * This keeps legitimate vendor URL moves explicit instead of trusting an entire host.
 */
const CURATED_SOURCE_REDIRECT_PATHS = new Map<string, string[]>([
  [
    'https://www.etsi.org/technologies/multi-access-edge-computing',
    [
      '/technologies/multi-access-edge-computing',
      '/technologies/ict-infrastructure-operations/',
    ],
  ],
]);

const hasExpectedRedirectOrigin = (target: URL, original: URL): boolean =>
  target.protocol === 'https:' && target.origin === original.origin;

const hasNoRedirectCredentials = (target: URL): boolean =>
  !target.username && !target.password;

const hasAllowedRedirectPort = (target: URL): boolean => !target.port || target.port === '443';

const hasPinnedRedirectQuery = (target: URL, original: URL): boolean =>
  target.search === original.search && !target.hash;

const hasAllowedRedirectPath = (target: URL, original: URL): boolean => {
  const permittedPaths = CURATED_SOURCE_REDIRECT_PATHS.get(original.href) ?? [original.pathname];
  const normalizedPath = normalizeCuratedPath(target.pathname);
  return permittedPaths.some((path) => normalizeCuratedPath(path) === normalizedPath);
};

const TRUSTED_REDIRECT_CHECKS = [
  hasExpectedRedirectOrigin,
  hasNoRedirectCredentials,
  hasAllowedRedirectPort,
  hasPinnedRedirectQuery,
  hasAllowedRedirectPath,
] as const;

export const isTrustedCuratedRedirectTarget = (nextUrl: URL, originalUrl: URL): boolean =>
  TRUSTED_REDIRECT_CHECKS.every((check) => check(nextUrl, originalUrl));

/** Redacted redirect target descriptor; path segments can contain bearer tokens, so persist only the origin. */
export const formatCuratedRedirectTargetDiagnostic = (target: URL): string =>
  target.origin;

const resolveCuratedRedirectTarget = async (
  response: Response,
  requestUrl: URL,
  originalUrl: URL,
  redirects: number,
): Promise<URL> => {
  const location = response.headers.get('location');
  await response.body?.cancel();
  if (!location) throw new Error('source redirect is missing a Location header');
  if (redirects === 10) throw new Error('source redirect limit exceeded');

  const nextUrl = new URL(location, requestUrl);
  if (!isTrustedCuratedRedirectTarget(nextUrl, originalUrl)) {
    throw new Error(`source redirect rejected: target ${formatCuratedRedirectTargetDiagnostic(nextUrl)} is outside the source-specific curated redirect paths`);
  }
  return nextUrl;
};

const fetchCuratedRedirectChain = async (
  originalUrl: URL,
  signal: AbortSignal,
  conditionalHeaders: Record<string, string>,
): Promise<{ response: Response; requestUrl: URL }> => {
  let requestUrl = originalUrl;
  for (let redirects = 0; redirects <= 10; redirects += 1) {
    if (!isTrustedCuratedRedirectTarget(requestUrl, originalUrl)) {
      throw new Error(`source fetch rejected: target ${formatCuratedRedirectTargetDiagnostic(requestUrl)} is outside the source-specific curated redirect paths`);
    }
    const response = await fetch(requestUrl.toString(), {
      redirect: 'manual',
      headers: {
        'User-Agent': 'GLORIFIER-GEAS-Architecture-Scientist/2.0',
        Accept: 'text/html,application/xhtml+xml,text/plain',
        ...conditionalHeaders,
      },
      signal,
    });
    if (!SOURCE_REDIRECT_STATUSES.has(response.status)) return { response, requestUrl };
    requestUrl = await resolveCuratedRedirectTarget(response, requestUrl, originalUrl, redirects);
  }
  throw new Error('source redirect limit exceeded or no response returned');
};

const validateCuratedFinalUrl = async (response: Response, requestUrl: URL, originalUrl: URL): Promise<URL> => {
  const finalUrl = new URL(response.url || requestUrl.toString());
  if (!isTrustedCuratedRedirectTarget(finalUrl, originalUrl)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`source redirect rejected: final URL ${formatCuratedRedirectTargetDiagnostic(finalUrl)} must remain within the source-specific curated redirect paths`);
  }
  return finalUrl;
};

const SOURCE_SIZE_LIMIT_ERROR = 'source response exceeds 2 MiB limit';

const validateDeclaredResponseSize = async (response: Response): Promise<void> => {
  const declaredLength = Number(response.headers.get('content-length') ?? 0);
  if (declaredLength > SOURCE_MAX_BYTES) {
    await response.body?.cancel();
    throw new Error(SOURCE_SIZE_LIMIT_ERROR);
  }
};

const readResponseChunks = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ chunks: Uint8Array[]; totalBytes: number }> => {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > SOURCE_MAX_BYTES) {
      await reader.cancel();
      throw new Error(SOURCE_SIZE_LIMIT_ERROR);
    }
    chunks.push(value);
  }
  return { chunks, totalBytes };
};

const combineResponseChunks = (chunks: Uint8Array[], totalBytes: number): Uint8Array => {
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const readBoundedResponseBytes = async (response: Response): Promise<Uint8Array> => {
  await validateDeclaredResponseSize(response);
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const collected = await readResponseChunks(reader);
  return combineResponseChunks(collected.chunks, collected.totalBytes);
};

const fetchCuratedSource = async (
  sourceUrl: string,
  signal: AbortSignal,
  conditionalHeaders: Record<string, string> = {},
): Promise<{ response: Response; finalUrl: URL; body: string }> => {
  const originalUrl = validateCuratedSourceUrl(sourceUrl);
  const { response, requestUrl } = await fetchCuratedRedirectChain(originalUrl, signal, conditionalHeaders);
  const finalUrl = await validateCuratedFinalUrl(response, requestUrl, originalUrl);
  const body = response.status === 304
    ? ''
    : new TextDecoder().decode(await readBoundedResponseBytes(response));
  return { response, finalUrl, body };
};

const SOURCE_PATTERN_KEYWORD_OVERRIDES: Readonly<Record<string, readonly string[]>> = {
  'opentelemetry-semconv': [
    'define a common set of (semantic) attributes',
    'common naming scheme',
  ],
  'owasp-agent-control': [
    'authenticated channel',
    'reconstructable audit trail',
  ],
  'finops-focus-1-4': [
    'The Invoice Detail dataset represents the definitive financial record of charges',
    'PaymentCurrencyInvoiceDetailId provides the necessary lineage',
    'Reconcile Multi-Currency Settlement Using Lineage IDs',
  ],
  'otel-genai-agents': [
    'Describes an in-process GenAI agent',
  ],
  'google-bigquery-external-data-sources': [
    'without first migrating',
    'access delegation',
  ],
  'nist-agent-identity-design-tenets': [
    'Agentic infrastructure enables the unique, cryptographically verifiable identification of agents distinguishable from other identities.',
    'Additionally, as authority is delegated down to sub-agents or downstream services, scopes attenuate so that downstream entities can never claim more authority than the parent.',
    'Agents operate with zero standing privilege, holding no persistent rights when idle.',
    'All access grants are Just-In-Time (JIT), time-bounded and audience-specific.',
    'Every organization defines risk thresholds and tolerances that, when reached, initiate human review of agentic actions.',
    'The logic that determines what an agent attempts to do is architecturally separated from the systems that determine what it is allowed to do.',
    'Organizations maintain deterministic capabilities as the primary mechanism for making access decisions in agentic scenarios.',
    'Agents operate at a scale and velocity that is not achievable for humans',
    'The enterprise maintains an unbroken, tamper-evident chain of custody and append-only body of evidence',
  ],
  'nist-ir-8259r1': [
    'This publication describes recommended activities related to cybersecurity that manufacturers should consider performing before their IoT products are sold to customers.',
  ],
  'nist-ir-8621': [
    'reasoning-layer telemetry, non-human identity governance, authorization-scoped containment',
  ],
};

/**
 * Resolve discovery keywords from a source's declared pattern associations.
 * Source-specific phrases take precedence where broad pattern keywords would
 * otherwise match navigation chrome instead of substantive source content.
 * These excerpts remain analysis evidence, never claim verification.
 */
export const getSourcePatternKeywords = (sourceId: string): string[] => {
  const source = SOURCES.find((item) => item.id === sourceId);
  if (!source) return [];
  const override = SOURCE_PATTERN_KEYWORD_OVERRIDES[sourceId];
  if (override) return [...override];
  const sourcePatternIds = new Set(source.patternIds);
  return [...new Set(
    PATTERN_DEFINITIONS
      .filter((pattern) => sourcePatternIds.has(pattern.id))
      .flatMap((pattern) => pattern.keywords),
  )];
};

/** Extract a source-specific substantive excerpt without promoting it to claim verification. */
export const extractSourceEvidenceExcerpt = (sourceId: string, body: string): string | null => {
  const keywords = getSourcePatternKeywords(sourceId);
  const standardExcerpt = extractEvidence(body, keywords);
  if (standardExcerpt || sourceId !== 'nist-agent-identity-design-tenets') return standardExcerpt;

  // NIST's page can expose an unrelated <article> card before the substantive <main> region.
  // Search the main candidate only when the preferred article extraction yields no evidence.
  const cleaned = removeHtmlChrome(body);
  const mainCandidates = extractTopLevelElements(cleaned, 'main');
  for (const candidate of mainCandidates) {
    const text = stripHtml(candidate);
    const matchIndex = findEarliestKeywordIndex(text, keywords);
    if (matchIndex < 0) continue;
    const excerpt = createEvidenceExcerpt(text, matchIndex, 0);
    if (isSubstantiveEvidenceExcerpt(excerpt)) return excerpt;
  }

  // Some public NIST page variants expose the substantive body through a
  // non-semantic container rather than a literal <main> element. Search only
  // this source's curated, long-form phrases and anchor the excerpt at the
  // exact phrase so unrelated page chrome cannot become supporting evidence.
  const fullPageText = stripHtml(cleaned);
  const fullPageMatchIndex = findEarliestKeywordIndex(fullPageText, keywords);
  if (fullPageMatchIndex >= 0) {
    const excerpt = createEvidenceExcerpt(fullPageText, fullPageMatchIndex, 0);
    if (isSubstantiveEvidenceExcerpt(excerpt)) return excerpt;
  }
  return null;
};

const createUnavailableSourceObservation = (
  sourceId: string,
  observedAt: string,
  status: number | null,
  finalUrl: string | undefined,
  error: string,
): SourceObservation => ({
  sourceId,
  ok: false,
  status,
  contentHash: null,
  observedAt,
  finalUrl,
  evidenceExcerpt: null,
  evidenceStatus: 'unavailable',
  error,
});

const createNotModifiedSourceObservation = (
  source: ArchitectureSource,
  cached: CachedSourceObservation | null | undefined,
  response: Response,
  finalUrl: URL,
  observedAt: string,
  nowMs: number,
): SourceObservation => reuseNotModifiedSourceObservation(
  source,
  cached,
  {
    finalUrl: finalUrl.toString(),
    etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified'),
  },
  observedAt,
  nowMs,
) ?? createUnavailableSourceObservation(
  source.id,
  observedAt,
  304,
  finalUrl.toString(),
  'source returned 304 without valid cached evidence for the exact configured URL',
);

const createFetchedSourceObservation = (
  source: ArchitectureSource,
  response: Response,
  finalUrl: URL,
  body: string,
  observedAt: string,
): SourceObservation => {
  const normalizedText = stripHtml(body);
  const contentHash = createHash('sha256').update(normalizedText).digest('hex');
  const excerpt = response.ok ? extractSourceEvidenceExcerpt(source.id, body) : null;
  const evidenceStatus: EvidenceStatus = excerpt
    ? 'content-matched'
    : response.ok ? 'source-available' : 'not-observed';
  return {
    sourceId: source.id,
    ok: response.ok,
    status: response.status,
    contentHash,
    observedAt,
    finalUrl: finalUrl.toString(),
    etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified'),
    evidenceExcerpt: excerpt,
    evidenceStatus,
    error: response.ok ? undefined : `source fetch returned ${response.status}`,
  };
};

const createSourceFetchFailure = (source: ArchitectureSource, observedAt: string, error: unknown): SourceObservation =>
  createUnavailableSourceObservation(
    source.id,
    observedAt,
    null,
    undefined,
    error instanceof Error ? error.message : 'source fetch failed',
  );

const createSourceFetchObservation = async (
  source: ArchitectureSource,
  cached: CachedSourceObservation | null | undefined,
  context: SourceFetchContext,
  signal: AbortSignal,
): Promise<SourceObservation> => {
  const { response, finalUrl, body } = await fetchCuratedSource(
    source.url,
    signal,
    context.conditionalHeaders,
  );
  if (response.status === 304) {
    return createNotModifiedSourceObservation(
      source,
      cached,
      response,
      finalUrl,
      context.observedAt,
      context.nowMs,
    );
  }
  return createFetchedSourceObservation(source, response, finalUrl, body, context.observedAt);
};

const fetchSource = async (source: ArchitectureSource, cached?: CachedSourceObservation | null): Promise<SourceObservation> => {
  const forceUnconditionalRefresh = shouldForceUnconditionalSourceRefresh(source.id, cached);
  const reusableCachedObservation = forceUnconditionalRefresh ? null : cached;
  const context = createSourceFetchContext(source.url, reusableCachedObservation);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    return await createSourceFetchObservation(source, reusableCachedObservation, context, controller.signal);
  } catch (error) {
    return createSourceFetchFailure(source, context.observedAt, error);
  } finally {
    clearTimeout(timer);
  }
};
type PatternSourceObservation = SourceObservation & { evidenceExcerpt: string };

const isPatternSourceObservation = (
  source: SourceObservation | undefined,
  patternId: string,
  authenticate?: ClaimSupportAuthenticator,
  nowMs = Date.now(),
): source is PatternSourceObservation =>
  source?.ok === true
  && (source.evidenceStatus === 'content-matched'
    || isClaimSupportedEvidence(source.evidenceStatus, source, patternId, authenticate, nowMs))
  && isSubstantiveEvidenceExcerpt(source.evidenceExcerpt);

const createObservedArchitecturePattern = (
  pattern: PatternDefinition,
  source: PatternSourceObservation,
): ArchitecturePattern => ({
  id: pattern.id,
  title: pattern.title,
  domain: pattern.domain,
  evidenceClass: source.evidenceStatus === 'claim-supported' ? 'observed-fact' : 'analysis',
  sourceId: source.sourceId,
  evidenceUrl: SOURCES.find((item) => item.id === source.sourceId)?.url ?? '',
  evidenceExcerpt: source.evidenceExcerpt,
  pattern: pattern.pattern,
  GLORIFIERMapping: pattern.GLORIFIERMapping,
  controlIds: pattern.controlIds,
  lastReviewed: source.observedAt,
});

export const buildObservedArchitecturePatterns = (
  results: SourceObservation[],
  _scanCompletedAt: string,
  authenticate?: ClaimSupportAuthenticator,
  nowMs = Date.now(),
): ArchitecturePattern[] => {
  const observationsBySource = new Map(results.map((result) => [result.sourceId, result]));
  return PATTERN_DEFINITIONS.flatMap((pattern) => {
    const primarySource = observationsBySource.get(pattern.sourceId);
    if (isPatternSourceObservation(primarySource, pattern.id, authenticate, nowMs)) {
      return [createObservedArchitecturePattern(pattern, primarySource)];
    }

    // A curated secondary source may preserve an analysis pattern when its primary source
    // is unavailable. Secondary sources never promote a pattern to observed-fact here.
    const secondarySources = SOURCES
      .filter((source) => source.id !== pattern.sourceId && source.patternIds.includes(pattern.id))
      .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    for (const secondarySource of secondarySources) {
      const observation = observationsBySource.get(secondarySource.id);
      if (observation?.evidenceStatus === 'content-matched'
          && isPatternSourceObservation(observation, pattern.id, undefined, nowMs)) {
        return [createObservedArchitecturePattern(pattern, observation)];
      }
    }
    return [];
  });
};

const indexPatternIdsBySource = (): Map<string, string[]> => {
  const ids = new Map<string, string[]>();
  for (const source of SOURCES) {
    ids.set(source.id, [...source.patternIds]);
  }
  return ids;
};

const architectureEvidenceId = (sourceId: string, contentHash: string | null): string => {
  const digest = contentHash === null ? 'unknown' : contentHash.slice(0, 16);
  return `evidence-${sourceId}-${digest}`;
};

const architectureEvidenceSourceUrl = (sourceId: string): string => {
  const source = SOURCES.find((item) => item.id === sourceId);
  return source ? source.url : '';
};

const architectureEvidencePatternIds = (
  sourceId: string,
  patternIdsBySource: Map<string, string[]>,
): string[] => {
  const patternIds = patternIdsBySource.get(sourceId);
  return patternIds ?? [];
};

const architectureEvidenceContentHash = (contentHash: string | null): string =>
  contentHash ?? 'unknown';

const architectureEvidenceHttpStatus = (status: number | null): number => status ?? 0;

const createArchitectureEvidence = (
  result: PatternSourceObservation,
  patternIdsBySource: Map<string, string[]>,
  patternId?: string,
): ArchitectureEvidence => ({
  id: architectureEvidenceId(result.sourceId, result.contentHash),
  sourceId: result.sourceId,
  sourceUrl: architectureEvidenceSourceUrl(result.sourceId),
  observedAt: result.observedAt,
  contentHash: architectureEvidenceContentHash(result.contentHash),
  excerpt: result.evidenceExcerpt,
  evidenceClass: result.evidenceStatus === 'claim-supported' ? 'observed-fact' : 'analysis',
  sourceStatus: architectureEvidenceHttpStatus(result.status),
  patternIds: result.evidenceStatus === 'claim-supported' && patternId
    ? [patternId]
    : architectureEvidencePatternIds(result.sourceId, patternIdsBySource),
});

export const buildArchitectureEvidence = (
  results: SourceObservation[],
  authenticate?: ClaimSupportAuthenticator,
  nowMs = Date.now(),
): ArchitectureEvidence[] => {
  const patternIdsBySource = indexPatternIdsBySource();
  return results.flatMap((result) => {
    const patternId = result.evidenceStatus === 'claim-supported'
      ? result.claimSupportAttestation?.patternId
      : undefined;
    return isPatternSourceObservation(result, patternId ?? '', authenticate, nowMs)
      ? [createArchitectureEvidence(result, patternIdsBySource, patternId)]
      : [];
  });
};

/**
 * Report source discovery coverage separately from claim verification.
 * A source attempt is not a successful observation, and a keyword-derived
 * analysis pattern is not a claim-supported observed fact.
 */
export const getArchitectureDomainCoverage = (
  domain: ArchitectureDomain,
  results: SourceObservation[],
  patterns: ArchitecturePattern[],
): ArchitectureScanResult['coverage'][ArchitectureDomain] => {
  const domainSources = results.filter((result) =>
    SOURCES.some((source) => source.id === result.sourceId && source.domain === domain));
  const availableSources = domainSources.filter((result) => result.ok).length;
  const domainPatterns = patterns.filter((pattern) => pattern.domain === domain);
  const discoveredPatterns = domainPatterns.length;
  const analysisPatterns = domainPatterns.filter((pattern) => pattern.evidenceClass === 'analysis').length;
  const claimSupportedPatterns = domainPatterns.filter((pattern) => pattern.evidenceClass === 'observed-fact').length;
  const recommendationPatterns = domainPatterns.filter((pattern) => pattern.evidenceClass === 'recommendation').length;
  let status: ArchitectureScanResult['coverage'][ArchitectureDomain]['status'];
  if (availableSources === 0) {
    status = 'source-unavailable';
  } else if (discoveredPatterns > 0) {
    status = 'discovery-covered';
  } else {
    status = 'no-discovered-pattern';
  }
  return {
    sources: domainSources.length,
    availableSources,
    unavailableSources: domainSources.length - availableSources,
    discoveredPatterns,
    analysisPatterns,
    claimSupportedPatterns,
    recommendationPatterns,
    status,
  };
};

const coverage = (
  results: SourceObservation[],
  patterns: ArchitecturePattern[],
): ArchitectureScanResult['coverage'] => {
  const output = {} as ArchitectureScanResult['coverage'];
  const domains = [...new Set(SOURCES.map((source) => source.domain))] as ArchitectureDomain[];
  domains.forEach((domain) => {
    output[domain] = getArchitectureDomainCoverage(domain, results, patterns);
  });
  return output;
};

const UNKNOWN_DRIFT_OBSERVATION = 'No fresh runtime comparison evidence was supplied to this baseline assessment; implementation state is UNKNOWN.';

const createUnknownDriftFinding = (
  id: string,
  controlId: string,
  severity: RiskLevel,
  intended: string,
  recommendation: string,
  createdAt: string,
): DriftFinding => ({
  id,
  controlId,
  status: 'unknown',
  severity,
  intended,
  observed: UNKNOWN_DRIFT_OBSERVATION,
  evidenceRefs: [],
  recommendation,
  createdAt,
});

type DriftFindingDefinition = readonly [
  id: string,
  controlId: string,
  severity: RiskLevel,
  intended: string,
  recommendation: string,
];

const DRIFT_FINDING_DEFINITIONS: readonly DriftFindingDefinition[] = [
  [
    'drift-agent-identity',
    'AUTH-01',
    'high',
    'Agents have explicit identity, delegation scope, audience, expiration and revocation semantics.',
    'Adopt AgentIdentityContract for governed agent actions.',
  ],
  [
    'drift-telemetry-contract',
    'OBS-01',
    'medium',
    'Agent/model/tool/deployment/outcome events share stable correlation semantics.',
    'Adopt a versioned GEAS telemetry contract.',
  ],
  [
    'drift-evidence-minimization',
    'EVID-01',
    'medium',
    'Evidence has integrity, classification, retention and disclosure controls.',
    'Add classification, redaction, retention and selective-disclosure metadata.',
  ],
  [
    'drift-policy-enforcement',
    'POL-01',
    'medium',
    'Applicable policies are machine-evaluable before governed execution.',
    'Publish versioned policies and add enforcement adapters.',
  ],
  [
    'drift-provenance',
    'SUPPLY-01',
    'high',
    'Software, model, provider and deployment dependencies have traceable provenance.',
    'Link provider/model/software/deployment provenance into one evidence graph.',
  ],
  [
    'drift-finops',
    'FIN-01',
    'low',
    'Material architecture choices record cost, value and placement tradeoffs.',
    'Add normalized cost/usage attribution and verified-outcome correlation.',
  ],
  [
    'drift-daemon-ha',
    'STATE-01',
    'high',
    'Long-running governed work has durable ownership, checkpoint and recovery semantics.',
    'Evaluate durable lease/checkpoint coordination before claiming HA.',
  ],
  [
    'drift-architecture-reconciliation',
    'GOV-01',
    'high',
    'Desired, declared, deployed, observed and verified states are reconciled.',
    'Persist the five-state reconciliation and never infer compliance from missing evidence.',
  ],
];

const drift = (): DriftFinding[] => {
  const createdAt = new Date().toISOString();
  return DRIFT_FINDING_DEFINITIONS.map(([id, controlId, severity, intended, recommendation]) =>
    createUnknownDriftFinding(id, controlId, severity, intended, recommendation, createdAt));
};
export const initializeGeasArchitectureScientist = async (): Promise<void> => {
  const db = getPostgresPool();
  await applySchema(db, `
    CREATE TABLE IF NOT EXISTS geas_architecture_scans (
      scan_id TEXT PRIMARY KEY,
      started_at TIMESTAMPTZ NOT NULL,
      completed_at TIMESTAMPTZ NOT NULL,
      result JSONB NOT NULL
    );

    CREATE TABLE IF NOT EXISTS geas_source_observations (
      source_id TEXT PRIMARY KEY,
      observed_at TIMESTAMPTZ NOT NULL,
      ok BOOLEAN NOT NULL,
      status INTEGER,
      content_hash TEXT,
      evidence_excerpt TEXT,
      evidence_status TEXT NOT NULL DEFAULT 'unavailable',
      error TEXT,
      final_url TEXT,
      etag TEXT,
      last_modified TEXT,
      source_url TEXT
    );
    -- CREATE TABLE IF NOT EXISTS does not add columns to pre-existing legacy tables.
    -- Add every column consumed by GEAS reads/writes using safe, idempotent migrations.
    ALTER TABLE geas_source_observations ADD COLUMN IF NOT EXISTS status INTEGER;
    ALTER TABLE geas_source_observations ADD COLUMN IF NOT EXISTS content_hash TEXT;
    ALTER TABLE geas_source_observations ADD COLUMN IF NOT EXISTS evidence_status TEXT NOT NULL DEFAULT 'unavailable';
    ALTER TABLE geas_source_observations ADD COLUMN IF NOT EXISTS error TEXT;
    ALTER TABLE geas_source_observations ADD COLUMN IF NOT EXISTS evidence_excerpt TEXT;
    ALTER TABLE geas_source_observations ADD COLUMN IF NOT EXISTS final_url TEXT;
    ALTER TABLE geas_source_observations ADD COLUMN IF NOT EXISTS etag TEXT;
    ALTER TABLE geas_source_observations ADD COLUMN IF NOT EXISTS last_modified TEXT;
    ALTER TABLE geas_source_observations ADD COLUMN IF NOT EXISTS source_url TEXT;

    CREATE TABLE IF NOT EXISTS geas_architecture_evidence (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      source_url TEXT NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL,
      content_hash TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      evidence_class TEXT NOT NULL DEFAULT 'analysis',
      source_status INTEGER NOT NULL,
      pattern_ids JSONB NOT NULL DEFAULT '[]'::jsonb
    );

    ALTER TABLE geas_architecture_evidence ALTER COLUMN evidence_class SET DEFAULT 'analysis';
    UPDATE geas_architecture_evidence SET evidence_class = 'analysis' WHERE evidence_class = 'observed-fact';

    CREATE TABLE IF NOT EXISTS geas_agent_identity_contracts (
      subject TEXT PRIMARY KEY,
      contract JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS geas_governed_action_evidence (
      id TEXT PRIMARY KEY,
      action_hash TEXT NOT NULL,
      actor_identity TEXT,
      authority_ref TEXT,
      capability TEXT,
      policy_decision_ref TEXT,
      execution_identity TEXT,
      provider TEXT,
      model TEXT,
      tool TEXT,
      trace_id TEXT,
      evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
      outcome_ref TEXT,
      economic_impact_ref TEXT,
      verification_status TEXT NOT NULL DEFAULT 'UNKNOWN',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS geas_architecture_scan_leases (
      lease_name TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      acquired_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL
    );

    CREATE TABLE IF NOT EXISTS geas_agent_telemetry_contracts (
      trace_id TEXT PRIMARY KEY,
      contract JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS geas_finops_evidence (
      id TEXT PRIMARY KEY,
      contract JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS geas_evidence_governance (
      evidence_id TEXT PRIMARY KEY,
      governance JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS geas_architecture_reconciliations (
      id TEXT PRIMARY KEY,
      resource_id TEXT NOT NULL,
      desired JSONB NOT NULL,
      declared JSONB NOT NULL,
      deployed JSONB NOT NULL,
      observed JSONB NOT NULL,
      verified JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'UNKNOWN',
      evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
};

const acquireArchitectureScanLease = async (ownerId: string, ttlMinutes = 30): Promise<boolean> => {
  try {
    await initializeGeasArchitectureScientist();
    const db = getPostgresPool();
    const result = await db.query(
      "INSERT INTO geas_architecture_scan_leases(lease_name, owner_id, acquired_at, expires_at) VALUES($1, $2, NOW(), NOW() + ($3 || ' minutes')::interval) ON CONFLICT(lease_name) DO UPDATE SET owner_id = EXCLUDED.owner_id, acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at WHERE geas_architecture_scan_leases.expires_at < NOW() RETURNING owner_id",
      ['global', ownerId, String(ttlMinutes)],
    );
    return result.rowCount === 1;
  } catch (error) {
    throw new Error(
      `GEAS architecture scan lease acquisition failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
};

const releaseArchitectureScanLease = async (ownerId: string): Promise<void> => {
  try {
    const db = getPostgresPool();
    await db.query('DELETE FROM geas_architecture_scan_leases WHERE lease_name = $1 AND owner_id = $2', ['global', ownerId]);
  } catch {
    // Expiration provides recovery if cleanup cannot run.
  }
};

const shouldPersistArchitectureScan = (): boolean =>
  String(process.env.GEAS_SCAN_PERSIST ?? 'true').toLowerCase() !== 'false';

const loadPreviousSourceObservations = async (
  persist: boolean,
): Promise<Map<string, CachedSourceObservation>> => {
  const previous = new Map<string, CachedSourceObservation>();
  if (!persist) return previous;
  try {
    const db = getPostgresPool();
    const prior = await db.query(
      'SELECT source_id, observed_at, ok, status, content_hash, evidence_excerpt, evidence_status, error, final_url, etag, last_modified, source_url FROM geas_source_observations',
    );
    for (const row of prior.rows) previous.set(String(row.source_id), row);
  } catch (error) {
    console.warn('[GEAS] source cadence cache unavailable; scanning all sources:', error instanceof Error ? error.message : error);
  }
  return previous;
};

const sourceObservationTimestamp = (observedAt: string | Date): string =>
  observedAt instanceof Date ? observedAt.toISOString() : new Date(observedAt).toISOString();

const reuseCachedSourceObservation = (
  source: ArchitectureSource,
  cached: CachedSourceObservation,
): SourceObservation => ({
  sourceId: source.id,
  ok: cached.ok,
  status: cached.status,
  contentHash: cached.content_hash,
  observedAt: sourceObservationTimestamp(cached.observed_at),
  reusedCachedObservation: true,
  finalUrl: cached.final_url ?? undefined,
  etag: cached.etag ?? null,
  lastModified: cached.last_modified ?? null,
  evidenceExcerpt: cached.evidence_excerpt,
  evidenceStatus: cached.evidence_status,
  error: cached.error ?? undefined,
});

const getSourceObservation = (
  source: ArchitectureSource,
  cached: CachedSourceObservation | undefined,
  nowMs: number,
): Promise<SourceObservation> => {
  const reusable = cached && shouldReuseSourceObservation({
    configuredUrl: source.url,
    cachedUrl: cached.source_url,
    ok: cached.ok,
    status: cached.status,
    contentHash: cached.content_hash,
    evidenceExcerpt: cached.evidence_excerpt,
    evidenceStatus: cached.evidence_status,
    cadenceHours: source.cadenceHours,
    observedAt: cached.observed_at,
    nowMs,
  });
  return reusable && cached
    ? Promise.resolve(reuseCachedSourceObservation(source, cached))
    : fetchSource(source, cached);
};

const collectSourceObservations = (
  previous: Map<string, CachedSourceObservation>,
  nowMs: number,
): Promise<SourceObservation[]> =>
  Promise.all(SOURCES.map((source) => getSourceObservation(source, previous.get(source.id), nowMs)));

const buildArchitectureScanResult = (
  scanId: string,
  startedAt: string,
  sources: SourceObservation[],
): ArchitectureScanResult => {
  const completedAt = new Date().toISOString();
  const patterns = buildObservedArchitecturePatterns(sources, completedAt);
  const evidence = buildArchitectureEvidence(sources);
  return {
    scanId,
    repositoryRevision: process.env.GITHUB_SHA ?? 'unknown',
    startedAt,
    completedAt,
    sources,
    evidence,
    patterns,
    drift: drift(),
    recommendations: [...RECOMMENDATIONS],
    coverage: coverage(sources, patterns),
    irreversibleChangesExecuted: false,
    architectureStateModel: ['desired', 'declared', 'deployed', 'observed', 'verified'],
    sourcePolicyVersion: 'GEAS-AUTHORITY-2',
  };
};

const sourceObservationPersistenceValues = (source: SourceObservation) => {
  const configuredSource = SOURCES.find(candidate => candidate.id === source.sourceId);
  return [
    source.sourceId,
    source.observedAt,
    source.ok,
    source.status,
    source.contentHash,
    source.evidenceExcerpt,
    source.evidenceStatus,
    source.error ?? null,
    source.finalUrl ?? null,
    source.etag ?? null,
    source.lastModified ?? null,
    configuredSource?.url ?? null,
  ];
};

const persistSourceObservation = async (
  db: ReturnType<typeof getPostgresPool>,
  source: SourceObservation,
): Promise<void> => {
  await db.query(
    'INSERT INTO geas_source_observations(source_id, observed_at, ok, status, content_hash, evidence_excerpt, evidence_status, error, final_url, etag, last_modified, source_url) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT(source_id) DO UPDATE SET observed_at = EXCLUDED.observed_at, ok = EXCLUDED.ok, status = EXCLUDED.status, content_hash = EXCLUDED.content_hash, evidence_excerpt = EXCLUDED.evidence_excerpt, evidence_status = EXCLUDED.evidence_status, error = EXCLUDED.error, final_url = EXCLUDED.final_url, etag = EXCLUDED.etag, last_modified = EXCLUDED.last_modified, source_url = EXCLUDED.source_url WHERE ROW(geas_source_observations.observed_at, geas_source_observations.ok, geas_source_observations.status, geas_source_observations.content_hash, geas_source_observations.evidence_excerpt, geas_source_observations.evidence_status, geas_source_observations.error, geas_source_observations.final_url, geas_source_observations.etag, geas_source_observations.last_modified, geas_source_observations.source_url) IS DISTINCT FROM ROW(EXCLUDED.observed_at, EXCLUDED.ok, EXCLUDED.status, EXCLUDED.content_hash, EXCLUDED.evidence_excerpt, EXCLUDED.evidence_status, EXCLUDED.error, EXCLUDED.final_url, EXCLUDED.etag, EXCLUDED.last_modified, EXCLUDED.source_url)',
    sourceObservationPersistenceValues(source),
  );
};

const persistSourceObservations = async (
  db: ReturnType<typeof getPostgresPool>,
  sources: SourceObservation[],
): Promise<void> => {
  for (const source of sources) {
    await persistSourceObservation(db, source);
  }
};

const persistArchitectureEvidence = async (
  db: ReturnType<typeof getPostgresPool>,
  item: ArchitectureEvidence,
): Promise<void> => {
  await db.query(
    'INSERT INTO geas_architecture_evidence(id, source_id, source_url, observed_at, content_hash, excerpt, evidence_class, source_status, pattern_ids) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT(id) DO UPDATE SET source_id = EXCLUDED.source_id, source_url = EXCLUDED.source_url, observed_at = EXCLUDED.observed_at, content_hash = EXCLUDED.content_hash, excerpt = EXCLUDED.excerpt, evidence_class = EXCLUDED.evidence_class, source_status = EXCLUDED.source_status, pattern_ids = EXCLUDED.pattern_ids WHERE ROW(geas_architecture_evidence.source_id, geas_architecture_evidence.source_url, geas_architecture_evidence.observed_at, geas_architecture_evidence.content_hash, geas_architecture_evidence.excerpt, geas_architecture_evidence.evidence_class, geas_architecture_evidence.source_status, geas_architecture_evidence.pattern_ids) IS DISTINCT FROM ROW(EXCLUDED.source_id, EXCLUDED.source_url, EXCLUDED.observed_at, EXCLUDED.content_hash, EXCLUDED.excerpt, EXCLUDED.evidence_class, EXCLUDED.source_status, EXCLUDED.pattern_ids)',
    [
      item.id, item.sourceId, item.sourceUrl, item.observedAt, item.contentHash, item.excerpt,
      item.evidenceClass, item.sourceStatus, JSON.stringify(item.patternIds),
    ],
  );
};

const persistArchitectureEvidenceRows = async (
  db: ReturnType<typeof getPostgresPool>,
  evidence: ArchitectureEvidence[],
): Promise<void> => {
  for (const item of evidence) {
    await persistArchitectureEvidence(db, item);
  }
};

const persistArchitectureScanResult = async (result: ArchitectureScanResult): Promise<void> => {
  await initializeGeasArchitectureScientist();
  const db = getPostgresPool();
  await db.query(
    'INSERT INTO geas_architecture_scans(scan_id, started_at, completed_at, result) VALUES($1, $2, $3, $4)',
    [result.scanId, result.startedAt, result.completedAt, result],
  );
  await persistSourceObservations(db, result.sources);
  await persistArchitectureEvidenceRows(db, result.evidence);
};

const executeArchitectureScan = async (
  scanId: string,
  startedAt: string,
  persist: boolean,
): Promise<ArchitectureScanResult> => {
  const previous = await loadPreviousSourceObservations(persist);
  const sources = await collectSourceObservations(previous, Date.now());
  const result = buildArchitectureScanResult(scanId, startedAt, sources);
  if (persist) {
    try {
      await persistArchitectureScanResult(result);
    } catch (error) {
      console.warn('[GEAS] architecture scan persistence deferred:', error instanceof Error ? error.message : error);
    }
  }
  return result;
};

export const runGeasArchitectureScan = async (): Promise<ArchitectureScanResult> => {
  const persist = shouldPersistArchitectureScan();
  const ownerId = `geas-scanner-${randomUUID()}`;
  if (persist && !(await acquireArchitectureScanLease(ownerId))) {
    throw new Error('GEAS architecture scan lease is held by another instance');
  }
  try {
    const scanId = `geas-scan-${randomUUID()}`;
    const startedAt = new Date().toISOString();
    return await executeArchitectureScan(scanId, startedAt, persist);
  } finally {
    if (persist) await releaseArchitectureScanLease(ownerId);
  }
};

export const persistEvidenceGovernance = async (evidenceId: string, governance: EvidenceGovernance) => {
  await initializeGeasArchitectureScientist();
  const db = getPostgresPool();
  await db.query('INSERT INTO geas_evidence_governance(evidence_id, governance, updated_at) VALUES($1, $2, NOW()) ON CONFLICT(evidence_id) DO UPDATE SET governance = EXCLUDED.governance, updated_at = NOW()', [evidenceId, JSON.stringify(governance)]);
  return governance;
};

export const persistAgentTelemetryContract = async (contract: AgentTelemetryContract) => {
  await initializeGeasArchitectureScientist();
  const db = getPostgresPool();
  await db.query('INSERT INTO geas_agent_telemetry_contracts(trace_id, contract) VALUES($1, $2) ON CONFLICT(trace_id) DO UPDATE SET contract = EXCLUDED.contract', [contract.traceId, JSON.stringify(contract)]);
  return contract;
};

export const persistFinOpsEvidence = async (contract: FinOpsEvidenceContract) => {
  await initializeGeasArchitectureScientist();
  const db = getPostgresPool();
  const id = `finops-evidence-${createHash('sha256').update(JSON.stringify(contract)).digest('hex')}`;
  await db.query('INSERT INTO geas_finops_evidence(id, contract) VALUES($1, $2) ON CONFLICT(id) DO UPDATE SET contract = EXCLUDED.contract', [id, JSON.stringify(contract)]);
  return { id, ...contract };
};

const memory: { last?: ArchitectureScanResult } = {};

export const getLatestGeasArchitectureScan = async () => {
  try {
    await initializeGeasArchitectureScientist();
    const db = getPostgresPool();
    const result = await db.query('SELECT result FROM geas_architecture_scans ORDER BY started_at DESC LIMIT 1');
    const row = result.rows[0];
    if (!row) return null;
    memory.last = row.result as ArchitectureScanResult;
    return memory.last;
  } catch {
    return memory.last ?? null;
  }
};

export const getGeasArchitectureModel = () => ({
    version: 'GEAS-ARCHITECTURE-SCIENTIST-2.0',
    operatingRule: 'GEAS may observe, compare, explain, prioritize and recommend; it must not autonomously apply irreversible production changes.',
    sourcePolicy: 'Only curated authoritative public sources are accepted as architecture evidence.',
    sourcePolicyVersion: 'GEAS-AUTHORITY-2',
    evidencePolicy: 'Source availability and keyword matches are not claim verification. A pattern is labeled observed-fact only when its evidence status is claim-supported; absent claim-validation evidence remains UNKNOWN.',
    unknownPolicy: 'Missing or unavailable evidence remains UNKNOWN; no compliance is inferred from absence of evidence.',
    architectureStateModel: ['desired', 'declared', 'deployed', 'observed', 'verified'],
    domains: [...new Set(SOURCES.map((source) => source.domain))],
    sources: SOURCES,
    patterns: PATTERN_DEFINITIONS,
    controls: CONTROLS,
    drift: drift(),
    reliabilityContract: RELIABILITY_CONTRACT,
    sovereigntyDefaults: SOVEREIGNTY_DEFAULTS,
    aiLifecycle: ['design', 'build', 'evaluate', 'deploy', 'operate', 'monitor', 'retire'],
    architectureBaseline: GLORIFIER_ARCHITECTURE_MODEL,
    recommendations: RECOMMENDATIONS,
});

export const getGeasArchitectureSources = () => {
  return SOURCES;
};

export const getGeasArchitecturePatterns = () => {
  return PATTERN_DEFINITIONS;
};

export const getGeasArchitectureControls = () => {
  return CONTROLS;
};

export const getGeasArchitectureReliabilityContract = () => {
  return RELIABILITY_CONTRACT;
};

export const getGeasSovereigntyDefaults = () => {
  return SOVEREIGNTY_DEFAULTS;
};

export const createAgentIdentityContract = (input: Omit<AgentIdentityContract, 'identityType'> & { identityType?: AgentIdentityContract['identityType'] }): AgentIdentityContract => ({
  identityType: input.identityType ?? 'agent',
  ...input,
});

export const persistAgentIdentityContract = async (contract: AgentIdentityContract) => {
  await initializeGeasArchitectureScientist();
  const db = getPostgresPool();
  await db.query(
    'INSERT INTO geas_agent_identity_contracts(subject, contract, updated_at) VALUES($1, $2, NOW()) ON CONFLICT(subject) DO UPDATE SET contract = EXCLUDED.contract, updated_at = NOW()',
    [contract.subject, JSON.stringify(contract)],
  );
  return contract;
};

export const createTokenLifecycleContract = (input: Omit<TokenLifecycleContract, 'verificationRequired' | 'replayProtectionRequired'> & Partial<Pick<TokenLifecycleContract, 'verificationRequired' | 'replayProtectionRequired'>>): TokenLifecycleContract => ({
  verificationRequired: true,
  replayProtectionRequired: true,
  ...input,
});

export const createGovernedActionEvidencePackage = (input: Omit<GovernedActionEvidencePackage, 'id' | 'actionHash' | 'createdAt' | 'verificationStatus'> & { verificationStatus?: GovernedActionEvidencePackage['verificationStatus'] }): GovernedActionEvidencePackage => {
  const canonical = JSON.stringify({
    actorIdentity: input.actorIdentity,
    authorityRef: input.authorityRef,
    capability: input.capability,
    policyDecisionRef: input.policyDecisionRef,
    executionIdentity: input.executionIdentity,
    provider: input.provider,
    model: input.model,
    tool: input.tool,
    traceId: input.traceId,
    evidenceRefs: input.evidenceRefs,
    outcomeRef: input.outcomeRef,
    economicImpactRef: input.economicImpactRef,
  });

  return {
    ...input,
    id: `gaep-${randomUUID()}`,
    actionHash: createHash('sha256').update(canonical).digest('hex'),
    verificationStatus: input.verificationStatus ?? 'UNKNOWN',
    createdAt: new Date().toISOString(),
  };
};

export const persistGovernedActionEvidencePackage = async (pkg: GovernedActionEvidencePackage) => {
  await initializeGeasArchitectureScientist();
  const db = getPostgresPool();
  await db.query(
    'INSERT INTO geas_governed_action_evidence(id, action_hash, actor_identity, authority_ref, capability, policy_decision_ref, execution_identity, provider, model, tool, trace_id, evidence_refs, outcome_ref, economic_impact_ref, verification_status, created_at) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW()) ON CONFLICT(id) DO UPDATE SET action_hash = EXCLUDED.action_hash, actor_identity = EXCLUDED.actor_identity, authority_ref = EXCLUDED.authority_ref, capability = EXCLUDED.capability, policy_decision_ref = EXCLUDED.policy_decision_ref, execution_identity = EXCLUDED.execution_identity, provider = EXCLUDED.provider, model = EXCLUDED.model, tool = EXCLUDED.tool, trace_id = EXCLUDED.trace_id, evidence_refs = EXCLUDED.evidence_refs, outcome_ref = EXCLUDED.outcome_ref, economic_impact_ref = EXCLUDED.economic_impact_ref, verification_status = EXCLUDED.verification_status, created_at = EXCLUDED.created_at',
    [pkg.id, pkg.actionHash, pkg.actorIdentity, pkg.authorityRef, pkg.capability, pkg.policyDecisionRef, pkg.executionIdentity, pkg.provider ?? null, pkg.model ?? null, pkg.tool ?? null, pkg.traceId ?? null, JSON.stringify(pkg.evidenceRefs), pkg.outcomeRef ?? null, pkg.economicImpactRef ?? null, pkg.verificationStatus],
  );
  return pkg;
};

export const createAIImpactAssessment = (input: Omit<AIImpactAssessment, 'id' | 'createdAt'>): AIImpactAssessment => ({
  ...input,
  id: `impact-${randomUUID()}`,
  createdAt: new Date().toISOString(),
});

export const createFinOpsArchitectureDecision = (input: Omit<FinOpsArchitectureDecision, 'id'>): FinOpsArchitectureDecision => ({
  ...input,
  id: `finops-${randomUUID()}`,
});

export const persistArchitectureReconciliation = async (input: {
  id?: string;
  resourceId: string;
  desired: Record<string, unknown>;
  declared: Record<string, unknown>;
  deployed: Record<string, unknown>;
  observed: Record<string, unknown>;
  verified: Record<string, unknown>;
  status?: string;
  evidenceRefs?: string[];
}) => {
  await initializeGeasArchitectureScientist();
  const db = getPostgresPool();
  const id = input.id ?? `reconcile-${randomUUID()}`;
  await db.query(
    'INSERT INTO geas_architecture_reconciliations(id, resource_id, desired, declared, deployed, observed, verified, status, evidence_refs) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT(id) DO UPDATE SET resource_id = EXCLUDED.resource_id, desired = EXCLUDED.desired, declared = EXCLUDED.declared, deployed = EXCLUDED.deployed, observed = EXCLUDED.observed, verified = EXCLUDED.verified, status = EXCLUDED.status, evidence_refs = EXCLUDED.evidence_refs',
    [id, input.resourceId, JSON.stringify(input.desired), JSON.stringify(input.declared), JSON.stringify(input.deployed), JSON.stringify(input.observed), JSON.stringify(input.verified), input.status ?? 'UNKNOWN', JSON.stringify(input.evidenceRefs ?? [])],
  );
  return { ...input, id };
};

let scannerTimer: ReturnType<typeof setInterval> | undefined;

export const startGeasArchitectureScientistDaemon = () => {
  if (scannerTimer) return;
  const enabled = String(process.env.GEAS_ARCHITECTURE_SCAN_ENABLED ?? 'true').toLowerCase() !== 'false';
  if (!enabled) return;

  const configuredHours = Number(process.env.GEAS_ARCHITECTURE_SCAN_INTERVAL_HOURS ?? 1);
  const hours = Number.isFinite(configuredHours) ? Math.max(1, configuredHours) : 1;
  void runGeasArchitectureScan().catch((error) => {
    console.warn('[GEAS] initial architecture scan deferred:', error instanceof Error ? error.message : error);
  });

  scannerTimer = setInterval(() => {
    void runGeasArchitectureScan().catch((error) => {
      console.warn('[GEAS] scheduled architecture scan deferred:', error instanceof Error ? error.message : error);
    });
  }, hours * 60 * 60 * 1000);

  scannerTimer.unref?.();
};
