// Offline review only. The caller retains trusted heads outside the cache.
// Never accept a caller's SPDX index, study note, reported verdict or commands.
import {pathToFileURL} from 'node:url';
import {
  compareOrganizationCheckpoints, readCheckpointInput, readOrganizationSnapshot,
} from '../../scripts/geas-upstream-checkpoint.mjs';
import {REVIEW_CANDIDATES, preparePinnedStudy} from '../../scripts/geas-upstream-discovery.mjs';
import {screenGitHubMetadataLicenses} from '../../scripts/geas-upstream-license-screen.mjs';

const studies = new Map(REVIEW_CANDIDATES.filter(c => c.study).map(c => [c.repository, c]));

// Triage only. Even the strongest result still requires file-level rights,
// attribution, independent review and an authorized admission decision.
export function studyDisposition(row, status) {
  if (status !== 'osi') return 'LICENSE_REVIEW';
  if (row.archived !== false) return 'ARCHIVED';
  if (row.fork !== false) return 'FORK';
  const study = studies.get(row.repository);
  if (!study) return 'NO_PINNED_STUDY';
  const pin = study.upstream_observation;
  if (pin.reported_spdx !== row.reported_spdx) return 'LICENSE_CHANGED';
  if (pin.archived !== false) return 'ARCHIVED';
  if (pin.github_signature_verified !== true) return 'SIGNATURE_REVIEW';
  return 'PINNED_STUDY_REVIEW';
}

export function reviewUpstreamSnapshot(directory, head, spdxBytes, priorHead = null) {
  const {rows, ...snapshot} = readOrganizationSnapshot(directory, head);
  const delta = priorHead === null ? null : compareOrganizationCheckpoints(directory, priorHead, head);
  const changed = delta && new Set(delta.changes.map(c => c.id));
  const catalog = Buffer.from(rows.map(({id, repository, reported_spdx}) =>
    JSON.stringify({id, repository, reported_spdx}) + '\n').join(''));
  const screen = screenGitHubMetadataLicenses(catalog, spdxBytes);
  const statuses = new Map(screen.classifications.map(c => [c.identifier, c.status]));
  const dispositions = {};
  const patterns = [];
  for (const row of rows) {
    const status = statuses.get(row.reported_spdx);
    const disposition = studyDisposition(row, status);
    dispositions[disposition] = (dispositions[disposition] ?? 0) + 1;
    const study = studies.get(row.repository);
    if (study) patterns.push({
      ...row, disposition, status, metadataChanged: changed ? changed.has(row.id) : null,
      capability: study.capability, target: study.glorifier_target, revision: study.upstream_observation.revision,
      path: study.study.path, sha256: study.study.sha256, licenseSha256: study.upstream_observation.license_sha256,
    });
  }
  return {schema:'glorifier.geas.upstream-review.v1', ...snapshot, priorHead, unchanged:delta?.unchanged ?? null,
    changes:delta?.changes ?? null, screen, dispositions, patterns, admitted:0, implementationVerified:false};
}

export function evaluateUpstreamStudy(directory, head, spdxBytes, repository, observedAt, sourceBytes, licenseBytes) {
  const review = reviewUpstreamSnapshot(directory, head, spdxBytes);
  const pattern = review.patterns.find(p => p.repository === repository);
  if (pattern?.disposition !== 'PINNED_STUDY_REVIEW') throw new Error('Study held for provenance or license review');
  const study = preparePinnedStudy(repository, observedAt, sourceBytes, licenseBytes);
  return {pattern, study, headSha256:head, organizationId:review.ownerId, spdxSha256:review.screen.reference.sha256,
    licenseCleared:false, memoryAdmissionAuthorized:false, executionAuthorized:false, implementationVerified:false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [directory, head, prior, ...extras] = process.argv.slice(2);
    if (!directory || !head || extras.length) throw new Error('Invalid arguments');
    const result = reviewUpstreamSnapshot(directory, head, await readCheckpointInput(process.stdin), prior);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.stderr.write('GEAS upstream review refused\n');
    process.exitCode = 1;
  }
}
