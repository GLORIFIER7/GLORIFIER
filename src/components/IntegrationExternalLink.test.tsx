import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import { filterAgents, isKnownEmpty, listReadProblem, readableAnalysis } from '../lib/screen-results';
import { AICeoControl } from './AICeoControl';
import { AgentNetworkDashboard } from './AgentNetworkDashboard';
import { ConnectionAuthorizationDashboard } from './ConnectionAuthorizationDashboard';
import { IntegrationExternalLink } from './IntegrationExternalLink';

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
  ] as const) assert.doesNotMatch(renderToStaticMarkup(createElement(screen)), claim);
});

test('a structured model answer is shown as its summary, any other answer as it came', () => {
  assert.equal(readableAnalysis('{"executiveSummary":"Two releases.","themes":[]}'), 'Two releases.');
  for (const output of ['Plain words.', '{"themes":[]}', '{"executiveSummary":" "}', 'null', '{"executiveSummary":']) {
    assert.equal(readableAnalysis(output), output);
  }
});

test('the AI CEO screen says each thing once', () => {
  const markup = renderToStaticMarkup(createElement(AICeoControl));
  const button = /<button[^>]*bg-emerald-500[^>]*>(.*?)<\/button>/s.exec(markup)?.[1].replace(/<[^>]+>/g, '').trim();
  assert.equal(button, 'Refresh Registry Manifest');
  assert.equal(markup.match(/runtime enforcement NOT VERIFIED/g)?.length, 1);
  assert.equal(markup.match(/live provider execution/gi)?.length, 1);
});
