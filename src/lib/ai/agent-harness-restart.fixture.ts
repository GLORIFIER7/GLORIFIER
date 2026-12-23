// Test-only persistence adapter. Real on-disk SQLite across two OS processes;
// not the production PostgreSQL store, scheduler, or a provider integration.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, readFileSync } from 'node:fs';
import {
  createAgentSession, executeAgentTurn, getAgentSession,
  initializeAgentHarnessPersistence, type AgentSession, type AgentToolRequest,
  type HumanToolApproval,
} from './agent-harness.ts';

const [, , phase, path] = process.argv;
assert.ok(path && (phase === 'interrupt' || phase === 'recover'));
const localEffect = path + '.effect';
const db = new DatabaseSync(path);
db.exec('PRAGMA synchronous=FULL;');
process.env.DATABASE_URL = 'postgresql://fixture.invalid/not-used';
assert.equal(await initializeAgentHarnessPersistence({
  initialize: async () => db.exec('CREATE TABLE IF NOT EXISTS session(id TEXT PRIMARY KEY, body TEXT NOT NULL)'),
  get: async <T>(_kind: string, id: string) => {
    const row = db.prepare('SELECT body FROM session WHERE id = ?').get(id);
    return row ? JSON.parse(String(row.body)) as T : null;
  },
  save: async (_kind, session) => {
    db.prepare('INSERT INTO session VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(session.id, JSON.stringify(session));
  },
  incrementSessionTurn: async () => {
    throw new Error('an interrupted or denied attempt must never record a completed turn');
  },
}), true);

const sessionId = 'restart-fixture';
const tool: AgentToolRequest = { id: 'fixture-write', name: 'fixture-write', capability: 'fixture', risk: 'irreversible' };
const approvedCapabilities = new Set([tool.capability]);
const humanApproval: HumanToolApproval = {
  toolId: tool.id, approved: true, approvedBy: 'human', approvedAt: '2026-12-20T00:00:00Z',
};

try {
  if (phase === 'interrupt') {
    const session = await createAgentSession('restart-fixture', { sessionId });
    await executeAgentTurn({
      session, tools: [tool], contextTokens: 1, approvedCapabilities, humanApproval,
      run: async () => {
        // A local marker stands for an external effect whose response was lost.
        appendFileSync(localEffect, 'started\n', { flush: true });
        process.exit(73);
      },
    });
    throw new Error('the fixture process must exit inside the callback');
  }

  const session: AgentSession | null = await getAgentSession(sessionId);
  assert.ok(session);
  assert.equal(session.turnCount, 0);
  assert.deepEqual(session.lastHumanApproval, humanApproval);
  await assert.rejects(() => executeAgentTurn({
    session, tools: [tool], contextTokens: 1, approvedCapabilities,
    run: async () => { appendFileSync(localEffect, 'unexpected replay\n'); },
  }), /Tool approval required/);
  assert.equal(readFileSync(localEffect, 'utf8'), 'started\n');
  assert.equal((await getAgentSession(sessionId))?.turnCount, 0);
  console.log(JSON.stringify({ turnCount: 0, localStarts: 1, autoReplay: false }));
} finally {
  db.close();
}
