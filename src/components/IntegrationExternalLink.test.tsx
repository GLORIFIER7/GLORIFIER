import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import {
  linuxHostEnvironment, linuxHostProblem, linuxHostReceiptLines, linuxHostState,
} from '../lib/linux-host-control';
import { defaultPolicy } from '../data/initialData';
import { createPolicyHolder, policyStore } from '../lib/policy-changes';
import { approvalOutcome, filterAgents, isKnownEmpty, listReadProblem, readableAnalysis } from '../lib/screen-results';
import { createSaveQueue } from '../lib/save-queue';
import { requestSentinelPatch } from '../lib/sentinel-patch-request';
import { missionVerdict, reusedKeyMessage, type MissionReport } from '../lib/mission-screen';
import type { CodeSentinelError, DataFootprintSource, SentinelBotState } from '../types';
import { AICeoControl } from './AICeoControl';
import { AgentMinerDashboard } from './AgentMinerDashboard';
import { AiCodeSentinelManagement } from './AiCodeSentinelManagement';
import { FootprintManager, SampleRecords } from './FootprintManager';
import { AgentNetworkDashboard } from './AgentNetworkDashboard';
import { CodingJobs, CodingRunList, CopyResult } from './CodingJobs';
import { ConnectionAuthorizationDashboard } from './ConnectionAuthorizationDashboard';
import { IntegrationExternalLink } from './IntegrationExternalLink';
import { LinuxHostControl } from './LinuxHostControl';
import { MissionControl, MissionReportButton, MissionReportView } from './MissionControl';
import { a2aApproval, decisionRoute, PendingApprovalList } from './PendingConnectionApprovals';
import { SocialSignInButton } from './SocialSignInButton';

test('omits external integration anchors for rejected URLs', () => {
  for (const url of [
    'javascript:alert(1)',
    'http://example.com',
    'https://user:pass@example.com/path',
    '/relative/path',
    null,
  ]) {
    const markup = renderToStaticMarkup(createElement(IntegrationExternalLink, {
      url,
      name: 'Untrusted integration',
    }));
    assert.equal(markup, '', `expected no anchor for ${String(url)}`);
  }
});

test('renders a safe anchor for a valid HTTPS integration URL', () => {
  const markup = renderToStaticMarkup(createElement(IntegrationExternalLink, {
    url: 'https://example.com:443/docs',
    name: 'Documentation',
  }));

  assert.match(markup, /href="https:\/\/example\.com\/docs"/);
  assert.match(markup, /target="_blank"/);
  assert.match(markup, /rel="noopener noreferrer"/);
  assert.match(markup, /aria-label="Open Documentation"/);
});

// The cases below cover the other screens. They stand in this file because CI already runs it.
const agents = [
  { name: 'Google Gemini', provider: 'gemini', role: 'engineering-collaborator', protocol: 'HTTP', capabilities: ['research', 'code-analysis'] },
  { name: 'OpenAI GPT', provider: 'openai', role: 'reasoning', protocol: 'HTTP', capabilities: ['reason', 'code-review'] },
  { name: 'Unlisted agent', provider: 'research-lab', role: 'research', protocol: 'A2A' },
];

test('the capability box filters by capability, and works together with the search box', () => {
  const names = (query: string, capability: string) => filterAgents(agents, query, capability).map((agent) => agent.name);
  assert.deepEqual(names('', ''), agents.map((agent) => agent.name));
  assert.deepEqual(names('', ' Research '), ['Google Gemini'], 'a provider or role that says research is not a capability');
  assert.deepEqual(names('', 'code'), ['Google Gemini', 'OpenAI GPT']);
  assert.deepEqual(names('openai', 'code'), ['OpenAI GPT']);
  assert.deepEqual(names('openai', 'research'), []);
});

test('the search box finds an agent by several words, wherever they stand', () => {
  const claude = { name: 'Claude', provider: 'claude', role: 'Code reviewer', protocol: 'HTTP', capabilities: ['code-review'] };
  const names = (query: string, capability: string) => filterAgents([...agents, claude], query, capability).map((agent) => agent.name);
  assert.deepEqual(names('openai', ''), ['OpenAI GPT']);
  assert.deepEqual(names('Claude reviewer', ''), ['Claude']);
  assert.deepEqual(names('reviewer Claude', ''), ['Claude']);
  assert.deepEqual(names('claude rev', ''), ['Claude'], 'a part of a word is enough');
  assert.deepEqual(names('claude research', ''), [], 'every word has to be there');
  assert.deepEqual(names('  ', 'review'), ['OpenAI GPT', 'Claude'], 'a box with only spaces is an empty box');
});

