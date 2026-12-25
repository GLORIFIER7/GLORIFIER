import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverAutopilotMissionsWithSafeRetry } from './autopilot-mission-control';
import { WorkerAutopilotMissionStore } from './autopilot-worker-store';

const sampleMission = (overrides: Record<string, unknown> = {}) => ({
  id: 'mission-00000000-0000-4000-8000-000000000001',
  requester: 'owner-uid',
  idempotencyKey: 'request-001',
  title: 'Inspect release drift',
  objective: 'Inspect Cloudflare production release drift.',
  status: 'queued',
  verificationState: 'not-started',
  version: 1,
  steps: [],
  evidenceRefs: [],
  createdAt: '2026-11-15T10:00:00.000Z',
  updatedAt: '2026-11-15T10:00:00.000Z',
  ...overrides,
});

function fakeFactory(
  responder: (sql: string, values: unknown[] | undefined) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }> | { rows: Array<Record<string, unknown>>; rowCount?: number | null },
) {
  const statements: Array<{ sql: string; values?: unknown[] }> = [];
  let connected = 0;
  let ended = 0;
  const factory = () => ({
    async connect() { connected += 1; },
    async query(sql: string, values?: unknown[]) {
      statements.push({ sql, values });
      return responder(sql, values);
    },
    async end() { ended += 1; },
  });
  return { factory, statements, get connected() { return connected; }, get ended() { return ended; } };
}

const binding = { connectionString: 'postgresql://worker.example.test/glorifier' };

function parameterValueForColumn(
  statement: { sql: string; values?: unknown[] },
  columnName: string,
): unknown {
  const insertStart = statement.sql.toUpperCase().indexOf('INSERT INTO');
  const columnsStart = statement.sql.indexOf('(', insertStart);
  const columnsEnd = statement.sql.indexOf(')', columnsStart);
  const valuesKeyword = statement.sql.toUpperCase().indexOf('VALUES', columnsEnd);
  const valuesStart = statement.sql.indexOf('(', valuesKeyword);
  const valuesEnd = statement.sql.indexOf(')', valuesStart);

  assert.ok(
    insertStart >= 0 && columnsStart > insertStart && columnsEnd > columnsStart &&
      valuesKeyword > columnsEnd && valuesStart > valuesKeyword && valuesEnd > valuesStart,
    'Expected an INSERT statement with explicit column and value lists.',
  );

  const columns = statement.sql.slice(columnsStart + 1, columnsEnd)
    .split(',').map(column => column.trim());
  const parameters = statement.sql.slice(valuesStart + 1, valuesEnd)
    .split(',').map(parameter => parameter.trim());
  const columnIndex = columns.indexOf(columnName);
  assert.notEqual(columnIndex, -1, 'Expected INSERT to include the requested column.');
  const placeholder = parameters[columnIndex];
  assert.ok(
    placeholder && /^\$[1-9]\d*$/.test(placeholder),
    'Expected a bound SQL parameter for the requested column.',
  );
  const valueIndex = Number(placeholder.slice(1)) - 1;
  return statement.values?.[valueIndex];
}

