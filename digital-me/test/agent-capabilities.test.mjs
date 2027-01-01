import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { COLLABORATORS, INTENTS, getCollaborator, selectCollaborators, devinReviewLink } from '../src/agent-capabilities.mjs';

const root = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const ready = { credentialConfigured: true, paidInferenceRequired: false, evidence: 'VERIFIED' };
const sha = 'a'.repeat(40);

test('registry covers every requested AI with unique ids and no write authority', () => {
  const ids = COLLABORATORS.map((c) => c.id);
  assert.deepEqual([...ids].sort(), ['claude', 'codex', 'copilot', 'devin', 'gemini', 'gpt', 'nemotron', 'neon']);
  assert.equal(new Set(ids).size, ids.length);
  for (const c of COLLABORATORS) {
    assert.equal(c.writeAuthority, 'none');
    assert.equal(c.defaultEvidence, 'NOT VERIFIED');
    assert.ok(Object.isFrozen(c) && Object.isFrozen(c.intents));
    assert.ok(c.intents.every((i) => INTENTS.includes(i)));
  }
});

test('every referenced source exists and declared credentials are used there', () => {
  for (const c of COLLABORATORS) {
    if (c.integration === 'source-integrated') assert.ok(c.sources.length > 0, c.id);
    for (const path of c.sources) assert.ok(existsSync(new URL(path, root)), `${c.id}: ${path}`);
    const text = c.sources.map(read).join('\n');
    for (const env of c.credentialEnv) assert.ok(text.includes(env), `${c.id}: ${env}`);
  }
});

test('provider ids match the provider discovery registry', () => {
  const discovery = read('src/lib/ai/provider-discovery.ts');
  for (const c of COLLABORATORS.filter((x) => x.providerId)) assert.match(discovery, new RegExp(`\\{id:'${c.providerId}'`), c.id);
});

test('fails closed without observations and never authorizes execution', () => {
  for (const intent of INTENTS) {
    const r = selectCollaborators(intent);
    assert.equal(r.status, 'NO_ELIGIBLE_COLLABORATOR');
    assert.deepEqual(r.selected, []);
    assert.equal(r.executionAuthorized, false);
    assert.equal(r.paidInferenceAuthorized, false);
    assert.equal(r.approvalAuthorized, false);
    assert.equal(r.mergeAuthorized, false);
    assert.ok(!r.denied.some((d) => d.id === 'neon'));
  }
});

test('selects only verified, credentialed, zero-budget, source-integrated collaborators for the intent', () => {
  const all = Object.fromEntries(COLLABORATORS.map((c) => [c.id, ready]));
  assert.deepEqual(selectCollaborators('explain', all).selected, ['claude', 'gpt', 'gemini', 'nemotron']);
  const review = selectCollaborators('review', all);
  assert.deepEqual(review.selected, ['claude', 'codex', 'gpt', 'gemini', 'nemotron']);
  assert.deepEqual(review.denied, [{ id: 'copilot', reason: 'not-integrated' }, { id: 'devin', reason: 'advisory-link-only' }]);
});

test('each missing guarantee produces a specific denial', () => {
  const cases = [
    [undefined, 'not-observed'],
    [{ ...ready, credentialConfigured: 'true' }, 'credential-not-configured'],
    [{ ...ready, paidInferenceRequired: undefined }, 'zero-budget-not-proven'],
    [{ ...ready, paidInferenceRequired: true }, 'zero-budget-not-proven'],
    [{ ...ready, evidence: 'PARTIALLY VERIFIED' }, 'evidence-not-verified'],
  ];
  for (const [observation, reason] of cases) {
    const r = selectCollaborators('plan', { claude: observation });
    assert.deepEqual(r.denied.find((d) => d.id === 'claude'), { id: 'claude', reason });
  }
  assert.deepEqual(selectCollaborators('explain', { codex: ready }).denied.find((d) => d.id === 'codex'), { id: 'codex', reason: 'intent-unsupported' });
});

test('rejects unknown intents and inherited observation keys', () => {
  for (const intent of ['deploy', 'approve', 'merge', '', undefined, 'PLAN']) assert.deepEqual(selectCollaborators(intent, {}), { status: 'IGNORED' });
  const inherited = Object.create({ claude: ready });
  assert.deepEqual(selectCollaborators('plan', inherited).selected, []);
});

test('requires own observation fields, never inherited ones', () => {
  const r = selectCollaborators('plan', { claude: Object.create(ready) });
  assert.deepEqual(r.selected, []);
  assert.deepEqual(r.denied.find((d) => d.id === 'claude'), { id: 'claude', reason: 'credential-not-configured' });
  const partial = Object.assign(Object.create({ evidence: 'VERIFIED' }), { credentialConfigured: true, paidInferenceRequired: false });
  assert.deepEqual(selectCollaborators('plan', { claude: partial }).denied.find((d) => d.id === 'claude'), { id: 'claude', reason: 'evidence-not-verified' });
});