test('a list is called empty only after it was read', () => {
  assert.equal(isKnownEmpty({ loading: false, problem: '', count: 0 }), true);
  assert.equal(isKnownEmpty({ loading: true, problem: '', count: 0 }), false);
  assert.equal(isKnownEmpty({ loading: false, problem: 'Sign in', count: 0 }), false);
  assert.equal(isKnownEmpty({ loading: false, problem: '', count: 1 }), false);
  assert.equal(listReadProblem(401, 'the agent network'), 'Sign in to see the agent network.');
  assert.match(listReadProblem(503, 'the agent network'), /could not return the agent network \(HTTP 503\)/);
  // The first paint happens before any answer has arrived.
  for (const [screen, claim] of [
    [ConnectionAuthorizationDashboard, /No registered connections/],
    [AgentNetworkDashboard, /No matching agents/],
    [LinuxHostControl, /No Linux host is enrolled|Enroll host/],
  ] as const) assert.doesNotMatch(renderToStaticMarkup(createElement(screen)), claim);
});

test('the Linux hosts card says in words that it is still reading', () => {
  // The spinning icon alone stands still for people who turned animations off.
  assert.match(renderToStaticMarkup(createElement(LinuxHostControl)), /aria-busy="true"[^>]*>.*Reading hosts<\/button>/);
});

test('a structured model answer is shown as its summary, any other answer as it came', () => {
  assert.equal(readableAnalysis('{"executiveSummary":"Two releases.","themes":[]}'), 'Two releases.');
  for (const output of ['Plain words.', '{"themes":[]}', '{"executiveSummary":" "}', 'null', '{"executiveSummary":']) {
    assert.equal(readableAnalysis(output), output);
  }
});

test('the AI CEO screen says each thing once', () => {
  const markup = renderToStaticMarkup(createElement(AICeoControl));
  // The tag that closes right before the words shows that nothing else stands in the button.
  assert.match(markup, />\s*Refresh Registry Manifest\s*<\/button>/);
  assert.equal(markup.match(/runtime enforcement NOT VERIFIED/g)?.length, 1);
  assert.equal(markup.match(/live provider execution/gi)?.length, 1);
});

test('a Linux host is called online only by its heartbeat, and a check is called done only by its result', () => {
  const now = Date.parse('2026-12-27T10:00:00Z');
  const host = { id: 'linux-1', displayName: 'Node', status: 'authorized', architecture: 'x86_64' };
  assert.equal(linuxHostState(host, now), 'Enrolled · waiting for its first heartbeat');
  const seen = { ...host, lastVerifiedAt: '2026-12-27T09:59:30Z' };
  assert.equal(linuxHostState({ ...seen, status: 'online' }, now), 'Online · last heartbeat 30 s ago');
  assert.equal(linuxHostState({ ...seen, status: 'offline', lastVerifiedAt: '2026-12-27T09:00:00Z' }, now), 'Offline · last heartbeat 60 min ago');
  assert.equal(linuxHostState({ ...seen, status: 'revoked' }, now), 'Revoked');

  const task = { id: 'linux-task-1', action: 'memory.info', expires_at: '2026-12-27T10:01:00Z' };
  assert.deepEqual(linuxHostReceiptLines({ ...task, status: 'approved' }, now), ['Approved · the host has not picked it up yet']);
  assert.deepEqual(linuxHostReceiptLines({ ...task, status: 'claimed' }, now), ['The host is working on it']);
  // The server still says approved when the host never came back for the task.
  assert.deepEqual(linuxHostReceiptLines({ ...task, status: 'approved' }, now + 120_000), ['Expired · no result came back']);
  assert.deepEqual(linuxHostReceiptLines({ ...task, status: 'failed', error_code: 'probe_failed' }, now), ['Failed · probe_failed']);
  assert.deepEqual(linuxHostReceiptLines({
    ...task, status: 'succeeded', completed_at: '2026-12-27T10:00:20Z', result: { totalKb: 2048 }, result_sha256: 'ab12',
  }, now), ['totalKb: 2048', 'Received 2026-12-27T10:00:20Z', 'SHA-256 ab12']);
});