test('Worker Autopilot store checks the pre-provisioned schema and never runs DDL at request time', async () => {
  const fake = fakeFactory((sql) => {
    if (sql.includes('to_regclass')) {
      return { rows: [{
        table_name: 'glorifier_autopilot_missions',
        can_select: true,
        can_insert: true,
        can_update: true,
      }] };
    }
    return { rows: [] };
  });
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid' }, fake.factory as never);

  await store.initialize();

  const sql = fake.statements.map(statement => statement.sql).join('\n');
  assert.match(sql, /to_regclass/);
  assert.match(sql, /set_config\('glorifier\.requester'/);
  assert.match(sql, /set_config\('glorifier\.allow_all'/);
  assert.doesNotMatch(sql, /CREATE TABLE|ALTER TABLE|DROP TABLE/i);
  assert.equal(fake.connected, 1);
  assert.equal(fake.ended, 1);
});

test('Worker Autopilot store creates missions idempotently within the authenticated requester partition', async () => {
  const mission = sampleMission();
  const fake = fakeFactory((sql) => {
    if (sql.includes('INSERT INTO public.glorifier_autopilot_missions')) return { rows: [{ payload: mission }] };
    if (sql.includes('SELECT payload FROM public.glorifier_autopilot_missions')) return { rows: [{ payload: mission }] };
    return { rows: [] };
  });
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid' }, fake.factory as never);

  const created = await store.create(mission as never);

  assert.equal(created.id, mission.id);
  const insert = fake.statements.find(statement => statement.sql.includes('INSERT INTO public.glorifier_autopilot_missions'));
  assert.ok(insert);
  assert.match(insert.sql, /ON CONFLICT \(requester, idempotency_key\) DO NOTHING/);
  assert.equal(parameterValueForColumn(insert, 'requester'), 'owner-uid');
  assert.equal(fake.statements.some(statement => statement.sql.includes('glorifier.requester')), true);
});

test('Worker Autopilot store prevents a caller-scoped adapter from reading another requester', async () => {
  const fake = fakeFactory(() => ({ rows: [] }));
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid' }, fake.factory as never);

  await assert.rejects(
    () => store.list('different-user', 50, false),
    /requester context/i,
  );
  assert.equal(fake.statements.length, 0);
});

test('Worker Autopilot store reserves mission claiming and expiry recovery for an elevated service context', async () => {
  const userScoped = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid' }, fakeFactory(() => ({ rows: [] })).factory as never);
  await assert.rejects(() => userScoped.claimNext('scheduler', 60_000, '2026-11-15T10:00:00.000Z'), /internal|elevated/i);
  await assert.rejects(() => userScoped.recoverExpired('2026-11-15T10:00:00.000Z'), /internal|elevated/i);
});

test('internal-service claiming and recovery remain requester-scoped with allowAll false', async () => {
  const serviceMission = sampleMission({
    requester: 'glorifier-internal-service',
    status: 'planning',
    version: 2,
    leaseOwner: 'glorifier-cloudflare-autopilot',
    leaseExpiresAt: '2026-11-15T10:10:00.000Z',
  });
  const fake = fakeFactory((sql, values) => {
    if (sql.includes('WITH candidate AS')) {
      assert.match(sql, /AND requester = \$3/);
      assert.deepEqual(values, ['glorifier-cloudflare-autopilot', 60_000, 'glorifier-internal-service']);
      assert.match(sql, /next_run_at <= statement_timestamp\(\)/);
      assert.match(sql, /lease_expires_at <= statement_timestamp\(\)/);
      assert.match(sql, /lease_expires_at = statement_timestamp\(\) \+ /);
      assert.match(sql, /lease_owner = \$1::text,/);
      assert.match(sql, /'leaseOwner', \$1::text,/);
      return { rows: [{ payload: serviceMission }] };
    }
    if (sql.includes('WHERE status IN')) {
      assert.match(sql, /AND requester = \$1/);
      assert.deepEqual(values, ['glorifier-internal-service']);
      assert.match(sql, /lease_expires_at <= statement_timestamp\(\)/);
      return { rows: [], rowCount: 0 };
    }
    return { rows: [] };
  });
  const store = new WorkerAutopilotMissionStore(binding, {
    requester: 'glorifier-internal-service',
    allowAll: false,
    source: 'internal-service',
  }, fake.factory as never);

  assert.equal(await store.claimNext('glorifier-cloudflare-autopilot', 60_000, '1900-01-01T00:00:00.000Z', []), null);
  await assert.rejects(() => store.claimNext('glorifier-cloudflare-autopilot', 60_000, '1900-01-01T00:00:00.000Z', ['']), /Invalid Worker/);
  assert.equal(fake.statements.length, 0);

  const claimed = await store.claimNext('glorifier-cloudflare-autopilot', 60_000, '1900-01-01T00:00:00.000Z');
  const recovered = await store.recoverExpired('2999-01-01T00:00:00.000Z');

  assert.equal(claimed?.requester, 'glorifier-internal-service');
  assert.equal(recovered, 0);
  const settings = fake.statements.find(statement => statement.sql.includes("set_config('glorifier.requester'"));
  assert.ok(settings);
  assert.deepEqual(settings.values, ['glorifier-internal-service', 'false']);
});

test('scoped Worker recovery quarantines expired leases but never falls back to broad listing or replay', async () => {
  const fake = fakeFactory((sql, values) => {
    if (sql.includes('WHERE status IN')) {
      assert.match(sql, /AND requester = \$1/);
      assert.deepEqual(values, ['glorifier-internal-service']);
      return { rows: [], rowCount: 1 };
    }
    assert.doesNotMatch(sql, /SELECT payload|ORDER BY updated_at/i);
    return { rows: [] };
  });
  const store = new WorkerAutopilotMissionStore(binding, {
    requester: 'glorifier-internal-service', allowAll: false, source: 'internal-service',
  }, fake.factory as never);
  assert.deepEqual(await recoverAutopilotMissionsWithSafeRetry(store, '2026-11-15T10:00:00.000Z',
    async () => { throw new Error('Worker must not perform automatic reconciliation lookup'); }),
    { quarantined: 1, requeued: 0 });
});

test('Worker Autopilot renews an active lease against the database clock', async () => {
  const fake = fakeFactory(() => ({ rows: [] }));
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid', allowAll: true }, fake.factory as never);
  await store.renewLease('mission-one', 'scheduler', 60_000, '2999-01-01T00:00:00.000Z');
  const renewal = fake.statements.find(statement => statement.sql.includes('AND lease_owner = $2'));
  assert.ok(renewal);
  assert.deepEqual(renewal.values, ['mission-one', 'scheduler', 60_000]);
  assert.match(renewal.sql, /lease_expires_at > clock_timestamp\(\)/);
  assert.match(renewal.sql, /lease_expires_at = statement_timestamp\(\) \+ /);
});

test('internal-service source rejects a non-service requester at construction', () => {
  assert.throws(() => new WorkerAutopilotMissionStore(binding, {
    requester: 'owner-uid', allowAll: false, source: 'internal-service',
  }, fakeFactory(() => ({ rows: [] })).factory as never), /Internal-service access must use the fixed requester partition/);
});
test('Worker Autopilot store rolls back a failed mission write and always closes its connection', async () => {
  const fake = fakeFactory((sql) => {
    if (sql.includes('INSERT INTO public.glorifier_autopilot_missions')) throw new Error('database write failed');
    return { rows: [] };
  });
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid' }, fake.factory as never);

  await assert.rejects(() => store.create(sampleMission() as never), /database write failed/);
  assert.equal(fake.statements.some(statement => statement.sql === 'ROLLBACK'), true);
  assert.equal(fake.connected, 1);
  assert.equal(fake.ended, 1);
});


const dispatcherReadiness = {
  table_name: 'glorifier_autopilot_missions',
  dispatcher_member: true, scoped_rls: true, can_select: true,
  can_update: true, can_read_grant: true, can_insert: false,
  can_destroy: false, can_access_grant_table: false,
};

test('dedicated dispatcher accepts column UPDATE without INSERT authority', async () => {
  const fake = fakeFactory(sql => ({ rows: sql.includes('to_regclass') ? [dispatcherReadiness] : [] }));
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'github:32674233' }, fake.factory as never);
  await store.initializeDispatcher();
  assert.match(fake.statements.map(x => x.sql).join('\n'), /has_column_privilege/);
  assert.equal(fake.statements.some(x => x.sql === 'BEGIN READ ONLY'), true);
  assert.equal(fake.ended, 1);
});