test('Devin Review link is advisory, canonical and strictly validated', () => {
  const current = { repository: 'GLORIFIER7/GLORIFIER', pullNumber: 1071, headSha: sha, visibility: 'public' };
  assert.deepEqual(devinReviewLink({ repository: 'GLORIFIER7/GLORIFIER', pullNumber: 1071, headSha: sha }, current), {
    url: 'https://devinreview.com/GLORIFIER7/GLORIFIER/pull/1071', pullNumber: 1071, headSha: sha, advisory: true, approval: false, evidence: 'NOT VERIFIED',
  });
  for (const input of [
    { repository: 'other/repo', pullNumber: 1, headSha: sha },
    { repository: 'glorifier7/glorifier', pullNumber: 1, headSha: sha },
    { repository: 'GLORIFIER7/GLORIFIER', pullNumber: '1071', headSha: sha },
    { repository: 'GLORIFIER7/GLORIFIER', pullNumber: 0, headSha: sha },
    { repository: 'GLORIFIER7/GLORIFIER', pullNumber: 1.5, headSha: sha },
    { repository: 'GLORIFIER7/GLORIFIER', pullNumber: 1, headSha: 'A'.repeat(40) },
    { repository: 'GLORIFIER7/GLORIFIER', pullNumber: 1, headSha: 'abc' },
    undefined, null, 'GLORIFIER7/GLORIFIER', 1071, [],
  ]) {
    assert.equal(devinReviewLink(input), null);
    assert.equal(devinReviewLink(input, { ...input, visibility: 'public' }), null);
  }
  assert.equal(devinReviewLink(), null);
  assert.equal(getCollaborator('devin').integration, 'advisory-link-only');
  assert.equal(getCollaborator('unknown'), null);
});

test('native evidence compaction is deterministic, canonical and preserves distinct receipt claims', async () => {
  const { compactCollaboratorEvidence } = await import('../src/agent-capabilities.mjs');
  const first = { collaboratorId: 'gpt', intent: 'review', revision: sha, receiptSha256: '1'.repeat(64), evidence: 'VERIFIED' };
  const second = { ...first, receiptSha256: '2'.repeat(64), evidence: 'DEGRADED' };
  const input = Array.from({ length: 32 }, () => ({ ...first })).concat(second);
  const result = compactCollaboratorEvidence(input);
  assert.equal(result.status, 'COMPACTED');
  assert.equal(result.version, '1.0.0');
  assert.equal(result.inputCount, 33);
  assert.equal(result.duplicateCount, 31);
  assert.deepEqual(result.records, [first, second]);
  assert.deepEqual(compactCollaboratorEvidence([...input].reverse()), result);
  assert.ok(result.outputEvidenceBytes < result.inputEvidenceBytes);
  assert.equal(result.executionAuthorized, false);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.records) && Object.isFrozen(result.records[0]));
});

test('native evidence compaction rejects conflicting and noncanonical claims without partial output', async () => {
  const { compactCollaboratorEvidence } = await import('../src/agent-capabilities.mjs');
  const good = { collaboratorId: 'gpt', intent: 'review', revision: sha, receiptSha256: '1'.repeat(64), evidence: 'VERIFIED' };
  const clash = { ...good, evidence: 'NOT VERIFIED' };
  const inherited = Object.create(good);
  const cases = [
    [[good, clash], 'conflicting-evidence'],
    [[clash, good], 'conflicting-evidence'],
    [[good, { ...good, note: 'not part of the evidence contract' }], 'invalid-record'],
    [[good, inherited], 'invalid-record'],
    [[good, { ...good, revision: 'current-main' }], 'invalid-record'],
    [[good, { ...good, collaboratorId: 'neon' }], 'invalid-record'],
    [[good, { ...good, collaboratorId: 'codex', intent: 'explain' }], 'invalid-record'],
    [Array(257).fill(good), 'invalid-input'],
    [Array(1), 'invalid-record'],
  ];
  for (const [input, reason] of cases) {
    assert.deepEqual(compactCollaboratorEvidence(input), {
      status: 'REJECTED', version: '1.0.0', reason, executionAuthorized: false,
    });
  }
  assert.equal(compactCollaboratorEvidence([]).status, 'COMPACTED');
});

