import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { decideConnectionApprovalAtomically, persistConnectionApprovalAtomically, createMemoizedAsyncInitializer } from './connection-approval.ts';
import { test } from 'node:test';

test('persists connection approvals atomically and memoizes initialization safely', async () => {
  const approval = {
    id: 'approval-test',
    connection_id: 'connection-test',
    requested_by: 'human-owner',
    action: 'agent-task',
    related_task_id: 'task-test',
    status: 'pending',
  };
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const persisted = await persistConnectionApprovalAtomically(
    (sql, values) => {
      calls.push({ sql, values });
      return Promise.resolve({ rows: [approval] });
    },
    {
      approvalId: approval.id,
      eventId: 'event-test',
      connectionId: approval.connection_id,
      requestedBy: approval.requested_by,
      action: approval.action,
      scope: ['research'],
      relatedTaskId: approval.related_task_id,
    },
  );
  assert.deepEqual(persisted, approval);
  assert.equal(calls.length, 1, 'approval row and audit event must be created by one atomic SQL statement');
  assert.match(calls[0].sql, /WITH\s+inserted_approval\s+AS/i);
  assert.match(calls[0].sql, /INSERT\s+INTO\s+connection_approvals/i);
  assert.match(calls[0].sql, /INSERT\s+INTO\s+connection_events/i);
  assert.match(calls[0].sql, /related_task_id/i);
  assert.equal(calls[0].values?.[6], approval.related_task_id);
  
  await assert.rejects(
    () => persistConnectionApprovalAtomically(() => Promise.resolve({ rows: [] }), {
      approvalId: 'missing-approval',
      eventId: 'missing-event',
      connectionId: 'connection-test',
      requestedBy: 'human-owner',
      action: 'agent-task',
      scope: [],
    }),
    /approval and its audit event were not persisted/,
  );
  
  let initializationCalls = 0;
  const initializeOnce = createMemoizedAsyncInitializer(() => Promise.resolve().then(() => {
    initializationCalls += 1;
  }));
  await Promise.all([initializeOnce(), initializeOnce(), initializeOnce()]);
  await initializeOnce();
  assert.equal(initializationCalls, 1, 'concurrent and later schema initialization calls must share one successful promise');
  
  let retryCalls = 0;
  const initializeWithRetry = createMemoizedAsyncInitializer(() => {
    retryCalls += 1;
    if (retryCalls === 1) return Promise.reject(new Error('transient schema connection failure'));
    return Promise.resolve();
  });
  await assert.rejects(() => initializeWithRetry(), /transient schema connection failure/);
  await initializeWithRetry();
  await initializeWithRetry();
  assert.equal(retryCalls, 2, 'a failed initialization must clear the cached promise so later calls can retry');
  
  console.log('atomic connection approval persistence tests: PASS');
});

test('a decision and its audit event are one statement, and a decided request matches nothing', async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const input = { approvalId: 'approval-1', eventId: 'event-1', decision: 'approved' as const, decidedBy: 'owner-1' };
  const row = { id: 'approval-1', status: 'approved' };
  assert.deepEqual(await decideConnectionApprovalAtomically(async (sql, values) => { calls.push({ sql, values }); return { rows: [row] }; }, input), row);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /UPDATE\s+connection_approvals/i);
  assert.match(calls[0].sql, /status = 'pending'/i);
  assert.match(calls[0].sql, /INSERT\s+INTO\s+connection_events/i);
  assert.deepEqual(calls[0].values, ['approval-1', 'approved', 'owner-1', 'event-1', false]);
  assert.equal(await decideConnectionApprovalAtomically(async () => ({ rows: [] }), input), null);
});

test('retry can finish an interrupted rejection without rewriting the decision or its audit', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE connection_approvals (id TEXT PRIMARY KEY, status TEXT, decided_by TEXT, action TEXT, related_task_id TEXT);
    INSERT INTO connection_approvals VALUES ('approval-1','rejected','owner-1','agent-task','task-1')`);
  // The decision was committed, but the task update failed. The PostgreSQL write
  // returns no row on retry. Exercise the actual follow-up read against this snapshot.
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith('WITH decided')) return { rows: [] };
    assert.match(sql, /^SELECT /);
    return { rows: db.prepare(sql).all({ $1: String(values[0]), $2: String(values[1]) }) };
  };
  const input = { approvalId: 'approval-1', eventId: 'event-2', decision: 'rejected' as const, decidedBy: 'owner-1', resume: true };
  const retry = await decideConnectionApprovalAtomically(query, input);
  assert.equal(retry?.related_task_id, 'task-1');
  assert.equal(retry?.status, 'rejected');
  for (const change of [{ resume: false }, { decidedBy: 'owner-2' }, { approvalId: 'other' }, { decision: 'approved' as const }]) {
    assert.equal(await decideConnectionApprovalAtomically(query, { ...input, ...change }), null);
  }
  db.exec("UPDATE connection_approvals SET status='approved'");
  assert.equal(await decideConnectionApprovalAtomically(query, input), null);
  db.exec("UPDATE connection_approvals SET status='rejected', related_task_id=NULL");
  assert.equal(await decideConnectionApprovalAtomically(query, input), null);
});
