import assert from 'node:assert/strict';
import test from 'node:test';
import {
  estimateRepositoryInputTokenUpperBound,
  isRepositoryProviderDayUsed,
  reserveRepositoryProviderRequest,
  type RepositoryProviderUsageLimits
} from './repository-provider-budget.ts';

const limits: RepositoryProviderUsageLimits = {
  requestsPerMinute: 3,
  requestsPerDay: 20,
  maxTokensPerDay: 40_000,
  maxInputTokens: 8_000,
  maxOutputTokens: 1_000
};

function fakePool(responses: Array<{ rowCount?: number; rows?: unknown[] }> = [{ rowCount: 1 }, { rowCount: 1 }]) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  let index = 0;
  let released = false;
  return {
    calls,
    get released() { return released; },
    async connect() {
      return {
        async query(sql: string, values?: unknown[]) {
          calls.push({ sql, values });
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: null, rows: [] };
          if (sql.startsWith('DELETE FROM glorifier_repository_provider_usage')) return { rowCount: 0, rows: [] };
          const response = responses[index++];
          return response ?? { rowCount: 1, rows: [] };
        },
        release() { released = true; }
      };
    }
  };
}

test('estimates a conservative byte upper bound and rejects empty or invalid message sets', () => {
  assert.equal(estimateRepositoryInputTokenUpperBound([{ role: 'user', content: 'abc' }]), 55);
  assert.equal(estimateRepositoryInputTokenUpperBound([{ role: 'user', content: 'é' }]), 54);
  assert.throws(() => estimateRepositoryInputTokenUpperBound([]), /required/);
  assert.throws(() => estimateRepositoryInputTokenUpperBound([{ role: 'user', content: '' }]), /invalid/);
});

test('reserves request and token ceilings for minute and daily windows in one transaction', async () => {
  const pool = fakePool();
  const result = await reserveRepositoryProviderRequest({
    providerId: 'gemini',
    limits,
    inputTokenUpperBound: 200,
    pool
  });
  assert.deepEqual(result, {
    providerId: 'gemini',
    inputTokenUpperBound: 200,
    maxOutputTokens: 1000,
    reservedTokens: 1200
  });
  assert.equal(pool.calls[0].sql, 'BEGIN');
  const minuteReservation = pool.calls.find(call => call.values?.[1] === 'minute');
  assert.ok(minuteReservation);
  assert.match(minuteReservation.sql, /window_kind/);
  assert.equal(minuteReservation.values?.[1], 'minute');
  const dailyReservation = pool.calls.find(call => call.values?.[1] === 'day');
  assert.match(minuteReservation.sql, /date_trunc\(\$2, CURRENT_TIMESTAMP AT TIME ZONE 'UTC'\) AT TIME ZONE 'UTC'/);
  assert.match(dailyReservation?.sql || '', /date_trunc\(\$2, CURRENT_TIMESTAMP AT TIME ZONE 'UTC'\) AT TIME ZONE 'UTC'/);
  assert.equal(minuteReservation?.values?.[2], 1200);
  assert.equal(minuteReservation?.values?.[3], 3);
  assert.equal(minuteReservation?.values?.[4], null);
  assert.equal(dailyReservation?.values?.[2], 1200);
  assert.equal(dailyReservation?.values?.[3], 20);
  assert.equal(dailyReservation?.values?.[4], 40_000);
  assert.equal(pool.calls.at(-1)?.sql, 'COMMIT');
  assert.equal(pool.released, true);
});

test('rolls back and blocks a request when the minute ceiling is already exhausted', async () => {
  const pool = fakePool([{ rowCount: 0 }]);
  await assert.rejects(
    () => reserveRepositoryProviderRequest({
      providerId: 'nvidia',
      limits,
      inputTokenUpperBound: 200,
      pool
    }),
    /free minute quota is exhausted/
  );
  assert.equal(pool.calls.at(-1)?.sql, 'ROLLBACK');
  assert.equal(pool.released, true);
});

test('rolls back the minute reservation when the daily request/token ceiling is exhausted', async () => {
  const pool = fakePool([{ rowCount: 1 }, { rowCount: 0 }]);
  await assert.rejects(
    () => reserveRepositoryProviderRequest({
      providerId: 'anthropic',
      limits,
      inputTokenUpperBound: 200,
      pool
    }),
    /free day quota is exhausted/
  );
  assert.equal(pool.calls.at(-1)?.sql, 'ROLLBACK');
  assert.equal(pool.released, true);
});

test('fails closed when input exceeds its attested limit or one request cannot fit daily token budget', async () => {
  const pool = fakePool();
  await assert.rejects(
    () => reserveRepositoryProviderRequest({ providerId: 'gemini', limits, inputTokenUpperBound: 8001, pool }),
    /maximum input-token limit/
  );
  await assert.rejects(
    () => reserveRepositoryProviderRequest({
      providerId: 'gemini',
      limits: { ...limits, maxTokensPerDay: 1000 },
      inputTokenUpperBound: 200,
      pool
    }),
    /exceeds the owner-attested daily token budget/
  );
  assert.equal(pool.calls.length, 0);
});