test('native evidence compaction accepts plain data, not proxy wrappers', async () => {
  const { compactCollaboratorEvidence } = await import('../src/agent-capabilities.mjs');
  const record = { collaboratorId: 'gpt', intent: 'review', revision: sha, receiptSha256: '1'.repeat(64), evidence: 'VERIFIED' };
  assert.equal(compactCollaboratorEvidence([record]).status, 'COMPACTED');
  assert.deepEqual(compactCollaboratorEvidence(new Proxy([record], {})), {
    status: 'REJECTED', version: '1.0.0', reason: 'invalid-input', executionAuthorized: false,
  });
  assert.deepEqual(compactCollaboratorEvidence([record, new Proxy(record, {})]), {
    status: 'REJECTED', version: '1.0.0', reason: 'invalid-record', executionAuthorized: false,
  });
});

test('native evidence compaction does not read accessor-backed input values', async () => {
  const { compactCollaboratorEvidence } = await import('../src/agent-capabilities.mjs');
  let reads = 0;
  const batch = [];
  Object.defineProperty(batch, '0', { get() { reads += 1; return null; } });
  assert.equal(compactCollaboratorEvidence(batch).reason, 'invalid-record');
  const row = { collaboratorId: 'gpt', intent: 'review', revision: sha,
    receiptSha256: '1'.repeat(64), get evidence() { reads += 1; return 'VERIFIED'; } };
  assert.equal(compactCollaboratorEvidence([row]).reason, 'invalid-record');
  assert.equal(reads, 0);
});

const executionScope = Object.freeze({
  requesterId: 'founder-1', missionId: 'mission-1', environmentId: 'host-1',
  workspaceId: 'worktree-1', revision: sha,
});
const instance = (overrides = {}) => ({
  ...executionScope, collaboratorId: 'codex', instanceId: 'codex-1',
  intent: 'review', capabilityObserved: true, ...ready,
  receiptSha256: !overrides.instanceId || overrides.instanceId === 'codex-1' ? '1'.repeat(64)
    : createHash('sha256').update(overrides.instanceId).digest('hex'),
  ...overrides,
});

test('instance routing selects only exact-scope, capability-observed collaborators at zero additional cost', async () => {
  const { selectScopedCollaborators } = await import('../src/agent-capabilities.mjs');
  const eligible = instance();
  const notReady = instance({ instanceId: 'codex-2', credentialConfigured: false });
  const claude = instance({ collaboratorId: 'claude', instanceId: 'claude-1', receiptSha256: '2'.repeat(64) });
  const paid = instance({ instanceId: 'codex-3', paidInferenceRequired: true });
  const unavailableCapability = instance({ instanceId: 'codex-4', capabilityObserved: false });
  const uncertain = instance({ instanceId: 'codex-5', evidence: 'PARTIALLY VERIFIED' });
  const notIntegrated = instance({ collaboratorId: 'copilot', instanceId: 'copilot-1' });
  const observations = [eligible, notReady, claude, paid, unavailableCapability, uncertain, notIntegrated];
  const proposal = selectScopedCollaborators('review', executionScope, observations);
  assert.equal(proposal.status, 'ROUTING_PROPOSAL');
  assert.deepEqual(proposal.selected, [
    { collaboratorId: 'claude', instanceId: 'claude-1', receiptSha256: '2'.repeat(64) },
    { collaboratorId: 'codex', instanceId: 'codex-1', receiptSha256: '1'.repeat(64) },
  ]);
  assert.deepEqual(proposal.denied.map((x) => [x.instanceId, x.reason]), [
    ['codex-2', 'credential-not-configured'],
    ['codex-3', 'zero-budget-not-proven'],
    ['codex-4', 'capability-not-observed'],
    ['codex-5', 'evidence-not-verified'],
    ['copilot-1', 'not-integrated'],
  ]);
  for (const action of ['execution', 'paidInference', 'approval', 'merge', 'repositoryWrite', 'deployment', 'credentialAccess']) {
    assert.equal(proposal[action + 'Authorized'], false);
  }
  assert.deepEqual(selectScopedCollaborators('review', executionScope, [...observations].reverse()), proposal);
  assert.ok(Object.isFrozen(proposal) && Object.isFrozen(proposal.selected) && Object.isFrozen(proposal.selected[0]));
});

test('instance routing refuses scope or intent mismatches without returning another scope identity', async () => {
  const { selectScopedCollaborators } = await import('../src/agent-capabilities.mjs');
  for (const change of [
    { requesterId: 'other' }, { environmentId: 'other' }, { missionId: 'other' },
    { workspaceId: 'other' }, { revision: 'b'.repeat(40) }, { intent: 'fix' },
  ]) {
    const result = selectScopedCollaborators('review', executionScope, [instance(), instance({ ...change, instanceId: 'other' })]);
    assert.equal(result.status, 'REJECTED');
    assert.equal(result.reason, 'scope-mismatch');
    assert.deepEqual(result.selected, []);
    assert.deepEqual(result.denied, []);
    assert.equal(result.executionAuthorized, false);
  }
});

