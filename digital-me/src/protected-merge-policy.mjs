// Pure GEAS policy. Accept only observations from a trusted, read-only GitHub
// evidence collector and approved policy store. A PR must never supply these.
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const id = value => Number.isSafeInteger(value) && value > 0;
const REPO = 'GLORIFIER7/GLORIFIER';
const MAX_COMMITS = 250;
const MAX_CHANGES = 4000;
const key = ({path, after}) => JSON.stringify([path, after]);
const change = f => f && typeof f.path === 'string' && f.path.length > 0 &&
  f.path.length <= 1024 && !/[\x00-\x1f]/.test(f.path) &&
  (f.after === null || sha(f.after));
const verified = c => c?.verified === true && sha(c.sha);
const answer = (allowed, reason) => Object.freeze({allowed, reason});

function decide(e) {
  const {pr, readback, merge, inventory, reviews, sourcePolicy, publication} = e ?? {};
  if (e?.complete !== true || pr?.repository !== REPO || pr.baseRef !== 'main' ||
      pr.state !== 'open' || pr.draft !== false || !id(pr.number) ||
      !id(pr.authorId) || !verified(pr.head) || !verified(pr.base) ||
      !id(pr.lastPusherId) || pr.lastPushHead !== pr.head.sha ||
      !readback || readback.head !== pr.head.sha || readback.base !== pr.base.sha ||
      readback.reviewRevision !== e.reviewRevision || !sha(e.reviewRevision) ||
      readback.policyRevision !== sourcePolicy?.revision || !sha(sourcePolicy?.revision))
    return answer(false, 'INCOMPLETE_OR_STALE_SCOPE');
  if (merge?.repository !== REPO || merge.pr !== pr.number || merge.head !== pr.head.sha ||
      merge.base !== pr.base.sha || !sha(merge.tree) || readback.tree !== merge.tree ||
      !sha(merge.commit) || readback.candidate !== merge.commit ||
      inventory?.base !== merge.base || inventory.head !== merge.head ||
      inventory.candidate !== merge.commit || inventory.complete !== true ||
      !Array.isArray(inventory.netChanges) || inventory.netChanges.length > MAX_CHANGES ||
      !Array.isArray(inventory.commits) || inventory.commits.length < 1 ||
      inventory.commits.length > MAX_COMMITS)
    return answer(false, 'UNVERIFIED_CANDIDATE_INVENTORY');

  const conflicts = new Set([pr.authorId, pr.lastPusherId]);
  const seen = new Set();
  if (!inventory.netChanges.every(change)) return answer(false, 'UNKNOWN_BLOB_PROVENANCE');
  const landingBlobs = new Set(inventory.netChanges.map(key));
  let inspected = 0;
  for (const c of inventory.commits) {
    if (!verified(c) || c.sha === merge.base || seen.has(c.sha) ||
        !Array.isArray(c.contributorIds) || c.contributorIds.length < 1 ||
        c.contributorIds.some(a => !id(a)) || !Array.isArray(c.changes))
      return answer(false, 'UNKNOWN_COMMIT_PROVENANCE');
    seen.add(c.sha);
    c.contributorIds.forEach(a => conflicts.add(a));
    for (const f of c.changes) {
      if (++inspected > MAX_CHANGES || !change(f)) return answer(false, 'UNKNOWN_BLOB_PROVENANCE');
      landingBlobs.add(key(f));
    }
  }
  if (!seen.has(merge.head)) return answer(false, 'UNKNOWN_COMMIT_PROVENANCE');

  if (sourcePolicy?.complete !== true || sourcePolicy.signatureVerified !== true ||
      !Array.isArray(sourcePolicy.quarantined) || sourcePolicy.quarantined.length > MAX_COMMITS)
    return answer(false, 'SOURCE_POLICY_UNVERIFIED');
  const protectedSources = new Set();
  for (const s of sourcePolicy.quarantined) {
    if (!id(s.number) || !Array.isArray(s.commits) || !s.commits.length ||
        s.commits.length > MAX_COMMITS || s.commits.some(x => !sha(x)) ||
        !Array.isArray(s.contributorIds) || !s.contributorIds.length ||
        s.contributorIds.length > MAX_COMMITS || s.contributorIds.some(x => !id(x)) ||
        !Array.isArray(s.blobs) || !s.blobs.length || s.blobs.length > MAX_CHANGES ||
        !s.blobs.every(change)) return answer(false, 'SOURCE_POLICY_UNVERIFIED');
    // Reaching original staged commit objects is never App republication.
    if (s.number === pr.number || s.commits.some(x => seen.has(x))) return answer(false, 'SOURCE_ONLY_ANCESTRY');
    if (s.blobs.some(x => landingBlobs.has(key(x)))) {
      protectedSources.add(s.number);
      s.contributorIds.forEach(x => conflicts.add(x));
    }
  }
  if (protectedSources.size) {
    // A disjoint signed successor may publish protected source bytes, but not
    // original ancestry. The provider adapter attests signer, scope and scan.
    if (publication?.verifiedByGEAS !== true || publication.digitalMeSignerVerified !== true ||
        publication.pr !== pr.number || publication.base !== merge.base ||
        publication.head !== merge.head || publication.tree !== merge.tree ||
        publication.policyRevision !== sourcePolicy.revision ||
        !Array.isArray(publication.sources) || publication.sources.length !== protectedSources.size ||
        new Set(publication.sources).size !== protectedSources.size ||
        !publication.sources.every(x => protectedSources.has(x)))
      return answer(false, 'SOURCE_ONLY_CONTENT');
  }

  if (reviews?.complete !== true || reviews.threadsResolved !== true || !Array.isArray(reviews.latest) ||
      reviews.revision !== e.reviewRevision || reviews.latest.length > MAX_COMMITS)
    return answer(false, 'REVIEW_EVIDENCE_UNVERIFIED');
  const reviewers = new Set();
  for (const r of reviews.latest) {
    if (!r || !id(r.reviewerId) || reviewers.has(r.reviewerId) ||
        !['APPROVED','DISMISSED','CHANGES_REQUESTED','COMMENTED','PENDING'].includes(r.state))
      return answer(false, 'REVIEW_EVIDENCE_UNVERIFIED');
    if (r.state === 'CHANGES_REQUESTED') return answer(false,'CHANGES_REQUESTED');
    reviewers.add(r.reviewerId);
  }
  if (!reviews.latest.some(r => r.state === 'APPROVED' && r.head === merge.head &&
      r.type === 'User' && r.eligibleAtDecision === true && r.afterLastPush === true &&
      !conflicts.has(r.reviewerId)))
    return answer(false, 'INDEPENDENT_APPROVAL_REQUIRED');
  return answer(true, 'EXACT_SCOPE_INDEPENDENTLY_APPROVED');
}

export function evaluateProtectedMerge(evidence) {
  try { return decide(evidence); }
  catch { return answer(false, 'MALFORMED_EVIDENCE'); }
}
