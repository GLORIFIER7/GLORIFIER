import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { getPostgresPool } from './db/postgres';
import { classifyBrandMatch, initializeBrandMonitorTables, recordBrandObservation } from './brand-monitor';

const schema = 'brand_test_' + randomUUID().replaceAll('-', '');
let admin: Pool | undefined;
let created = false;
let configured = false;
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalNodeEnv = process.env.NODE_ENV;

before(async () => {
  const connectionString = process.env.BRAND_MONITOR_TEST_DATABASE_URL;
  assert.ok(connectionString && connectionString !== originalDatabaseUrl, 'A separate BRAND_MONITOR_TEST_DATABASE_URL is required.');
  const url = new URL(connectionString);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol)
    && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)
    && url.pathname === '/glorifier_test' && !url.search && !url.hash,
    'Brand tests require the isolated loopback glorifier_test database.');
  admin = new Pool({connectionString});
  await admin.query(`CREATE SCHEMA "${schema}"`);
  created = true;
  url.searchParams.set('options', '-c search_path=' + schema);
  process.env.DATABASE_URL = url.toString();
  process.env.NODE_ENV = 'test';
  configured = true;
  assert.equal((await getPostgresPool().query('SELECT current_schema() AS name')).rows[0].name, schema);
  await initializeBrandMonitorTables();
});
after(async () => {
  try { if (configured) await getPostgresPool().end(); }
  finally {
    try { if (created) await admin?.query(`DROP SCHEMA "${schema}" CASCADE`); }
    finally {
      await admin?.end();
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  }
});

function fixture() {
  return {
    termId:'glorifier', sourceType:'fixture', sourceUrl:'https://example.invalid/' + randomUUID(),
    sourceName:'fixture', observedAt:new Date().toISOString(), matchedText:'GLORIFIER', context:'fixture',
    classification:'possible_confusion_or_infringement' as const, confidence:0.7,
  };
}
async function counts(url: string) {
  const r = await getPostgresPool().query(`SELECT (SELECT count(*)::int FROM brand_observations WHERE source_url=$1) AS observations,
    (SELECT count(*)::int FROM brand_alerts a JOIN brand_observations o ON o.id=a.observation_id WHERE o.source_url=$1) AS alerts`, [url]);
  return r.rows[0];
}
test('concurrent duplicate finding commits exactly one observation and one alert', async () => {
  const input=fixture();
  const results=await Promise.all(Array.from({length:8}, () => recordBrandObservation(input)));
  assert.equal(results.filter(Boolean).length,1);
  assert.deepEqual(await counts(input.sourceUrl),{observations:1,alerts:1});
  const later={...input, observedAt:new Date(Date.now()+1000).toISOString(), context:'changed context'};
  assert.equal(await recordBrandObservation(later),null);
  assert.deepEqual(await counts(input.sourceUrl),{observations:1,alerts:1});
});
test('failed alert insertion rolls back observation and allows exact retry', async () => {
  const input=fixture();
  const db=getPostgresPool();
  await db.query("ALTER TABLE brand_alerts ADD CONSTRAINT fixture_rejection CHECK (severity <> 'high') NOT VALID");
  try {
    await assert.rejects(recordBrandObservation(input), {code:'23514'});
    assert.deepEqual(await counts(input.sourceUrl),{observations:0,alerts:0});
  } finally { await db.query('ALTER TABLE brand_alerts DROP CONSTRAINT fixture_rejection'); }
  assert.ok(await recordBrandObservation(input));
  assert.deepEqual(await counts(input.sourceUrl),{observations:1,alerts:1});
});
test('different identity tuples independently store evidence and non-alert classification does not emit alert', async () => {
  const input={...fixture(), classification:'needs_review' as const};
  assert.ok(await recordBrandObservation(input));
  assert.ok(await recordBrandObservation({...input, matchedText:'GLORIFIER AI'}));
  assert.deepEqual(await counts(input.sourceUrl),{observations:2,alerts:0});
});
test('untrusted public claims of being official never establish ownership', () => {
  assert.equal(classifyBrandMatch('GLORIFIER','Official GLORIFIER partner','https://example.invalid/'),'needs_review');
  assert.equal(classifyBrandMatch('GLORIFIER','GLORIFIER','https://example.invalid/'),'needs_review');
});