test('instance routing refuses ambiguous identities, excessive batches and malformed observations', async () => {
  const { selectScopedCollaborators } = await import('../src/agent-capabilities.mjs');
  const cases = [
    [[instance(), instance()], 'duplicate-instance'],
    [[instance(), instance({ collaboratorId: 'gpt' })], 'duplicate-instance'],
    [[instance(), instance({ instanceId: 'codex-2', receiptSha256: '1'.repeat(64) })], 'duplicate-receipt'],
    [[instance({ receiptSha256: 'not-a-hash' })], 'invalid-observation'],
    [[instance({ credentialConfigured: 'true' })], 'invalid-observation'],
    [[instance({ paidInferenceRequired: undefined })], 'invalid-observation'],
    [[instance({ token: 'do-not-process' })], 'invalid-observation'],
    [[Object.create(instance())], 'invalid-observation'],
    [[new Proxy(instance(), {})], 'invalid-observation'],
    [new Proxy([instance()], {}), 'invalid-input'],
    [Array(129).fill(instance()), 'invalid-input'],
    [Array(1), 'invalid-observation'],
  ];
  for (const [items, reason] of cases) {
    const result = selectScopedCollaborators('review', executionScope, items);
    assert.equal(result.status, 'REJECTED');
    assert.equal(result.reason, reason);
    assert.deepEqual(result.selected, []);
  }
  assert.equal(selectScopedCollaborators('deploy', executionScope, [instance()]).reason, 'invalid-intent');
  assert.equal(selectScopedCollaborators('review', { ...executionScope, revision: 'main' }, []).reason, 'invalid-scope');
  assert.equal(selectScopedCollaborators('review', executionScope, []).status, 'NO_ELIGIBLE_COLLABORATOR');
});

test('instance routing never invokes accessors or accepts unregistered agents', async () => {
  const { selectScopedCollaborators } = await import('../src/agent-capabilities.mjs');
  let reads = 0;
  const accessor = { ...instance(), get evidence() { reads += 1; return 'VERIFIED'; } };
  const list = [];
  Object.defineProperty(list, '0', { get() { reads += 1; return instance(); } });
  const scope = { ...executionScope, get revision() { reads += 1; return sha; } };
  assert.equal(selectScopedCollaborators('review', executionScope, [accessor]).reason, 'invalid-observation');
  assert.equal(selectScopedCollaborators('review', executionScope, list).reason, 'invalid-observation');
  assert.equal(selectScopedCollaborators('review', scope, []).reason, 'invalid-scope');
  assert.equal(reads, 0);
  const result = selectScopedCollaborators('review', executionScope, [
    instance({ collaboratorId: 'acp', instanceId: 'unregistered' }),
    instance({ collaboratorId: 'neon', instanceId: 'store' }),
  ]);
  assert.deepEqual(result.selected, []);
  assert.deepEqual(result.denied.map((x) => x.reason), ['unregistered-collaborator', 'not-an-agent']);
});

test('multiple verified instances of the same driver stay distinct; the registry still limits intent', async () => {
  const { selectScopedCollaborators } = await import('../src/agent-capabilities.mjs');
  const result = selectScopedCollaborators('review', executionScope, [
    instance({ instanceId: 'codex-2', receiptSha256: '2'.repeat(64) }),
    instance(),
  ]);
  assert.deepEqual(result.selected.map((x) => x.instanceId), ['codex-1', 'codex-2']);
  const denied = selectScopedCollaborators('explain', executionScope, [instance({ intent: 'explain' })]);
  assert.deepEqual(denied.selected, []);
  assert.equal(denied.denied[0].reason, 'intent-unsupported');
});

test('Devin links reject private, stale, absent or executable GitHub readbacks', () => {
  const request = { repository: 'GLORIFIER7/GLORIFIER', pullNumber: 1071, headSha: sha };
  const current = { ...request, visibility: 'public' };
  for (const change of [
    { visibility: 'private' }, { visibility: 'internal' }, { visibility: undefined },
    { headSha: 'f'.repeat(40) }, { repository: 'fork/GLORIFIER' }, { pullNumber: 1072 },
    { private: true }, { token: 'not-allowed' },
  ]) assert.equal(devinReviewLink(request, { ...current, ...change }), null);
  assert.equal(devinReviewLink(request), null);
  assert.equal(devinReviewLink(Object.create(request), current), null);
  assert.equal(devinReviewLink(request, Object.create(current)), null);
  const unsafe = { ...current, get visibility() { assert.fail('getter executed'); } };
  assert.equal(devinReviewLink(request, unsafe), null);
  assert.equal(devinReviewLink(request, new Proxy(current, { get() { assert.fail('proxy executed'); } })), null);
});