test('the Linux host card says why it cannot enroll, and hands over the agent settings exactly', () => {
  assert.equal(linuxHostProblem(401, { error: 'Authentication required' }), 'Sign in as the owner to manage Linux hosts.');
  assert.equal(linuxHostProblem(403, {}), 'Only the owner can manage Linux hosts.');
  assert.match(linuxHostProblem(503, { code: 'BACKEND_ORIGIN_NOT_CONFIGURED' }), /no application server/);
  assert.equal(linuxHostProblem(400, { error: 'Linux host-agent enrollment failed' }), 'Linux host-agent enrollment failed');
  assert.equal(linuxHostProblem(502, {}), 'The server could not answer (HTTP 502).');
  assert.equal(
    linuxHostEnvironment('https://glorifier.example', 'linux-1', 'secret'),
    'GLORIFIER_API_ORIGIN=https://glorifier.example\nGLORIFIER_LINUX_RUNTIME_ID=linux-1\nGLORIFIER_LINUX_AGENT_TOKEN=secret',
  );
});

test('a sign-in button names its provider and nothing else', () => {
  const markup = renderToStaticMarkup(createElement(SocialSignInButton, { label: 'Google', busy: false, onClick() {} }));
  assert.match(markup, /<\/span>Continue with Google<\/button>/);
});

test('a change that arrives late is added to the newest policy', () => {
  const holder = createPolicyHolder(defaultPolicy);
  holder.change({ allowAdTargeting: true });
  // The provider list answers seconds after the AI Broker opened.
  assert.deepEqual(holder.change({ aiModel: 'auto' }), { ...defaultPolicy, allowAdTargeting: true, aiModel: 'auto' });
  const saved = { ...defaultPolicy, minimumMonthlyFloorUsd: 40 };
  holder.replace(saved);
  assert.deepEqual(holder.change({ globalEpsilon: 0.2 }), { ...saved, globalEpsilon: 0.2 });

  // An edit made while the saved policy is still on its way goes on top of it, and nothing else does.
  const meanwhile = holder.trackEdits();
  holder.change({ allowAcademicResearch: true });
  assert.deepEqual(holder.replace({ ...saved, ...meanwhile() }), { ...saved, allowAcademicResearch: true });

  assert.equal(policyStore('firebase'), 'firestore');
  assert.equal(policyStore('auth0'), 'app-state', 'Firestore does not know an Auth0 account');
  assert.equal(policyStore(undefined), null);
});

const footprint: DataFootprintSource = {
  id: 'fp-1', name: 'Newsletter', category: 'email', platform: 'Mail', iconName: 'Mail', dataPointsMonthly: 1000,
  marketMonthlyValueUsd: 0, userMonthlyCompUsd: 0, isMonetized: false, privacyTier: 'k-anonymity', privacyEpsilon: 0.5,
  status: 'configured-not-verified', lastSync: '', description: '', leakRiskScore: 0,
  samples: [{ field: 'opened_at', rawValue: '09:14', anonymizedValue: 'morning', noiseLevel: 'none' }],
};

test('the footprints screen shows the stored sample rows, and says when it has no record', () => {
  const screen = (footprints: DataFootprintSource[]) => renderToStaticMarkup(createElement(FootprintManager, {
    footprints, onToggleMonetization() {}, onUpdatePrivacyTier() {},
  }));
  assert.match(screen([]), /No footprint records are stored for this session/);
  assert.match(screen([footprint]), /aria-expanded="false"[^>]*>.*?Inspect sample records<\/button>/);
  assert.doesNotMatch(screen([footprint]), /No footprint record/);

  const rows = renderToStaticMarkup(createElement(SampleRecords, { samples: footprint.samples }));
  for (const text of ['opened_at', '09:14', 'morning', 'NOT VERIFIED']) assert.ok(rows.includes(text), text);
  // Records that were saved before samples existed have none.
  assert.match(renderToStaticMarkup(createElement(SampleRecords, {})), /no sample rows/);
});

