import assert from 'node:assert/strict';
import {
  authorizeAgentAction,
  authorizeAgentRequest,
  registerAgentRequest,
  getAgent,
  listControlledAgents,
  pauseAgent,
  quarantineAgent,
  registerAgent,
  resumeAgent,
  revokeAgent,
  type AgentActionRisk,
  type AgentLifecycle,
} from './agent-control-plane';
import test from 'node:test';

function registerTestAgent(
  agentId: string,
  options: { riskLevel?: AgentActionRisk; humanApprovalRequired?: boolean; lifecycle?: AgentLifecycle } = {},
) {
  return registerAgent({
    agentId,
    role: 'test-agent',
    capabilities: ['read.repository', 'tool.invoke', 'deploy.production', 'move.funds', 'custom.unregistered'],
    allowedTools: ['browser'],
    allowedDataScopes: ['public'],
    riskLevel: options.riskLevel ?? 'low',
    lifecycle: options.lifecycle ?? 'active',
    humanApprovalRequired: options.humanApprovalRequired ?? false,
  });
}

test('low-risk read access is allowed but critical capabilities remain gated', () => {
  registerTestAgent('agent-policy-low');
  assert.equal(authorizeAgentAction('agent-policy-low', { capability: 'read.repository' }).allowed, true);
  const productionDeploy = authorizeAgentAction('agent-policy-low', {
    capability: 'deploy.production', risk: 'low', externallyIrreversible: false,
  });
  assert.equal(productionDeploy.allowed, false);
  assert.equal(productionDeploy.reason, 'human_authorization_required');
  const unknownPolicy = authorizeAgentAction('agent-policy-low', { capability: 'custom.unregistered' });
  assert.equal(unknownPolicy.allowed, false);
  assert.equal(unknownPolicy.reason, 'capability_policy_missing');
});

test('tool and irreversible actions require trusted human authorization', () => {
  const toolInvoke = authorizeAgentAction('agent-policy-low', {
    capability: 'tool.invoke', tool: 'browser', dataScope: 'public',
  });
  assert.equal(toolInvoke.allowed, false);
  assert.equal(toolInvoke.reason, 'human_authorization_required');
  assert.equal(authorizeAgentAction('agent-policy-low', {
    capability: 'tool.invoke', tool: 'browser', dataScope: 'public', humanAuthorized: true,
  }).allowed, true);
  const irreversibleRead = authorizeAgentAction('agent-policy-low', {
    capability: 'read.repository', externallyIrreversible: true,
  });
  assert.equal(irreversibleRead.allowed, false);
});

test('invalid risk and agent-level approval requirements fail closed', () => {
  const invalidRisk = authorizeAgentAction('agent-policy-low', {
    capability: 'read.repository', risk: 'emergency' as AgentActionRisk,
  });
  assert.equal(invalidRisk.allowed, false);
  assert.equal(invalidRisk.reason, 'invalid_action_risk');
  registerTestAgent('agent-always-approval', { humanApprovalRequired: true });
  assert.equal(authorizeAgentAction('agent-always-approval', { capability: 'read.repository' }).allowed, false);
  assert.equal(authorizeAgentAction('agent-always-approval', {
    capability: 'read.repository', humanAuthorized: true,
  }).allowed, true);
});

test('critical lifecycle, tool and data-scope restrictions cannot be bypassed', () => {
  registerTestAgent('agent-critical', { riskLevel: 'critical' });
  assert.equal(authorizeAgentAction('agent-critical', { capability: 'read.repository' }).allowed, false);
  assert.equal(authorizeAgentAction('agent-policy-low', { capability: 'read.repository', tool: 'shell' }).reason, 'tool_denied');
  assert.equal(authorizeAgentAction('agent-policy-low', { capability: 'read.repository', dataScope: 'secrets' }).reason, 'data_scope_denied');
  registerTestAgent('agent-paused', { lifecycle: 'paused' });
  assert.equal(authorizeAgentAction('agent-paused', { capability: 'read.repository' }).reason, 'agent_paused');
  quarantineAgent('agent-policy-low');
  assert.equal(authorizeAgentAction('agent-policy-low', { capability: 'read.repository' }).reason, 'agent_quarantined');
  assert.equal(authorizeAgentAction('missing-agent', { capability: 'read.repository' }).reason, 'agent_not_registered');
});


