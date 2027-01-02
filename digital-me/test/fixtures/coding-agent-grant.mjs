/** A valid permission for a job in a test, with changes. */
export const grantFor = (job, base, changes = {}) => ({
  grantId: 'github-comment-77', principal: 'agent:glorifier-coder', missionId: job.id, base, expiresAt: '2099-01-02T12:00:00Z', revoked: false, evidence: 'VERIFIED', zeroCost: true, ...changes,
});
