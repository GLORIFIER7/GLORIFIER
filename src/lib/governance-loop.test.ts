import assert from 'node:assert/strict';
import { withGovernanceTaskFailureRecovery } from './governance-task-failure.ts';
import { normalizeGovernanceRequester } from './governance-loop.ts';
import test from 'node:test';

test("Governance loop failure recovery and requester normalization", async () => {
  assert.equal(normalizeGovernanceRequester(undefined), 'human-owner');
  assert.equal(normalizeGovernanceRequester(''), 'human-owner');
  assert.equal(normalizeGovernanceRequester('   '), 'human-owner', 'whitespace-only requester must use the human-owner fallback');
  assert.equal(normalizeGovernanceRequester('  operator-1  '), 'operator-1', 'non-empty requester values must be trimmed');
  
  const succeeded = await withGovernanceTaskFailureRecovery(
    'task-success',
    async () => 'cycle-result',
    async () => { throw new Error('must not update a successful task'); },
  );
  assert.equal(succeeded, 'cycle-result');
  
  const failure = new Error('specialist council unavailable');
  const updates: Array<{ taskId: string; message: string }> = [];
  let observedError: unknown;
  try {
    await withGovernanceTaskFailureRecovery(
      'task-failed',
      async () => { throw failure; },
      async (taskId, message) => { updates.push({ taskId, message }); },
    );
  } catch (error) {
    observedError = error;
  }
  assert.strictEqual(observedError, failure, 'the original governance failure must be rethrown');
  assert.deepEqual(updates, [{
    taskId: 'task-failed',
    message: 'specialist council unavailable',
  }], 'a failed governance cycle must persist a failed task with the original error');
  
  const originalFailure = new Error('governance operation failed');
  const persistenceFailure = new Error('database unavailable');
  let preservedOriginal: unknown;
  try {
    await withGovernanceTaskFailureRecovery(
      'task-persistence-failed',
      async () => { throw originalFailure; },
      async () => { throw persistenceFailure; },
    );
  } catch (error) {
    preservedOriginal = error;
  }
  assert.strictEqual(
    preservedOriginal,
    originalFailure,
    'a failed status write must not mask the original governance error',
  );
  
  console.log('governance task failure recovery tests: PASS');
});

test('Governance loop forwards only Specialist Council roles and reports other routed agents', async () => {
  const { selectGovernanceCouncilRoles } = await import('./governance-council-roles.ts');
  const council = new Set(['policy-scientist', 'compliance-scientist', 'market-scientist']);
  const selection = selectGovernanceCouncilRoles(
    ['business-intelligence-scientist', 'market-scientist', 'policy-scientist'],
    ['policy-scientist', 'compliance-scientist'],
    (roleId) => council.has(roleId),
  );
  assert.deepEqual(selection.roles, ['policy-scientist', 'compliance-scientist', 'market-scientist']);
  assert.deepEqual(selection.nonCouncilAgents, ['business-intelligence-scientist']);
});

test('Every routed capability yields a Specialist Council selection the council accepts', async () => {
  const { listAgentCards, listRoutedAgentCapabilities, routeAgentCapability } = await import('./agent-runtime.ts');
  const { specialistRoles, MAX_SPECIALIST_COUNCIL_ROLES } = await import('./ai/specialist-council.ts');
  const { selectGovernanceCouncilRoles } = await import('./governance-council-roles.ts');
  const councilRoleIds = new Set(specialistRoles.map((role) => role.id));
  const collaborationRoles = ['policy-scientist', 'compliance-scientist', 'assets-scientist'];
  const registeredAgentIds = new Set(listAgentCards().map((agent) => agent.id));
  for (const capability of listRoutedAgentCapabilities()) {
    const routed = routeAgentCapability(capability).specialists;
    for (const agentId of routed) {
      assert.ok(councilRoleIds.has(agentId) || registeredAgentIds.has(agentId), `${capability} routes to unknown agent ${agentId}`);
    }
    const { roles } = selectGovernanceCouncilRoles(
      routed,
      collaborationRoles,
      (roleId) => councilRoleIds.has(roleId),
    );
    assert.ok(roles.length > 0, `${capability} must reach at least one council role`);
    assert.ok(roles.length <= MAX_SPECIALIST_COUNCIL_ROLES, `${capability} exceeds the council role limit`);
    for (const roleId of roles) assert.ok(councilRoleIds.has(roleId), `${capability} routed unknown council role ${roleId}`);
  }
});
