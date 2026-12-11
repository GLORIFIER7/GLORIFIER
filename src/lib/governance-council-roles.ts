/**
 * Capability routing names both Specialist Council roles and separately registered
 * agents (for example the ISO, USPTO and Business Intelligence agent cards). The
 * governance loop hands its roles to the Specialist Council, which rejects any id
 * it does not know, so a routed agent that is not a council role must not be
 * forwarded there. It is reported instead, so the hand-off gap stays visible.
 */
export type GovernanceCouncilRoleSelection = {
  roles: string[];
  nonCouncilAgents: string[];
};

export function selectGovernanceCouncilRoles(
  routedSpecialists: readonly string[],
  collaborationRoles: readonly string[],
  isCouncilRole: (roleId: string) => boolean,
): GovernanceCouncilRoleSelection {
  const roles: string[] = [];
  const nonCouncilAgents: string[] = [];
  for (const roleId of [...collaborationRoles, ...routedSpecialists]) {
    if (roles.includes(roleId) || nonCouncilAgents.includes(roleId)) continue;
    if (isCouncilRole(roleId)) roles.push(roleId);
    else nonCouncilAgents.push(roleId);
  }
  return { roles, nonCouncilAgents };
}
