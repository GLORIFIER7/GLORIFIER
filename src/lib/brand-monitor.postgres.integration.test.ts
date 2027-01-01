import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { getPostgresPool } from './db/postgres';
import { addBrandTerm, BrandTermConflict, classifyBrandMatch, initializeBrandMonitorTables, recordBrandObservation, isBrandObservationTimestamp } from './brand-monitor';
// CI runs this suite on PostgreSQL 18, the version of the production database. The restore tests
// come along because its runner has a matching pg_dump for this version only.
import './database-restore.postgres.integration.test.ts';
import './integration-control-plane.postgres.integration.test.ts';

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
test('brand setup refuses a default ID already bound to a different term', async () => {
  const db = getPostgresPool();
  await db.query("UPDATE brand_terms SET term='Unexpected' WHERE id='glorifier'");
  try {
    await assert.rejects(initializeBrandMonitorTables(), /Default brand term ID conflict/);
    assert.equal((await db.query("SELECT term FROM brand_terms WHERE id='glorifier'")).rows[0].term, 'Unexpected');
  } finally {
    await db.query("UPDATE brand_terms SET term='GLORIFIER' WHERE id='glorifier'");
  }
  await initializeBrandMonitorTables();
});

test('the registry refuses unscannable phrases and IDs before storage', async () => {
  const db = getPostgresPool();
  const terms = async () => (await db.query('SELECT id, term FROM brand_terms ORDER BY id')).rows;
  const before = await terms();
  for (const term of ['a"b', 'a\\b', 'a\tb', 'a\u007fb', '\ud800', ' ', 'x'.repeat(4097)]) {
    await assert.rejects(addBrandTerm({ term }), /Invalid brand term/);
  }
  for (const id of [' ', 'x'.repeat(129)]) {
    await assert.rejects(addBrandTerm({ id, term: 'good' }), /Invalid brand term/);
  }
  assert.deepEqual(await terms(), before);
  assert.equal((await addBrandTerm({ term: '  Mémoire 🚀  ' })).term, 'Mémoire 🚀');
});

test('duplicate term or ID produces a typed conflict without replacing stored evidence', async () => {
  const db = getPostgresPool();
  const terms = async () => (await db.query('SELECT id, term FROM brand_terms ORDER BY id')).rows;
  const before = await terms();
  await assert.rejects(addBrandTerm({ id: 'glorifier', term: 'Different Phrase' }), BrandTermConflict);
  await assert.rejects(addBrandTerm({ id: 'different-id', term: ' GLORIFIER ' }), BrandTermConflict);
  await assert.rejects(addBrandTerm({ id: 'glorifier', term: 'GLORIFIER' }), BrandTermConflict);
  assert.deepEqual(await terms(), before);
  // The conflict rolls back and releases its DB client without poisoning the pool.
  const added = await addBrandTerm({ id: 'post-conflict', term: 'Post Conflict Phrase' });
  assert.equal(added.id, 'post-conflict');
});