test('a patch request says that no code was changed, also when the server refuses it', async () => {
  const answer = (status: number, body: object): typeof fetch => async () => Response.json(body, { status });
  const recorded = await requestSentinelPatch('err-1', answer(202, { success: true, executed: false, status: 'pending_authorization' }));
  assert.deepEqual([recorded.accepted, recorded.executed], [true, false]);
  assert.match(recorded.details, /recorded the patch request for \[err-1\]\. No code was changed/);

  const refused = await requestSentinelPatch('err-1', answer(401, { ok: false, error: 'Authentication required' }));
  assert.equal(refused.accepted, false);
  assert.match(refused.details, /not accepted: Authentication required\. No code was changed/);
  const offline = await requestSentinelPatch('err-1', async () => { throw new Error('Failed to fetch'); });
  assert.equal(offline.accepted, false);
});

test('the issue screen promises no fix and shows what came of a patch request', () => {
  const error: CodeSentinelError = {
    id: 'err-1', code: 'ERR_TEST', message: 'm', source: 's', severity: 'high', status: 'active', timestamp: '', occurrences: 1,
    rootCause: '', gptAnalysis: '', geminiAnalysis: '', collaborativeFixProposal: '', patchDiff: '', canAutoFix: false, assignedBot: 'unassigned',
  };
  const sentinelState = {
    isMonitoring24x7: false, healthScore: 0, autoHealEnabled: false, activeErrorsCount: 0, resolvedTotalCount: 0, lastScanTimestamp: '',
    sentinelLogs: [{ id: 'log-1', timestamp: '', action: 'PATCH_REQUEST', details: 'No code was changed.', errorId: 'err-1', model: 'No model' }],
  } as unknown as SentinelBotState;
  const markup = renderToStaticMarkup(createElement(AiCodeSentinelManagement, {
    errors: [error], sentinelState, onUpdateError() {}, onDeleteError() {}, onCreateError() {}, onAutoFixError() {},
    onToggleMonitoring() {}, onToggleAutoHeal() {},
  }));
  assert.match(markup, /<p role="status"[^>]*>No code was changed\.<\/p>/);
  assert.doesNotMatch(markup, /Auto-Fix|Heal Code|GPT-4o|Gemini 3\.8|All Clear/);
});

test('the Agent Miner claims nothing about its safety before the status was read', () => {
  const markup = renderToStaticMarkup(createElement(AgentMinerDashboard));
  assert.match(markup, /STATUS NOT READ/);
  assert.doesNotMatch(markup, /NOT RUNNING|Not required|Disabled|Guaranteed returns/);
});

test('saves go out one at a time, so an older one cannot land last', async () => {
  const sent: Array<{ state: object; finish: (error?: Error) => void }> = [];
  const problems: Array<string | null> = [];
  const { save, startOver } = createSaveQueue(
    state => new Promise((resolve, reject) => sent.push({ state, finish: error => (error ? reject(error) : resolve()) })),
    problem => problems.push(problem?.message ?? null),
  );
  const settle = () => new Promise(resolve => setImmediate(resolve));

  save({ policy: 1 });
  save({ policy: 2 });
  save({ footprints: ['a'] });
  save({ policy: 3 });
  await settle();
  assert.deepEqual(sent.map(({ state }) => state), [{ policy: 1 }], 'the next one waits for the answer');
  sent[0].finish();
  await settle();
  assert.deepEqual(sent.map(({ state }) => state), [{ policy: 1 }, { policy: 3, footprints: ['a'] }]);

  sent[1].finish(new Error('offline'));
  await settle();
  save({ policy: 4 });
  sent[2].finish();
  await settle();
  assert.deepEqual(problems, [null, 'offline'], 'the footprints are still unsaved');
  save({ footprints: ['a', 'b'] });
  sent[3].finish();
  await settle();
  assert.deepEqual(problems, [null, 'offline', null]);

  // Signing out while one save is on its way and another waits.
  save({ grants: ['of the first account'] });
  save({ grants: ['still waiting'] });
  startOver();
  save({ grants: ['of the second account'] });
  sent[4].finish(new Error('signed out'));
  await settle();
  assert.deepEqual(sent.slice(5).map(({ state }) => state), [{ grants: ['of the second account'] }]);
  assert.deepEqual(problems.slice(3), [null], 'the first account\'s failure is not shown to the second');
});