test('agent registration copies caller-owned policy arrays', () => {
  const input = {
    agentId: 'agent-input-array-isolation',
    role: 'test-agent',
    capabilities: ['read.repository'],
    allowedTools: ['browser'],
    allowedDataScopes: ['public'],
    riskLevel: 'low' as AgentActionRisk,
    lifecycle: 'active' as AgentLifecycle,
    humanApprovalRequired: true,
  };
  registerAgent(input);

  input.capabilities.push('tool.invoke');
  input.allowedTools.push('shell');
  input.allowedDataScopes.push('secrets');

  assert.equal(
    authorizeAgentAction(input.agentId, {
      capability: 'tool.invoke',
      tool: 'shell',
      dataScope: 'secrets',
      humanAuthorized: true,
    }).reason,
    'capability_denied',
  );
  assert.equal(
    authorizeAgentAction(input.agentId, {
      capability: 'read.repository',
      tool: 'shell',
      humanAuthorized: true,
    }).reason,
    'tool_denied',
  );
  assert.equal(
    authorizeAgentAction(input.agentId, {
      capability: 'read.repository',
      dataScope: 'secrets',
      humanAuthorized: true,
    }).reason,
    'data_scope_denied',
  );
});

test('registerAgent returns a defensive copy of authorization policy', () => {
  const registered = registerTestAgent('agent-register-result-isolation', { humanApprovalRequired: true });
  registered.humanApprovalRequired = false;
  registered.lifecycle = 'revoked';
  registered.capabilities.push('capability.injected');
  registered.allowedTools.push('shell');
  registered.allowedDataScopes.push('secrets');

  assert.equal(
    authorizeAgentAction('agent-register-result-isolation', { capability: 'read.repository' }).reason,
    'human_authorization_required',
  );
  assert.equal(
    authorizeAgentAction('agent-register-result-isolation', {
      capability: 'capability.injected',
      tool: 'shell',
      dataScope: 'secrets',
      humanAuthorized: true,
    }).reason,
    'capability_denied',
  );
  assert.equal(
    authorizeAgentAction('agent-register-result-isolation', {
      capability: 'tool.invoke',
      tool: 'shell',
      dataScope: 'public',
      humanAuthorized: true,
    }).reason,
    'tool_denied',
  );
  assert.equal(
    authorizeAgentAction('agent-register-result-isolation', {
      capability: 'tool.invoke',
      tool: 'browser',
      dataScope: 'secrets',
      humanAuthorized: true,
    }).reason,
    'data_scope_denied',
  );
});

test('getAgent and listControlledAgents never expose mutable registry entries', () => {
  registerTestAgent('agent-read-result-isolation', { humanApprovalRequired: true });

  const fetched = getAgent('agent-read-result-isolation');
  assert.ok(fetched);
  fetched.humanApprovalRequired = false;
  fetched.lifecycle = 'revoked';
  fetched.capabilities.push('capability.injected');
  fetched.allowedTools.push('shell');
  fetched.allowedDataScopes.push('secrets');

  const listed = listControlledAgents().find((agent) => agent.agentId === 'agent-read-result-isolation');
  assert.ok(listed);
  listed.humanApprovalRequired = false;
  listed.lifecycle = 'paused';
  listed.capabilities.push('capability.injected');
  listed.allowedTools.push('shell');
  listed.allowedDataScopes.push('secrets');

  assert.equal(
    authorizeAgentAction('agent-read-result-isolation', { capability: 'read.repository' }).reason,
    'human_authorization_required',
  );
  assert.equal(
    authorizeAgentAction('agent-read-result-isolation', {
      capability: 'capability.injected',
      tool: 'shell',
      dataScope: 'secrets',
      humanAuthorized: true,
    }).reason,
    'capability_denied',
  );
  assert.equal(
    authorizeAgentAction('agent-read-result-isolation', { capability: 'read.repository' }).reason,
    'human_authorization_required',
  );
});

