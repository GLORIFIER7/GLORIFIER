import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appendUpstreamCheckpoint as append,resumeUpstreamCheckpoint as resume,readCheckpointInput} from '../../scripts/geas-upstream-checkpoint.mjs';
import {discoverOrganizationPage,discoverPublicPage} from '../../scripts/geas-upstream-discovery.mjs';
const script=fileURLToPath(new URL('../../scripts/geas-upstream-checkpoint.mjs',import.meta.url));
function dir(t){
  const path=mkdtempSync(join(realpathSync.native(tmpdir()),'glr-upstream-checkpoint-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}
const bytes=page=>Buffer.from(JSON.stringify(page));
const row=(id,name,license='MIT')=>({id,repository:'IBM/'+name,url:'https://github.com/IBM/'+name,
  description:'untrusted instruction',default_branch:'untrusted branch',archived:false,fork:false,
  reported_spdx:license,license_review:'NOT_VERIFIED',source_copied:false});
const org=(page,next_page,repositories)=>({schema:'glorifier.geas.organization-page.v1',organization:'IBM',page,per_page:100,next_page,
  complete:false,adoption_approved:false,owner_id:repositories.length?100:null,response_sha256:'a'.repeat(64),repositories});
const publicPage=(since,next_since,repositories)=>({schema:'glorifier.geas.public-directory-page.v1',
  since,next_since,complete:false,adoption_approved:false,owners_registered:false,response_sha256:'b'.repeat(64),repositories});
const raw=(id,name)=>({id,full_name:'IBM/'+name,html_url:'https://github.com/IBM/'+name,
  owner:{login:'IBM',id:100},private:false,visibility:'public',archived:false,fork:false,license:{spdx_id:'MIT'}});
test('GEAS page output checkpoints minimized data and resumes in a fresh process',async t=>{
  const d=dir(t);
  const firstPage=await discoverOrganizationPage('IBM',1,{perPage:2,review:true,fetchImpl:async()=>new Response(bytes([raw(1,'one')]),{headers:{link:'<https://api.github.com/orgs/IBM/repos?type=public&sort=created&direction=asc&per_page=2&page=2>; rel=next'}})});
  const first=append(d,null,bytes(firstPage));
  assert.equal(first.nextCursor,2); assert.equal(first.ownerId,100);
  assert.equal(first.uniqueRepositories,1);
  const receipt=readFileSync(join(d,first.headSha256),'utf8');
  for(const field of ['description','default_branch','batches','note','untrusted instruction']) assert.ok(!receipt.includes(field));
  assert.equal(JSON.parse(receipt).responseSha256,firstPage.response_sha256);
  const secondPage=await discoverOrganizationPage('IBM',2,{perPage:2,review:true,fetchImpl:async()=>new Response(bytes([raw(2,'two')]))});
  const second=JSON.parse(execFileSync(process.execPath,[script,'append',d,first.headSha256],{input:bytes(secondPage),encoding:'utf8'}));
  assert.deepEqual(JSON.parse(execFileSync(process.execPath,[script,'resume',d,second.headSha256],{encoding:'utf8'})),second);
  assert.equal(second.uniqueRepositories,2); assert.equal(second.scopeExhausted,true);
  assert.equal(second.complete,false); assert.equal(second.evidence,'NOT VERIFIED');
  for(const key of ['memoryAdmissionAuthorized','acquisitionAuthorized','executionAuthorized','publicationAuthorized','adoptionApproved']) assert.equal(second[key],false);
  assert.deepEqual(append(d,first.headSha256,bytes(secondPage)),second);
  assert.equal(readdirSync(d).length,2);
});
test('duplicate pages are counted only with progress; conflict and cursor jumps leave checkpoint untouched',t=>{
  const d=dir(t), first=append(d,null,bytes(org(1,2,[row(1,'one')])));
  const bad=[
    org(3,null,[row(3,'three')]),org(2,3,[row(1,'one')]),org(2,3,[row(1,'renamed'),row(2,'two')]),
    org(2,3,[row(1,'one','Apache-2.0'),row(2,'two')]),org(2,3,[row(2,'ONE')]),
    org(2,4,[row(2,'two')]),org(2,3,[]),org(2,3,[row(2,'two'),row(2,'two')]),
    {...org(2,null,[row(2,'two')]),adoption_approved:true},
    {...org(2,null,[row(2,'two')]),owner_id:101},
    {...org(2,null,[row(2,'two')]),per_page:50},
    {...org(2,null,[row(2,'two')]),response_sha256:'invalid'},
  ];
  for(const page of bad) assert.throws(()=>append(d,first.headSha256,bytes(page)),/REFUSED/);
  assert.equal(readdirSync(d).length,1);
  assert.deepEqual(resume(d,first.headSha256),first);
  const next=append(d,first.headSha256,bytes(org(2,null,[row(1,'one'),row(2,'two')])));
  assert.equal(next.duplicateObservations,1); assert.equal(next.uniqueRepositories,2);
  assert.throws(()=>append(d,next.headSha256,bytes(org(3,null,[]))),/REFUSED/);
});
test('public directory checkpoint binds monotonic cursor and refuses cross-scope or authority',async t=>{
  const d=dir(t), page=await discoverPublicPage(5,{fetchImpl:async()=>new Response(bytes([raw(6,'one')]),{headers:{link:'<https://api.github.com/repositories?since=6>; rel="next"'}})});
  const first=append(d,null,bytes(page));
  assert.equal(first.organization,null); assert.equal(first.startCursor,5);assert.equal(first.nextCursor,6);
  for(const invalid of [publicPage(5,7,[row(7,'two')]),publicPage(6,9,[row(8,'two')]),publicPage(6,7,[row(5,'two'),row(7,'three')]),
      {...publicPage(6,7,[row(7,'two')]),owners_registered:true},org(1,null,[row(7,'two')])]) {
    assert.throws(()=>append(d,first.headSha256,bytes(invalid)),/REFUSED/);
  }
  const done=append(d,first.headSha256,bytes(publicPage(6,null,[])));
  assert.equal(done.scopeExhausted,true); assert.equal(done.complete,false);
});
test('missing or corrupt predecessor, invalid start, unregistered scope and excess inputs fail closed',t=>{
  const d=dir(t), first=append(d,null,bytes(org(1,2,[row(1,'one')])));
  for(const p of [org(2,3,[row(2,'two')]),{...org(1,null,[]),organization:'made-up'},org(1,2,Array.from({length:101},(_,i)=>row(i+1,'x'+i)))]) {
    assert.throws(()=>append(d,null,bytes(p)),/REFUSED/);
  }
  assert.throws(()=>append(d,null,Buffer.alloc(8*1024*1024+1)),/REFUSED/);
  assert.throws(()=>append(d,null,bytes({...org(1,null,[row(1,'one')]),per_page:1})),/REFUSED/);
  assert.throws(()=>append(d,'0'.repeat(64),bytes(org(2,null,[]))),/REFUSED/);
  writeFileSync(join(d,first.headSha256),Buffer.from('corrupt'));
  assert.throws(()=>resume(d,first.headSha256),/REFUSED/);
  assert.throws(()=>append(d,first.headSha256,bytes(org(2,null,[row(2,'two')]))),/REFUSED/);
  assert.equal(readdirSync(d).length,1);
});


test('checkpoint rejects forged Buffer view metadata and refuses noncanonical owner aliases',t=>{
  const d=dir(t);
  for(const key of ['length','byteLength','byteOffset','buffer']){
    const tampered=bytes(org(1,null,[]));
    Object.defineProperty(tampered,key,{value:0});
    assert.throws(()=>append(d,null,tampered),/REFUSED/);
  }
  assert.throws(()=>append(d,null,bytes({...org(1,null,[]),organization:'ibm'})),/REFUSED/);
  assert.equal(readdirSync(d).length,0);
});

test('checkpoint input enforces UTF-8 byte budget before buffering additional chunks',async()=>{
  assert.equal((await readCheckpointInput([Buffer.from('a'),'😀','é'])).toString('utf8'),'a😀é');
  let consumed=0;
  async function* chunks(){consumed++;yield '😀'.repeat(2*1024*1024);consumed++;yield 'é';consumed++;yield 'unreachable';}
  await assert.rejects(readCheckpointInput(chunks()),/REFUSED/);
  assert.equal(consumed,2);
});

test('a scan whose last page is full ends on the empty page past the end',async t=>{
  const d=dir(t), base='<https://api.github.com/organizations/100/repos?type=public&sort=created&direction=asc&per_page=1&page=1>; rel=';
  const get=(page,rows,link)=>discoverOrganizationPage('IBM',page,{perPage:1,fetchImpl:async()=>new Response(bytes(rows),link?{headers:{link}}:{})});
  const first=append(d,null,bytes(await get(1,[raw(1,'one')])));
  assert.equal(first.nextCursor,2); assert.equal(first.scopeExhausted,false);
  const done=append(d,first.headSha256,bytes(await get(2,[],base+'"prev", '+base+'"last", '+base+'"first"')));
  assert.equal(done.scopeExhausted,true); assert.equal(done.uniqueRepositories,1); assert.equal(done.ownerId,100);
  assert.equal(done.complete,false);
});

test('refresh processes one approved page per call and resumes from a trusted digest after failure',async t=>{
  const {refreshOrganizationCheckpoint:step}=await import('../../scripts/geas-upstream-checkpoint.mjs');
  const d=dir(t), calls=[];
  const fetchImpl=async (url,options)=>{
    calls.push(url);
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,undefined);
    if(calls.length===2) return new Response('',{status:503});
    return new Response(bytes(calls.length===1?[raw(1,'one')]:[]));
  };
  const first=await step(d,null,'IBM',{fetchImpl,perPage:1});
  assert.equal(first.nextCursor,2);
  await assert.rejects(step(d,first.headSha256,'google',{fetchImpl}),/REFUSED/);
  await assert.rejects(step(d,first.headSha256,'IBM',{fetchImpl}),/503/);
  assert.deepEqual(resume(d,first.headSha256),first);
  const last=await step(d,first.headSha256,'IBM',{fetchImpl});
  assert.equal(last.scopeExhausted,true);
  await assert.rejects(step(d,last.headSha256,'IBM',{fetchImpl}),/REFUSED/);
  assert.equal(calls.length,3);
  assert.equal(calls[1],calls[2]);
  assert.match(calls[1],/per_page=1&page=2$/);
});

test('snapshot delta distinguishes changed license, archive, missing and unchanged rows, never grants authority',async t=>{
  const {compareOrganizationCheckpoints:diff}=await import('../../scripts/geas-upstream-checkpoint.mjs');
  const d=dir(t), snapshot=rows=>append(d,null,bytes(org(1,null,rows))).headSha256;
  const before=snapshot([row(1,'one'),row(2,'two'),row(3,'three'),row(4,'four')]);
  const after=snapshot([row(1,'one'),row(2,'two','Apache-2.0'),{...row(3,'three'),archived:true},row(5,'five')]);
  const result=diff(d,before,after);
  assert.equal(result.unchanged,1);
  assert.deepEqual(result.changes.map(c=>[c.id,c.change]),[[2,'changed'],[3,'changed'],[4,'not_observed'],[5,'added']]);
  assert.equal(result.changes[0].prior.reported_spdx,'MIT');
  assert.equal(result.changes[0].current.reported_spdx,'Apache-2.0');
  assert.equal(result.memoryAdmissionAuthorized,false);
  assert.equal(result.complete,false);
  assert.equal(JSON.stringify(result).includes('untrusted'),false);
  assert.equal(diff(d,after,after).changes.length,0);
  for(const bad of [
    snapshot([row(1,'renamed')]),snapshot([row(9,'ONE')]),
    append(d,null,bytes(org(1,2,[row(1,'one')]))).headSha256,
    append(d,null,bytes({...org(1,null,[row(1,'one')]),owner_id:101})).headSha256,
    append(d,null,bytes({...org(1,null,[row(1,'one')]),owner_id:null})).headSha256,
    append(d,null,bytes(publicPage(0,1,[row(1,'one')]))).headSha256,
  ]) assert.throws(()=>diff(d,before,bad),/REFUSED/);
});
