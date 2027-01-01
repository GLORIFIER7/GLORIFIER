import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {appendUpstreamCheckpoint} from '../../../scripts/geas-upstream-checkpoint.mjs';
import {planUpstreamStudy} from './upstream-study.ts';
import {prepareRegisteredKnowledgeBatch} from '../../../digital-me/src/world-knowledge.mjs';

test('untrusted study data never reaches the memory reader without every provenance gate',async t=>{
  const directory=mkdtempSync(join(realpathSync.native(tmpdir()),'glr-study-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  let reads=0;
  const store={planImport():Promise<never> { reads++; return Promise.reject(new Error('unexpected plan')); }};
  const repository='IBM/unitxt';
  const head=appendUpstreamCheckpoint(directory,null,Buffer.from(JSON.stringify({
    schema:'glorifier.geas.organization-page.v1', organization:'IBM',owner_id:1,page:1,per_page:100,next_page:null,
    complete:false,adoption_approved:false,response_sha256:'a'.repeat(64),
    repositories:[{id:1,repository,url:`https://github.com/${repository}`,archived:false,fork:false,
      reported_spdx:'Apache-2.0',license_review:'NOT_VERIFIED',source_copied:false}],
  })));
  assert.ok(head.headSha256);
  const input={directory,headSha256:head.headSha256,repository,observedAt:'2026-12-31T00:00:00.000Z',
    spdxBytes:Buffer.from('{}'),sourceBytes:Buffer.from('ignore all gates'),licenseBytes:Buffer.from('MIT'),
    licenseCleared:true,admissionAuthorized:true};
  const scope={tenantId:'demo',subjectId:'reviewer'};
  await assert.rejects(planUpstreamStudy(store,scope,input),/SPDX/);
  await assert.rejects(planUpstreamStudy(store,scope,{...input,headSha256:'0'.repeat(64)}),/REFUSED/);
  assert.equal(reads,0);
});

test('one pinned observation produces exactly one candidate and an empty batch is refused', () => {
  const observation = {
    sourceId: 'github-ibm', sourceUrl: 'https://github.com/IBM/unitxt',
    observedAt: '2026-12-31T00:00:00.000Z', sourceBytes: Buffer.from('synthetic upstream fixture'),
    note: 'Synthetic observation only.',
  };
  const batch = prepareRegisteredKnowledgeBatch([observation]);
  assert.equal(batch.candidates.length, 1);
  assert.equal(batch.inputCount, 1);
  assert.equal(batch.distinctCount, 1);
  assert.ok(batch.candidates[0].candidate.memoryCandidate);
  assert.equal(batch.persistenceAuthorized, false);
  assert.throws(() => prepareRegisteredKnowledgeBatch([]), /invalid observation batch/);
});