test('dispatcher readiness rejects missing or excessive privileges', async () => {
  for (const patch of [
    { dispatcher_member: false }, { scoped_rls: false }, { can_update: false },
    { can_read_grant: false }, { can_insert: true }, { can_destroy: true },
    { can_access_grant_table: true },
  ]) {
    const fake = fakeFactory(sql => ({ rows: sql.includes('to_regclass') ? [{ ...dispatcherReadiness, ...patch }] : [] }));
    const store = new WorkerAutopilotMissionStore(binding, { requester: 'github:32674233' }, fake.factory as never);
    await assert.rejects(() => store.initializeDispatcher(), /dispatcher privileges/i);
  }
});

test('dispatcher readiness rejects other requesters and allowAll', async () => {
  for (const access of [{ requester: 'other' }, { requester: 'github:32674233', allowAll: true }]) {
    const fake = fakeFactory(() => ({ rows: [] }));
    const store = new WorkerAutopilotMissionStore(binding, access, fake.factory as never);
    await assert.rejects(() => store.initializeDispatcher(), /fixed owner requester/i);
    assert.equal(fake.connected, 0);
  }
});

test('Worker Autopilot fenced save binds the claimed status and checks expiry in the UPDATE', async () => {
  const fake = fakeFactory(() => ({ rows: [] }));
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid' }, fake.factory as never);
  const owner = 'worker-claim';
  const expiresAt = '2026-11-15T10:10:00.000Z';
  assert.equal(await store.save(sampleMission({status: 'blocked'}) as never, 2, {
    owner, expiresAt, expectedStatus: 'planning',
  }), null);
  assert.equal(await store.save(sampleMission({status: 'blocked'}) as never, 2, { owner, expiresAt }), null);

  const updates = fake.statements.filter(statement => statement.sql.includes('SET status = $3'));
  assert.equal(updates.length, 2);
  for (const [i, expected] of ['planning', 'executing'].entries()) {
    const update = updates[i];
    assert.match(update.sql, /WHERE id = \$1 AND requester = \$9 AND version = \$2/);
    assert.match(update.sql, /status = \$12 AND lease_owner = \$10 AND lease_expires_at = \$11::timestamptz AND lease_expires_at > clock_timestamp\(\)/);
    assert.deepEqual(update.values?.slice(8), ['owner-uid', owner, expiresAt, expected]);
  }
});

