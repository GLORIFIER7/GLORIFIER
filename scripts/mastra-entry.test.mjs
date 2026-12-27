import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.MASTRA_TELEMETRY_DISABLED = '1';
const { mastra } = await import('../src/mastra/index.ts');

test('the build entry registers no GLORIFIER execution or recovery paths', () => {
  for (const registry of [mastra.listAgents(), mastra.listTools(), mastra.listWorkflows(), mastra.listMCPServers()]) {
    assert.deepEqual(Object.keys(registry ?? {}), []);
  }
  assert.equal(mastra.recoveryConfig.workflows, 'off');
  assert.equal(mastra.recoveryConfig.durableAgents, 'off');
});

test('the standalone Mastra API admits no callers and does not serve MCP or API docs', async () => {
  const server = mastra.getServer();
  assert.equal(server.cors, false);
  assert.equal(server.mcp.enabled, false);
  assert.deepEqual(server.build, { openAPIDocs: false, swaggerUI: false, apiReqLogs: false });
  assert.deepEqual(server.apiRoutes ?? [], []);
  for (const route of ['/api/agents', '/api/workflows', '/api/tools', '/api/memory']) {
    assert.ok(server.auth.protected.some(pattern => pattern.test(route)));
  }
  assert.equal(await server.auth.authenticateToken('invalid'), null);
  assert.equal(await server.auth.authorize({ role: 'owner' }), false);
});