test('an approval request says what a tap does, and its outcome is never better than the task', () => {
  const approval = { id: 'a1', connectionId: 'c1', connectionName: 'CRM', requestedBy: 'agent-1', action: 'agent-task', scope: ['research'], relatedTaskId: 't1', createdAt: '2026-01-01T00:00:00.000Z' };
  const markup = (relatedTaskId: string | null) => renderToStaticMarkup(createElement(PendingApprovalList, { approvals: [{ ...approval, relatedTaskId }], busy: null, onDecide: () => {} }));
  assert.match(markup('t1'), /aria-label="Approve and run the request for CRM"[^>]*>Approve and run<\/button>/);
  assert.match(markup(null), /aria-label="Approve the request for CRM"[^>]*>Approve<\/button>/);
  assert.match(markup('t1'), /aria-label="Reject the request for CRM"/);
  assert.match(markup(null), /runs nothing/);
  assert.doesNotMatch(markup(null), /Approve and run/);
  assert.equal(approvalOutcome('rejected', true, {}), 'Rejected. Nothing was run.');
  assert.equal(approvalOutcome('rejected', false, { error: 'Not saved', task: { status: 'blocked' } }), 'Not saved', 'a refusal is never called an approval');
  assert.match(approvalOutcome('approved', true, { task: { status: 'completed' } }), /ran and finished/);
  assert.match(approvalOutcome('approved', false, { task: { status: 'failed', error: 'no provider' } }), /failed: no provider/);
  assert.match(approvalOutcome('approved', false, { task: { status: 'blocked', error: 'connection lost' } }), /not known whether the task finished/);
  assert.match(approvalOutcome('approved', true, { executionStarted: false }), /Nothing was run/);
  assert.equal(approvalOutcome('approved', false, { error: 'Already decided' }), 'Already decided');
});

test('a request from another agent shows all of its text, as text, and goes to its own decision route', () => {
  const approval = a2aApproval({ id: 'a2a/1', requesterAgentId: 'peer-7', capability: 'research', objective: '<b>Compare</b> two sources', input: { depth: 2 }, createdAt: '2026-01-01T00:00:00.000Z' });
  const markup = renderToStaticMarkup(createElement(PendingApprovalList, { approvals: [approval], busy: null, onDecide: () => {} }));
  assert.match(markup, /&lt;b&gt;Compare&lt;\/b&gt; two sources/);
  assert.match(markup, /&quot;depth&quot;: 2/);
  assert.match(markup, /aria-label="Approve and run the request from peer-7"/);
  // A long text scrolls inside its box, so the box itself must take the keyboard focus.
  assert.match(markup, /<pre tabindex="0" role="region" aria-label="Text of the request from peer-7"/i);
  assert.equal(decisionRoute(approval), '/api/a2a/tasks/a2a%2F1/decision');
  assert.equal(decisionRoute({ ...approval, action: 'agent-task' }), '/api/connections/approvals/a2a%2F1/decision');
});

test('reports are gated by server capability and can be refreshed while selected', () => {
  const render = (available: boolean, selected: boolean, busy = false) =>
    renderToStaticMarkup(createElement(MissionReportButton, {
      available, selected, busy, title: 'Verify receipt', onRead: () => {},
    }));
  assert.equal(render(false, false), '');
  assert.equal(render(false, true), '');
  assert.match(render(true, false), /aria-label="Open report for Verify receipt"/);
  assert.match(render(true, true), /aria-label="Refresh report for Verify receipt"/);
  assert.match(render(true, true, true), /disabled/);
});