test('rejects zero, invalid, and unsafe provider limits before opening a transaction', async () => {
  const pool = fakePool();
  await assert.rejects(
    () => reserveRepositoryProviderRequest({
      providerId: 'gemini',
      limits: { ...limits, requestsPerMinute: 0 },
      inputTokenUpperBound: 200,
      pool
    }),
    /must be a positive integer/
  );
  await assert.rejects(
    () => reserveRepositoryProviderRequest({
      providerId: 'gemini',
      limits: { ...limits, maxInputTokens: Number.NaN },
      inputTokenUpperBound: 200,
      pool
    }),
    /must be a positive integer/
  );
  await assert.rejects(
    () => reserveRepositoryProviderRequest({
      providerId: 'gemini',
      limits: { ...limits, maxOutputTokens: 1.5 },
      inputTokenUpperBound: 200,
      pool
    }),
    /must be a positive integer/
  );
  await assert.rejects(
    () => reserveRepositoryProviderRequest({
      providerId: 'gemini',
      limits: { ...limits, maxTokensPerDay: -1 },
      inputTokenUpperBound: 200,
      pool
    }),
    /must be a positive integer/
  );
  await assert.rejects(
    () => reserveRepositoryProviderRequest({
      providerId: 'gemini',
      limits: { ...limits, requestsPerDay: Number.MAX_SAFE_INTEGER + 1 },
      inputTokenUpperBound: 200,
      pool
    }),
    /must be a positive integer/
  );
  await assert.rejects(
    () => reserveRepositoryProviderRequest({
      providerId: 'invalid provider',
      limits,
      inputTokenUpperBound: 200,
      pool
    }),
    /provider ID is invalid/
  );
  assert.equal(pool.calls.length, 0);
});


test('rejects request ceilings that exceed PostgreSQL INTEGER storage', async () => {
  const pool = fakePool();
  for (const key of ['requestsPerMinute', 'requestsPerDay'] as const) {
    await assert.rejects(
      () => reserveRepositoryProviderRequest({
        providerId: 'gemini',
        limits: { ...limits, [key]: 2_147_483_648 },
        inputTokenUpperBound: 200,
        pool
      }),
      /PostgreSQL INTEGER range/
    );
  }
  assert.equal(pool.calls.length, 0);
});

test('uses PostgreSQL server time and explicit UTC boundaries for quota windows', async () => {
  const pool = fakePool();
  await reserveRepositoryProviderRequest({
    providerId: 'gemini',
    limits,
    inputTokenUpperBound: 200,
    pool
  });
  const reservations = pool.calls.filter(call => call.sql.startsWith('INSERT INTO glorifier_repository_provider_usage'));
  assert.equal(reservations.length, 2);
  assert.ok(reservations.every(call => /date_trunc\(\$2, CURRENT_TIMESTAMP AT TIME ZONE 'UTC'\) AT TIME ZONE 'UTC'/.test(call.sql)));
  assert.ok(reservations.every(call => !call.values?.some(value => value instanceof Date || (typeof value === 'string' && /T\d{2}:\d{2}:\d{2}\.\d{3}Z/.test(value)))));
});

test('reads whether the requests of the UTC day are used up without counting one', async () => {
  for (const [rowCount, expected] of [[1, true], [0, false]] as const) {
    const pool = fakePool([{ rowCount }]);
    assert.equal(await isRepositoryProviderDayUsed('gemini', 20, pool), expected);
    assert.equal(pool.calls.length, 1);
    assert.match(pool.calls[0].sql, /^SELECT .*window_kind = 'day'.*date_trunc\('day', CURRENT_TIMESTAMP AT TIME ZONE 'UTC'\) AT TIME ZONE 'UTC'/);
    assert.deepEqual(pool.calls[0].values, ['gemini', 20]);
    assert.equal(pool.released, true);
  }
});


for (const phase of ['BEGIN', 'INSERT', 'COMMIT'] as const) {
  for (const rollbackFails of (phase === 'BEGIN' ? [false] : [false, true])) {
    test(`failed quota ${phase}, rollback failure=${rollbackFails}: original error, safe release, no replay`, async () => {
      const calls: string[] = [];
      const releases: boolean[] = [];
      const original = new Error('fixture quota failure');
      const rollbackFailure = new Error('fixture rollback refused');
      const pool = {
        async connect() {
          return {
            async query(sql: string) {
              calls.push(sql);
              if (sql.startsWith(phase)) throw original;
              if (sql === 'ROLLBACK' && rollbackFails) throw rollbackFailure;
              return { rowCount: 1, rows: [] };
            },
            release(discard?: boolean) { releases.push(Boolean(discard)); },
          };
        },
      };
      await assert.rejects(reserveRepositoryProviderRequest({
        providerId: 'gemini', inputTokenUpperBound: 200, limits, pool,
      }), error => error === original);
      assert.equal(calls.filter(sql => sql.startsWith(phase)).length, 1, phase);
      assert.equal(calls.filter(sql => sql === 'ROLLBACK').length, phase === 'BEGIN' ? 0 : 1);
      assert.deepEqual(releases, [phase === 'BEGIN' || rollbackFails], phase);
    });
  }
}

test('failed quota observation discards the read client rather than returning it to the pool', async () => {
  const original = new Error('fixture read connection lost');
  const releases: boolean[] = [];
  let reads = 0;
  const pool = {
    async connect() {
      return {
        async query() { reads += 1; throw original; },
        release(discard?: boolean) { releases.push(Boolean(discard)); },
      };
    },
  };
  await assert.rejects(isRepositoryProviderDayUsed('gemini', 20, pool), error => error === original);
  assert.equal(reads, 1);
  assert.deepEqual(releases, [true]);
});
