import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import {
  linuxHostEnvironment, linuxHostProblem, linuxHostReceiptLines, linuxHostState,
} from '../lib/linux-host-control';
import { filterAgents, isKnownEmpty, listReadProblem, readableAnalysis } from '../lib/screen-results';
import { AICeoControl } from './AICeoControl';
import { AgentNetworkDashboard } from './AgentNetworkDashboard';
import { ConnectionAuthorizationDashboard } from './ConnectionAuthorizationDashboard';
import { IntegrationExternalLink } from './IntegrationExternalLink';
import { LinuxHostControl } from './LinuxHostControl';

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