test('a mission report offers only the decisions its state allows, and is never called finished too early', () => {
  const base: MissionReport = {
    missionId: 'm1', final: false, status: 'reconciliation-required', reportSha256: 'a'.repeat(64), endToEndComplete: false,
    outstanding: ['durable-receipt', 'reconciliation'],
    stages: [{ stage: 'reconciliation', state: 'missing', detail: '1 step(s) have an unknown effect.' }],
    record: { steps: [{ id: 'branch', objective: 'Create the branch.', status: 'reconciliation-required' }] },
  };
  const markup = (report: MissionReport) => renderToStaticMarkup(createElement(MissionReportView, {
    report, busy: false, onCancel: () => {}, onReconcile: () => {}, onReview: () => {},
  }));
  const steps = [...base.record.steps, { id: 'verify', objective: 'Verify the change.', status: 'reconciliation-required' }];
  const multiple = markup({ ...base, record: { steps } });
  for (const step of steps) {
    assert.ok(multiple.includes(`>${step.objective}</legend>`));
    for (const label of ['It happened', 'It did not happen', 'Where you saw that']) {
      assert.ok(multiple.includes(`aria-label="${label} for step ${step.id}"`));
    }
  }
  assert.match(markup(base), /It did not happen/);
  assert.match(markup(base), /Cancel mission/);
  assert.doesNotMatch(markup(base), /Accept this report/);
  assert.match(missionVerdict(base), /not final yet/);
  const closed: MissionReport = { ...base, final: true, status: 'completed', outstanding: ['independent-review'], record: { steps: [] } };
  assert.match(markup(closed), /Accept this report/);
  assert.doesNotMatch(markup(closed), /Cancel mission|It did not happen/);
  assert.equal(missionVerdict(closed), 'Completed. Still open: Independent review.');
  assert.equal(missionVerdict({ ...closed, outstanding: [], endToEndComplete: true }), 'Finished and confirmed at every stage.');
  assert.doesNotMatch(renderToStaticMarkup(createElement(MissionControl)), /No missions yet/, 'nothing was read at the first paint');
});

test('only a key that already belongs to a mission is replaced, so a lost answer never blocks or doubles a request', () => {
  assert.match(String(reusedKeyMessage('IDEMPOTENCY_KEY_REUSED')), /did arrive/);
  for (const code of [undefined, 'BACKEND_ORIGIN_NOT_CONFIGURED']) assert.equal(reusedKeyMessage(code), null);
});

test('the coding form warns that the text becomes public and gives no link before there is a job', () => {
  const markup = renderToStaticMarkup(createElement(CodingJobs));
  assert.match(markup, /everyone can read what you write/);
  assert.match(markup, /\/glorifier fix/);
  assert.doesNotMatch(markup, /issues\/new/);
});

test('the coding form tells a screen reader what is needed and what happens', () => {
  const markup = renderToStaticMarkup(createElement(CodingJobs));
  const input = /<input[^>]*maxLength="200"[^>]*>/i.exec(markup)?.[0] ?? '';
  assert.match(input, /required=""/);
  const hint = /aria-describedby="([^"]+)"/.exec(input)?.[1];
  assert.match(markup, new RegExp(`<span id="${hint}"[^>]*>Write the line above`));
  assert.match(markup, /<p[^>]*role="status"[^>]*>Reading the list/);
  const said = (state: 'copied' | 'blocked' | null) => renderToStaticMarkup(createElement(CopyResult, { state }));
  assert.match(said(null), /^<span[^>]*role="status"[^>]*><\/span>$/, 'the place is there before there is something to say');
  assert.match(said('copied'), /Copied\./);
  assert.match(said('blocked'), /Copying is blocked here\. Select the command by hand\./);
});

test('the list of coding jobs tells no answer, an empty list and a job apart', () => {
  const list = (props: Parameters<typeof CodingRunList>[0]) => renderToStaticMarkup(createElement(CodingRunList, props));
  assert.match(list({ runs: null, drafts: null, failed: true }), /did not give the list/);
  assert.match(list({ runs: null, drafts: null, failed: false }), /Reading the list/);
  assert.match(list({ runs: [], drafts: [], failed: false }), /No coding job yet/);
  const url = 'https://github.com/GLORIFIER7/GLORIFIER/actions/runs/5';
  const one = list({ runs: [{ id: 5, title: 'Count <b>all</b>', state: 'At work', url, startedAt: '2027-01-02T05:00:00Z' }], drafts: [{ number: 1701, title: 'Count <i>it</i>', state: 'In review', url: 'https://github.com/GLORIFIER7/GLORIFIER/pull/1701' }], failed: false });
  assert.match(one, /Count &lt;b&gt;all&lt;\/b&gt;/);
  assert.match(one, /At work/);
  assert.ok(one.includes(`href="${url}"`));
  assert.ok(one.indexOf('pull/1701') > 0 && one.indexOf('pull/1701') < one.indexOf(url), 'a draft to look at comes before the runs');
  assert.match(one, /Count &lt;i&gt;it&lt;\/i&gt;<\/a>.*In review/);
});
