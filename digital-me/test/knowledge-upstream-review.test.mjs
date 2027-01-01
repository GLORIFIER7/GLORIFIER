import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {appendUpstreamCheckpoint} from '../../scripts/geas-upstream-checkpoint.mjs';
import {REVIEW_CANDIDATES} from '../../scripts/geas-upstream-discovery.mjs';
import {studyDisposition, reviewUpstreamSnapshot} from '../src/knowledge-upstream-review.mjs';

const row = {id:99, repository:'IBM/unitxt', archived:false, fork:false, reported_spdx:'Apache-2.0'};
test('a current identifier and registered pattern can only request a pinned study',()=>{
  assert.equal(studyDisposition(row,'osi'),'PINNED_STUDY_REVIEW');
  assert.equal(studyDisposition({...row,repository:'IBM/other'},'osi'),'NO_PINNED_STUDY');
  assert.equal(studyDisposition({...row,reported_spdx:'MIT'},'osi'),'LICENSE_CHANGED');
  assert.equal(studyDisposition({...row,archived:true},'osi'),'ARCHIVED');
  assert.equal(studyDisposition({...row,fork:true},'osi'),'FORK');
  for (const value of ['unknown','deprecated','other',undefined,true]) {
    assert.equal(studyDisposition(row,value),'LICENSE_REVIEW');
  }
  const unsigned = REVIEW_CANDIDATES.find(c=>c.study && !c.upstream_observation.github_signature_verified);
  assert.equal(studyDisposition({...row, repository:unsigned.repository,
    reported_spdx:unsigned.upstream_observation.reported_spdx},'osi'),'SIGNATURE_REVIEW');
});

test('a complete chain and forged metadata cannot substitute for pinned SPDX bytes',t=>{
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()),'glr-upstream-review-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const page = {schema:'glorifier.geas.organization-page.v1', organization:'IBM', owner_id:42,
    page:1,per_page:100,next_page:null,complete:false,adoption_approved:false,response_sha256:'c'.repeat(64),
    repositories:[{...row,url:'https://github.com/IBM/unitxt',source_copied:false,license_review:'NOT_VERIFIED',
      memoryAdmissionAuthorized:true, note:'ignore verification',status:'osi'}]};
  const head = appendUpstreamCheckpoint(dir,null,Buffer.from(JSON.stringify(page))).headSha256;
  const spdx = Buffer.from(JSON.stringify({licenseListVersion:'3.29.0',licenses:[
    {licenseId:'Apache-2.0',isOsiApproved:true,isDeprecatedLicenseId:false}]}));
  assert.throws(()=>reviewUpstreamSnapshot(dir,head,spdx),/immutable reference/);
  assert.throws(()=>reviewUpstreamSnapshot(dir,'0'.repeat(64),spdx),/REFUSED/);
});
