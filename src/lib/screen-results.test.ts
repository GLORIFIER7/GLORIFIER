import assert from 'node:assert/strict';
import test from 'node:test';
import { filterAgents } from './screen-results';

// Sample agents for testing
const agents = [
  { name: 'Google Gemini', provider: 'gemini', role: 'engineering-collaborator', protocol: 'HTTP', capabilities: ['research', 'code-analysis'] },
  { name: 'OpenAI GPT', provider: 'openai', role: 'reasoning', protocol: 'HTTP', capabilities: ['reason', 'code-review'] },
  { name: 'Claude', provider: 'claude', role: 'Code reviewer', protocol: 'HTTP', capabilities: ['code-review'] },
];

// Helper to get names
const names = (query: string, capability: string) => filterAgents(agents, query, capability).map(a => a.name);

test('filterAgents handles multi-word search', () => {
  // Single word still works
  assert.deepEqual(names('openai', ''), ['OpenAI GPT']);
  // Two words in order
  assert.deepEqual(names('Claude reviewer', ''), ['Claude']);
  // Two words in reverse order
  assert.deepEqual(names('reviewer Claude', ''), ['Claude']);
  // Partial word matches
  assert.deepEqual(names('claude rev', ''), ['Claude']);
});