test('concurrent term additions cannot exceed the public scan bound', async () => {
  const db = getPostgresPool();
  await db.query("INSERT INTO brand_terms(id, term, term_type) SELECT 'limit-'||n, 'phrase-'||n, 'phrase' FROM generate_series(1, 49 - (SELECT count(*) FROM brand_terms WHERE status='monitored')) n");
  const results = await Promise.allSettled(['first', 'second'].map(term => addBrandTerm({ term })));
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  const refused = results.find(x => x.status === 'rejected');
  assert.match(refused?.reason?.message, /term limit/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM brand_terms WHERE status='monitored'")).rows[0].n, 50);
});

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

async function seedLegacy(input: Omit<ReturnType<typeof fixture>, 'classification'> & {classification: 'possible_confusion_or_infringement'|'needs_review'}, reviewStatus: 'new'|'dismissed' = 'new') {
  const id = 'legacy-fixture-' + randomUUID();
  await getPostgresPool().query(`INSERT INTO brand_observations
    (id,term_id,source_type,source_url,source_name,observed_at,matched_text,context,classification,confidence,evidence_hash,review_status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'historical-fixture',$11)`,
    [id,input.termId,input.sourceType,input.sourceUrl,input.sourceName,input.observedAt,input.matchedText,input.context,input.classification,input.confidence,reviewStatus]);
  return id;
}
test('concurrent replay repairs an unreviewed legacy missing alert once without replacing historical evidence', async () => {
  const input = fixture();
  const legacyId = await seedLegacy(input);
  await seedLegacy(input); // historical duplicate retained, not duplicated into alerts
  const results = await Promise.all(Array.from({length:8}, () => recordBrandObservation({...input, classification:'needs_review'})));
  assert.deepEqual(results,Array(8).fill(null));
  assert.deepEqual(await counts(input.sourceUrl),{observations:2,alerts:1});
  const original = await getPostgresPool().query('SELECT classification,evidence_hash FROM brand_observations WHERE id=$1',[legacyId]);
  assert.deepEqual(original.rows[0],{classification:'possible_confusion_or_infringement',evidence_hash:'historical-fixture'});
  await getPostgresPool().query("UPDATE brand_alerts SET acknowledged_at=NOW() WHERE observation_id IN (SELECT id FROM brand_observations WHERE source_url=$1)",[input.sourceUrl]);
  assert.equal(await recordBrandObservation(input),null);
  assert.deepEqual(await counts(input.sourceUrl),{observations:2,alerts:1});
});
test('legacy repair respects dismissed review and does not act on an incoming escalation assertion', async () => {
  const dismissed = fixture();
  await seedLegacy(dismissed,'dismissed');
  assert.equal(await recordBrandObservation(dismissed),null);
  assert.deepEqual(await counts(dismissed.sourceUrl),{observations:1,alerts:0});
  const unrelated = fixture();
  await seedLegacy({...unrelated,classification:'needs_review'});
  assert.equal(await recordBrandObservation(unrelated),null);
  assert.deepEqual(await counts(unrelated.sourceUrl),{observations:1,alerts:0});
});
test('legacy alert constraint failure preserves the observation and retry repairs exactly once', async () => {
  const input = fixture();
  await seedLegacy(input);
  const db=getPostgresPool();
  await db.query("ALTER TABLE brand_alerts ADD CONSTRAINT fixture_legacy_rejection CHECK (severity <> 'high') NOT VALID");
  try {
    await assert.rejects(recordBrandObservation(input),{code:'23514'});
    assert.deepEqual(await counts(input.sourceUrl),{observations:1,alerts:0});
  } finally { await db.query('ALTER TABLE brand_alerts DROP CONSTRAINT fixture_legacy_rejection'); }
  assert.equal(await recordBrandObservation(input),null);
  assert.deepEqual(await counts(input.sourceUrl),{observations:1,alerts:1});
});

test('brand observation timestamp requires a bounded, PostgreSQL-compatible RFC 3339 date/time and known offset', async () => {
  for (const value of ['2024-02-29T23:59:59Z', '2024-02-29t12:00:00z', '2024-02-29T12:00:00.123456+05:30', '2000-02-29T00:00:00-08:00', '2024-01-01T00:00:00+15:59']) {
    assert.equal(isBrandObservationTimestamp(value), true, value);
  }
  for (const value of [null, undefined, 0, '2024-01-01', '2024-01-01 00:00:00Z', '2024-01-01T00:00:00',
    '2023-02-29T00:00:00Z', '1900-02-29T00:00:00Z', '2024-04-31T00:00:00Z', '0000-01-01T00:00:00Z',
    '2024-00-01T00:00:00Z', '2024-01-00T00:00:00Z', '2024-01-01T24:00:00Z', '2024-01-01T00:60:00Z',
    '2024-01-01T00:00:60Z', '2024-01-01T00:00:00-00:00', '2024-01-01T00:00:00+16:00',
    '2024-01-01T00:00:00+01:60', '2024-01-01T00:00:00.1234567Z', '2024-01-01T00:00:00Z\n']) {
    assert.equal(isBrandObservationTimestamp(value),false,String(value));
  }
  const input=fixture();
  await assert.rejects(recordBrandObservation({...input, observedAt:'2023-02-29T00:00:00Z'}), /Invalid brand observation timestamp/);
  assert.deepEqual(await counts(input.sourceUrl),{observations:0,alerts:0});
});
