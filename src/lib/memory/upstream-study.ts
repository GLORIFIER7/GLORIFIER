import { evaluateUpstreamStudy } from '../../../digital-me/src/knowledge-upstream-review.mjs';
import { evaluateGeasPolicy } from '../governance/geas-policy-engine.ts';
import { formatMemoryBundle, memoryV2Format, sha256 } from './memory-record-v2.ts';
import type { MemoryScope, PostgresMemoryHistoryStore } from './postgres-memory-history.ts';

interface StudyInput {
  directory: string;
  headSha256: string;
  spdxBytes: Buffer;
  repository: string;
  observedAt: string;
  sourceBytes: Buffer;
  licenseBytes: Buffer;
}

/**
 * Server-side dry run. The trusted host supplies an authenticated, read-authorized
 * namespace and a retained checkpoint digest. Rebuild the note from the pin,
 * never from a deserialized "review". Do not give this path a write capability.
 * The existing reviewed import transaction remains the only apply step.
 */
export async function planUpstreamStudy(
  store: Pick<PostgresMemoryHistoryStore, 'planImport'>,
  {tenantId, subjectId}: MemoryScope,
  {directory, headSha256, spdxBytes, repository, observedAt, sourceBytes, licenseBytes}: StudyInput,
) {
  const {pattern, study, organizationId, spdxSha256} = evaluateUpstreamStudy(
    directory, headSha256, spdxBytes, repository, observedAt, sourceBytes, licenseBytes,
  );
  // A pinned study describes one observation. Refuse producer contract drift
  // before constructing or reading an import plan.
  const candidates = study.batch?.candidates;
  if (!Array.isArray(candidates) || candidates.length !== 1 || !candidates[0]?.candidate) {
    throw new Error('Upstream study must produce exactly one candidate');
  }
  const {memoryCandidate, catalogReference} = candidates[0].candidate;
  const {memoryKey, sourceRef} = memoryCandidate;
  const provenance = {
    organizationId, repositoryId: pattern.id, repository, headSha256, spdxSha256,
    catalogSha256: catalogReference.catalogSha256, attribution: study.source_url,
    license: {identifier: study.reported_spdx, url: study.license_url, sha256: study.license_sha256, cleared: false},
    capability: pattern.capability, target: pattern.target,
  };
  const bundle = formatMemoryBundle([{
    format: memoryV2Format, tenantId, subjectId, memoryKey, category: 'fact', sourceRef,
    recordId: `mem_${sha256(JSON.stringify([tenantId, subjectId, memoryKey])).slice(0,32)}`,
    content: JSON.stringify({...JSON.parse(memoryCandidate.content), provenance}),
    status: 'NOT VERIFIED', classification: 'internal', sourceRevision: study.revision,
    sourceSha256: pattern.sha256, version: 1, supersedesSha256: null, expiresAt: null,
    createdAt: observedAt, updatedAt: observedAt,
  }]);
  const policy = evaluateGeasPolicy({actorType:'agent', action:'knowledge.memory.import',
    risk:'high', hasEvidence:true, evidenceVerified:false});
  const plan = await store.planImport({tenantId, subjectId}, bundle);
  if (plan.tenantId !== tenantId || plan.subjectId !== subjectId || plan.bundleSha256 !== sha256(bundle)) {
    throw new Error('Unbound upstream memory plan');
  }
  return {plan, bundle, policy, licenseCleared:false, admissionAuthorized:false, recordsAdmitted:0,
    executionAuthorized:false, integrationVerified:false} as const;
}