test('quarantineAgent returns a deep defensive copy without changing stored policy', () => {
  registerTestAgent('agent-quarantine-result-isolation', { humanApprovalRequired: true });
  const quarantined = quarantineAgent('agent-quarantine-result-isolation');
  assert.ok(quarantined);

  quarantined.lifecycle = 'active';
  quarantined.humanApprovalRequired = false;
  quarantined.capabilities.push('capability.injected');
  quarantined.allowedTools.push('shell');
  quarantined.allowedDataScopes.push('secrets');

  const stored = getAgent('agent-quarantine-result-isolation');
  assert.ok(stored);
  assert.equal(stored.lifecycle, 'quarantined');
  assert.equal(stored.humanApprovalRequired, true);
  assert.deepEqual(stored.capabilities, [
    'read.repository', 'tool.invoke', 'deploy.production', 'move.funds', 'custom.unregistered',
  ]);
  assert.deepEqual(stored.allowedTools, ['browser']);
  assert.deepEqual(stored.allowedDataScopes, ['public']);
  assert.equal(
    authorizeAgentAction('agent-quarantine-result-isolation', { capability: 'read.repository' }).reason,
    'agent_quarantined',
  );
});

test('agent registration rejects unrecognised risk levels, lifecycles and missing identity', () => {
  const valid = {
    agentId: 'agent-registration-validation', role: 'test-agent', capabilities: ['read.repository'],
    allowedTools: [], allowedDataScopes: [], riskLevel: 'low' as AgentActionRisk,
    lifecycle: 'active' as AgentLifecycle, humanApprovalRequired: false,
  };
  assert.throws(() => registerAgent({ ...valid, riskLevel: 'Critical' as AgentActionRisk }), /risk level/);
  assert.throws(() => registerAgent({ ...valid, riskLevel: 'emergency' as AgentActionRisk }), /risk level/);
  assert.throws(() => registerAgent({ ...valid, lifecycle: 'enabled' as AgentLifecycle }), /lifecycle/);
  assert.throws(() => registerAgent({ ...valid, humanApprovalRequired: 'false' as unknown as boolean }), /humanApprovalRequired/);
  assert.throws(() => registerAgent({ ...valid, agentId: '  ' }), /agentId/);
  assert.throws(() => registerAgent({ ...valid, role: '' }), /role/);
  assert.throws(() => registerAgent({ ...valid, agentId: ' agent-registration-validation ' }), /whitespace/);
  assert.equal(getAgent(' agent-registration-validation '), null);
  // Nothing invalid may be stored as a side effect of a rejected registration.
  assert.equal(getAgent('agent-registration-validation'), null);
  assert.equal(getAgent('  '), null);
  assert.equal(registerAgent(valid).riskLevel, 'low');
});

test('paused agents are denied until resumed; resume only applies to paused agents', () => {
  registerTestAgent('agent-pause-resume');
  const paused = pauseAgent('agent-pause-resume');
  assert.equal(paused?.lifecycle, 'paused');
  assert.equal(authorizeAgentAction('agent-pause-resume', { capability: 'read.repository' }).reason, 'agent_paused');
  assert.equal(resumeAgent('agent-pause-resume')?.lifecycle, 'active');
  assert.equal(authorizeAgentAction('agent-pause-resume', { capability: 'read.repository' }).allowed, true);

  registerTestAgent('agent-resume-quarantined');
  quarantineAgent('agent-resume-quarantined');
  assert.throws(() => resumeAgent('agent-resume-quarantined'), /cannot move agent from quarantined to active/);
  // Pausing a quarantined agent would let resume lift the quarantine, so it is refused.
  assert.throws(() => pauseAgent('agent-resume-quarantined'), /cannot move agent from quarantined to paused/);
  assert.equal(getAgent('agent-resume-quarantined')?.lifecycle, 'quarantined');
  registerTestAgent('agent-pause-registered', { lifecycle: 'registered' });
  assert.throws(() => pauseAgent('agent-pause-registered'), /cannot move agent from registered to paused/);
  assert.equal(getAgent('agent-pause-registered')?.lifecycle, 'registered');
  registerTestAgent('agent-pause-idempotent');
  pauseAgent('agent-pause-idempotent');
  assert.equal(pauseAgent('agent-pause-idempotent')?.lifecycle, 'paused');
  assert.equal(pauseAgent('missing-agent'), null);
  assert.equal(resumeAgent('missing-agent'), null);
});