test('an internal-service mission save requires explicit valid lease evidence before opening a connection', async () => {
  const fake = fakeFactory(() => ({ rows: [] }));
  const requester = 'glorifier-internal-service';
  const store = new WorkerAutopilotMissionStore(binding, {
    requester, allowAll: false, source: 'internal-service',
  }, fake.factory as never);
  const mission = sampleMission({ requester, status: 'blocked' }) as never;
  const lease = {owner: 'worker-claim', expiresAt: '2026-11-15T10:10:00.000Z', expectedStatus: 'planning' as const};
  for (const fence of [undefined, {...lease, expectedStatus: undefined}, {...lease, owner: ''}, {...lease, expiresAt: 'not a date'}]) {
    await assert.rejects(store.save(mission, 2, fence), /explicit claimed lease/);
  }
  assert.equal(fake.connected, 0);
  assert.equal(await store.save(mission, 2, lease), null);
  assert.equal(fake.connected, 1);
});

test('COORD-RESERVATION: distinguishes first insert from identical replay without a preflight read', async () => {
  const mission = sampleMission();
  let inserted = false;
  const fake = fakeFactory(sql => {
    if (sql.includes('INSERT INTO public.glorifier_autopilot_missions')) {
      if (inserted) return { rows: [] };
      inserted = true;
      return { rows: [{ payload: structuredClone(mission) }] };
    }
    if (sql.includes('SELECT payload FROM public.glorifier_autopilot_missions')) return { rows: [{ payload: structuredClone(mission) }] };
    return { rows: [] };
  });
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid' }, fake.factory);
  const outcomes = await Promise.all([
    store.createWithOutcome(mission as never), store.createWithOutcome(mission as never),
  ]);
  assert.deepEqual(outcomes.map(result => result.outcome).sort(), ['existing', 'inserted']);
  assert.ok(outcomes.every(result => result.mission.id === mission.id));
  const writes = fake.statements.filter(statement => statement.sql.includes('INSERT INTO'));
  assert.equal(writes.length, 2);
  assert.ok(writes.every(statement => statement.sql.includes('ON CONFLICT (requester, idempotency_key) DO NOTHING')));
  assert.equal(fake.statements.filter(statement => statement.sql.includes('SELECT payload FROM')).length, 1);
});

test('COORD-RESERVATION: binds the inserted and existing labels to their respective calls', async () => {
  const mission = sampleMission();
  let firstInsert = true;
  const fake = fakeFactory(sql => {
    if (sql.includes('INSERT INTO public.glorifier_autopilot_missions')) {
      const rows = firstInsert ? [{ payload: structuredClone(mission) }] : [];
      firstInsert = false;
      return { rows };
    }
    if (sql.includes('SELECT payload FROM')) return { rows: [{ payload: structuredClone(mission) }] };
    return { rows: [] };
  });
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid' }, fake.factory);
  assert.equal((await store.createWithOutcome(mission as never)).outcome, 'inserted');
  assert.equal((await store.createWithOutcome(mission as never)).outcome, 'existing');
});

test('COORD-RESERVATION: an ambiguous commit cannot return a first-insert outcome', async () => {
  const mission = sampleMission();
  const fake = fakeFactory(sql => {
    if (sql.includes('INSERT INTO')) return { rows: [{ payload: mission }] };
    if (sql === 'COMMIT') throw new Error('connection lost during commit');
    return { rows: [] };
  });
  const store = new WorkerAutopilotMissionStore(binding, { requester: 'owner-uid' }, fake.factory);
  await assert.rejects(store.createWithOutcome(mission as never), /connection lost during commit/);
  assert.ok(fake.statements.some(statement => statement.sql === 'ROLLBACK'));
});

test('Worker restricted claims bind IDs inside the locked candidate and retain requester scope', async () => {
  for (const allowAll of [false, true]) {
    const wanted = sampleMission({ requester: 'glorifier-internal-service', status: 'planning' });
    const fake = fakeFactory((sql, values) => {
      if (sql.includes('WITH candidate AS')) {
        const parameter = allowAll ? 3 : 4;
        assert.ok(sql.indexOf('AND id = ANY($' + parameter + '::text[])') < sql.indexOf('FOR UPDATE SKIP LOCKED'));
        assert.match(sql, new RegExp('AND id = ANY\\(\\$' + parameter + '::text\\[\\]\\)'));
        assert.deepEqual(values?.[parameter - 1], [wanted.id]);
        if (!allowAll) assert.match(sql, /AND requester = \$3/);
        return { rows: [{ payload: wanted }] };
      }
      return { rows: [] };
    });
    const store = new WorkerAutopilotMissionStore(binding, {
      requester: allowAll ? 'owner-uid' : 'glorifier-internal-service', allowAll, source: allowAll ? 'owner' : 'internal-service',
    }, fake.factory as never);
    const claimed = await store.claimNext('scheduler', 60_000, '2026-11-15T10:00:00.000Z', [wanted.id]);
    assert.equal(claimed?.id, wanted.id);
  }
});
