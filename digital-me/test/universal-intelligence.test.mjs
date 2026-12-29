import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { GLORIFIER_ARCHITECTURE_MODEL } from '../../src/lib/governance/glorifier-architecture.ts';

const cli = fileURLToPath(new URL('../src/universal-intelligence.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath,['--experimental-transform-types',cli,...args],{encoding:'utf8',env:{},timeout:15000,maxBuffer:256*1024});
const execute = () => {const child=run();assert.equal(child.status,0,child.stderr);return JSON.parse(child.stdout);};

test('canonical architecture binds multidisciplinary reference without authority', () => {
  const policy = GLORIFIER_ARCHITECTURE_MODEL.computation.multidisciplinary;
  assert.equal(policy.referenceRegistry,'digital-me/src/universal-intelligence.mjs');
  assert.equal(policy.independentReviewRequired,true);
  for (const name of ['unattendedExecutionAuthorized','persistenceAuthorized','paidExecutionAuthorized']) assert.equal(policy[name],false);
});

test('fixed reference mission exercises nine integration seams and reports only offline evidence', () => {
  const report=execute();
  assert.equal(report.totalReferenceChecks,9);
  assert.equal(report.referenceChecksPassed,9);
  assert.equal(new Set(report.domains.map(x=>x.id)).size,9);
  assert.equal(report.domains.filter(x=>x.priority==='P0').length,5);
  assert.equal(report.domains.filter(x=>x.priority==='P1').length,4);
  assert.ok(report.coverage.referenceCount >= 52);
  assert.equal(report.coverage.catalogCategories,12);
  assert.equal(report.coverage.liveAcquired,0);
  for (const row of report.domains) {
    assert.equal(row.evidenceClassification,'OFFLINE_TEST_PASSED');
    assert.equal(row.outputSha256,createHash('sha256').update(JSON.stringify(row.result)).digest('hex'));
    assert.equal(row.executionAuthorized,false);
    assert.equal(row.independentlyVerified,false);
    assert.equal(row.liveVerified,false);
    assert.equal(row.externalSpendUsd,0);
    assert.ok(row.methods.length>0 && row.sourceRefs.length>0 && row.remaining.length>0);
  }
  assert.equal(report.independentlyVerified,false);
  assert.equal(report.executionAuthorized,false);
  assert.equal(report.persistenceAuthorized,false);
  assert.equal(report.publicationAuthorized,false);
  assert.equal(report.providerCalls,0);
  assert.equal(report.externalSpendUsd,0);
  assert.equal(report.reportSha256,createHash('sha256').update(JSON.stringify(report.domains)).digest('hex'));
});

test('cross-domain review, mathematical checks, recall correction and uncertainty are substantive', () => {
  const byId=id=>report.domains.find(x=>x.id===id).result;
  const report=execute();
  assert.ok(byId('science').conflictPreserved);
  assert.deepEqual(byId('science').reviewRejected,[{id:'thermal-reference',reason:'review-not-independent'}]);
  assert.ok(byId('mathematics').absoluteThermalErrorKelvin < .11);
  assert.ok(byId('mathematics').maxProbabilityError < 1e-12);
  assert.equal(byId('quantum').hardwareExecuted,false);
  assert.equal(byId('data').recordRevisions,2);
  assert.equal(byId('data').staleResults,0);
  assert.equal(byId('data').foreignScopeDenied,true);
  assert.match(byId('data').bundleSha256,/^[a-f0-9]{64}$/);
  assert.equal(byId('neural-ai').agreement.verified,false);
  assert.equal(byId('neural-ai').insufficient.agreementRatio,null);
  assert.deepEqual(byId('neuroscience').spikeIndices,[1,5]);
});

test('reference recipe is reproducible and rejects arbitrary parameters', () => {
  assert.deepEqual(execute(),execute());
  const denied=run('--allow-paid');
  assert.notEqual(denied.status,0);
  assert.equal(denied.stdout,'');
  assert.match(denied.stderr,/fixed reference accepts no external arguments/);
});