test('revocation is terminal: a revoked agent cannot be paused, resumed or re-registered', () => {
  registerTestAgent('agent-revoked-terminal');
  const revoked = revokeAgent('agent-revoked-terminal');
  assert.equal(revoked?.lifecycle, 'revoked');
  assert.equal(authorizeAgentAction('agent-revoked-terminal', { capability: 'read.repository' }).reason, 'agent_revoked');
  assert.throws(() => resumeAgent('agent-revoked-terminal'), /revoked/);
  assert.throws(() => pauseAgent('agent-revoked-terminal'), /revoked/);
  assert.throws(() => quarantineAgent('agent-revoked-terminal'), /revoked/);
  assert.throws(() => registerTestAgent('agent-revoked-terminal'), /revoked/);
  assert.equal(getAgent('agent-revoked-terminal')?.lifecycle, 'revoked');
  assert.equal(authorizeAgentAction('agent-revoked-terminal', { capability: 'read.repository' }).reason, 'agent_revoked');
  assert.equal(revokeAgent('agent-revoked-terminal')?.lifecycle, 'revoked');
  assert.equal(revokeAgent('missing-agent'), null);
});

test('malformed optional scopes, approvals and risk flags cannot authorize an action', () => {
  const id = 'agent-strict-runtime-inputs';
  registerTestAgent(id);
  const read = { capability: 'read.repository' };
  for (const input of [null, [], { ...read, tool: '' }, { ...read, dataScope: null },
    { ...read, risk: ['low'] }, { ...read, externallyIrreversible: 'true' }, { ...read, humanAuthorized: 1 },
    Object.assign(Object.create({humanAuthorized: true}), {capability: 'deploy.production'}),
    { capability: 'deploy.production', get humanAuthorized() { throw new Error('untrusted accessor'); } },
  ]) {
    assert.equal(authorizeAgentAction(id, input as Parameters<typeof authorizeAgentAction>[1]).allowed, false);
  }
  assert.equal(authorizeAgentAction(id, read).allowed, true);
});

test('invalid control-plane lists never overwrite a paused identity', () => {
  const paused = registerTestAgent('agent-invalid-updates', {lifecycle:'paused'});
  for (const key of ['allowedTools','allowedDataScopes','capabilities']) {
    for (const malformed of ['browser', [null], [' '], [' untrimmed'], Array(1)]) {
      assert.throws(() => registerAgent({...paused, lifecycle:'active', [key]:malformed}));
      assert.deepEqual(getAgent(paused.agentId), paused);
    }
  }
});

test('HTTP adapters default only missing data and require a literal approval from the verified owner', () => {
  const id = 'agent-http-boundary';
  const valid = { agentId:id, role:'reader', capabilities:['read.repository'], lifecycle:'active' };
  const agent = registerAgentRequest(valid);
  assert.equal(agent.humanApprovalRequired, true);
  for (const update of [{agentId:[id]}, {role:1}, {capabilities:[['read.repository']]},
    {allowedTools:0}, {allowedDataScopes:null}, {riskLevel:false}, {humanApprovalRequired:'false'}]) {
    assert.throws(() => registerAgentRequest({...valid, ...update}));
    assert.deepEqual(getAgent(id), agent);
  }
  const action = {capability:'read.repository', humanAuthorized:true};
  assert.equal(authorizeAgentRequest(id, action, true).allowed, true);
  assert.equal(authorizeAgentRequest(id, action, false).allowed, false);
  for (const field of [{humanAuthorized:'false'}, {humanAuthorized:[true]}, {humanAuthorized:false},
    {dataScope:''}, {tool:0}, {risk:false}, {capability:['read.repository']}, {externallyIrreversible:0}]) {
    assert.equal(authorizeAgentRequest(id, {...action, ...field}, true).allowed, false);
  }
});

test('each risk and authority flag independently gates the same scoped action', () => {
  const risks = ['low', 'medium', 'high', 'critical'] as const;
  let count = 0;
  for (const agentRisk of risks) {
    for (const agentApproval of [false, true]) {
      const id = `risk-matrix-${count}`;
      count += 1;
      registerTestAgent(id, { riskLevel: agentRisk, humanApprovalRequired: agentApproval });
      for (const risk of [undefined, ...risks]) {
        for (const externallyIrreversible of [false, true]) {
          for (const humanAuthorized of [false, true]) {
            const high = agentRisk === 'high' || agentRisk === 'critical' || risk === 'high' || risk === 'critical';
            const expected = humanAuthorized || !(agentApproval || externallyIrreversible || high);
            assert.equal(authorizeAgentAction(id, {
              capability: 'read.repository', tool: 'browser', dataScope: 'public', risk,
              externallyIrreversible, humanAuthorized,
            }).allowed, expected);
          }
        }
      }
    }
  }
  assert.equal(count, 8);
});
