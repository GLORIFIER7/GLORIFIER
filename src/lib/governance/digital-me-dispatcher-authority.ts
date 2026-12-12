import type { Pool } from 'pg';
import { evaluateAuthorityChain, type AuthorityEnvelope } from './geas-reconciliation';

const REPOSITORY = 'GLORIFIER7/GLORIFIER';
const OWNER = 'github:32674233';
const MISSION_PREFIX = 'mission-coding-';
const GRANT_PREFIX = 'digital-me-grant-';
const DATA_SCOPE = 'public-source';
const CAPABILITIES = ['digital-me.prepare-repair', 'digital-me.publish-draft'] as const;

type GrantRequest = { repository: string; missionId: string; base: string };
type DispatcherEnvelope = AuthorityEnvelope & {
  repository: string;
  base: string;
  recipeId: string;
  standingGeneration?: string;
  codexScope?: Record<string, unknown>;
};

function includesExactly(values: unknown, expected: readonly string[]): boolean {
  return Array.isArray(values) && values.length === expected.length && expected.every(value => values.includes(value));
}

/** Read the owner-issued GEAS envelope afresh on every invocation, including publication fences. */
export function createDispatcherAuthorization(database: Pick<Pool, 'query'>) {
  return async function getAuthorization({ repository, missionId, base }: GrantRequest) {
    if (repository !== REPOSITORY || typeof missionId !== 'string' ||
        !/^mission-coding-[a-f0-9]{64}$/.test(missionId) ||
        typeof base !== 'string' || !/^[a-f0-9]{40}$/.test(base)) return null;

    const { rows } = await database.query<{ envelope: DispatcherEnvelope | null }>(
      'SELECT public.read_digital_me_dispatcher_grant($1, $2) AS envelope',
      [missionId, base],
    );
    const envelope = rows.length === 1 ? rows[0].envelope : null;
    const missionHash = missionId.slice(MISSION_PREFIX.length);
    let delegationId = GRANT_PREFIX + missionHash;
    if (envelope && Object.hasOwn(envelope, 'standingGeneration')) {
      const generation = envelope.standingGeneration;
      if (typeof generation !== 'string' || !/^[a-f0-9]{32}$/.test(generation) ||
          (envelope.codexScope
            ? envelope.recipeId !== 'scheduler-evidence-exact-name'
            : envelope.recipeId !== 'dispatcher-receipt-limit')) return null;
      delegationId = `digital-me-standing-${generation}-${missionHash}`;
    }
    if (!envelope || typeof envelope !== 'object' || envelope.delegationId !== delegationId || envelope.contextId !== missionId ||
        envelope.repository !== repository || envelope.base !== base ||
        envelope.delegator !== OWNER || envelope.principal !== 'digital-me' ||
        'revokedAt' in envelope || 'parentDelegationId' in envelope ||
        envelope.revocable !== true || envelope.humanApprovalRequired !== false ||
        envelope.maxRisk !== 'low' || envelope.maxValue !== 0 || envelope.currency !== 'USD' ||
        typeof envelope.recipeId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(envelope.recipeId) ||
        typeof envelope.expiresAt !== 'string' || !Number.isFinite(Date.parse(envelope.expiresAt)) ||
        !includesExactly(envelope.capabilities, CAPABILITIES) ||
        !includesExactly(envelope.resourceScopes, [repository]) ||
        !includesExactly(envelope.dataScopes, [DATA_SCOPE])) return null;

    // Founder decision (first complete mission): this reviewed recipe may run in the
    // owner lane only under a mission-specific grant the Founder issues for one
    // admitted /glorifier fix mission. A standing policy without a Codex scope stays
    // limited to dispatcher-receipt-limit (checked above).
    if (envelope.recipeId === 'scheduler-evidence-exact-name' && !envelope.codexScope &&
        Object.hasOwn(envelope, 'standingGeneration')) return null;

    if (Object.hasOwn(envelope, 'codexScope') &&
        (!envelope.standingGeneration || !envelope.codexScope ||
         envelope.codexScope.missionId !== missionId || envelope.codexScope.sourceSha !== base ||
         envelope.codexScope.submitter !== 'github:199175422' ||
         envelope.codexScope.recipeId !== envelope.recipeId ||
         envelope.codexScope.proposalHead === base ||
         typeof envelope.codexScope.proposalHead !== 'string' ||
         !/^[a-f0-9]{40}$/.test(envelope.codexScope.proposalHead) ||
         typeof envelope.codexScope.candidateDigest !== 'string' ||
         !/^[a-f0-9]{64}$/.test(envelope.codexScope.candidateDigest) ||
         !includesExactly(envelope.codexScope.paths, ['scripts/governed-repair-intake.mjs',
           'scripts/governed-repair-intake.test.mjs']) ||
         envelope.codexScope.maximumCostMicrousd !== 0)) return null;

    const allowed = CAPABILITIES.every(capability => evaluateAuthorityChain(envelope, {
      capability,
      resourceScope: repository,
      dataScope: DATA_SCOPE,
      risk: 'low',
    }).allowed);
    if (!allowed) return null;

    return {
      repository,
      missionId,
      base,
      recipeId: envelope.recipeId,
      grantId: delegationId,
      revoked: false,
      executionAuthorized: true,
      publicationAuthorized: true,
      maximumCostMicrousd: 0,
      expiresAt: envelope.expiresAt,
      ...(envelope.codexScope ? { codexScope: envelope.codexScope } : {}),
    };
  };
}
