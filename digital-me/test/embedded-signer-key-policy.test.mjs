// These publisher workflows carry their own App signer, most because they run
// without a checkout. This extracts those signers and their embedded regression tests, so
// pull requests exercise them. Offline: no tokens, stored keys or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPublicKey,generateKeyPairSync,verify} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const base=new URL('../../.github/workflows/',import.meta.url);
const signers=[
  {workflow:'gcef-reviewed-repair.yml',signer:'appJwt',source:'PUBLISHER_JS',tests:'PUBLISHER_TEST',copies:1},
  {workflow:'digital-me-publish-frontend-repair.yml',signer:'makeJwt',source:'PUBLISHER_JS',tests:'PUBLISHER_TEST',copies:2},
  {workflow:'digital-me-publish-reviewed-patch.yml',signer:'jwtFor',source:'PUBLISHER_JS',tests:'PUBLISHER_TEST',copies:1},
  {workflow:'digital-me-reviewed-proposal.yml',signer:'jwt',source:'PUBLISHER_JS',tests:'PUBLISHER_TEST',copies:1},
  {workflow:'digital-me-signed-repair-promotion.yml',signer:'jwt',source:'PROMOTION_JS',tests:'PROMOTION_TEST',copies:1},
];
const workflow=name=>readFileSync(new URL(name,base),'utf8');

function heredocs(source,marker){
  const lines=source.split('\n'),found=[];
  for(let i=0;i<lines.length;i++){
    const open=lines[i].match(/^( +)cat > "?(?:[^"\s]*\/)?([\w.-]+)"? <<'(\w+)'$/);
    if(open?.[3]!==marker)continue;
    const [,indent,file]=open,end=lines.indexOf(indent+marker,i+1);
    assert.ok(end>i,'unterminated '+marker);
    const body=lines.slice(i+1,end);
    assert.ok(body.every(line=>line===''||line.startsWith(indent)),marker+' has unexpected indentation');
    found.push({file,text:body.map(line=>line.slice(indent.length)).join('\n')+'\n'});
    i=end;
  }
  return found;
}
const keys=[];
// Undersized keys are disposable fixtures: they exist only to prove that they are refused.
for(const [modulusLength,accepted] of [[1024,false],[2047,false],[2048,true],[3072,true]]){
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength});
  for(const type of ['pkcs1','pkcs8'])keys.push({name:`RSA ${modulusLength} ${type}`,accepted,pem:privateKey.export({type,format:'pem'})});
}
for(const [name,{privateKey}] of [['EC P-256',generateKeyPairSync('ec',{namedCurve:'prime256v1'})],['RSA-PSS 2048',generateKeyPairSync('rsa-pss',{modulusLength:2048})]])
  keys.push({name,accepted:false,pem:privateKey.export({type:'pkcs8',format:'pem'})});
keys.push({name:'malformed',accepted:false,pem:'not a key'},{name:'empty',accepted:false,pem:''});

for(const {workflow:name,signer,source,tests,copies} of signers){
  test(`${name} refuses App keys under 2048 bits and passes its embedded tests`,async()=>{
    const text=workflow(name),publishers=heredocs(text,source),suites=heredocs(text,tests);
    assert.equal(publishers.length,copies);assert.equal(suites.length,copies);
    for(let i=0;i<copies;i++){
      const dir=mkdtempSync(join(tmpdir(),'glorifier-embedded-signer-'));
      try{
        for(const {file,text:body} of [publishers[i],suites[i]])writeFileSync(join(dir,file),body,{mode:0o600});
        const module=await import(pathToFileURL(join(dir,publishers[i].file)).href),sign=module[signer];
        assert.equal(typeof sign,'function',signer+' must be exported');
        for(const {name:key,accepted,pem} of keys){
          if(!accepted){assert.throws(()=>sign(pem),{message:'APP_KEY_POLICY_DENIED'},key);continue;}
          const jwt=sign(pem),cut=jwt.lastIndexOf('.'),claims=JSON.parse(Buffer.from(jwt.split('.')[1],'base64url'));
          assert.ok(verify('RSA-SHA256',Buffer.from(jwt.slice(0,cut)),createPublicKey(pem),Buffer.from(jwt.slice(cut+1),'base64url')),key);
          assert.equal(claims.iss,'5876036');assert.equal(claims.exp-claims.iat,570);
        }
        const run=spawnSync(process.execPath,['--test',suites[i].file],{cwd:dir,env:{PATH:process.env.PATH??''},encoding:'utf8',timeout:120_000});
        assert.equal(run.status,0,`${run.stdout}\n${run.stderr}`);
      }finally{rmSync(dir,{recursive:true,force:true});}
    }
  });
}
test('every workflow that signs with a private key is covered above',()=>{
  const signing=readdirSync(base).filter(name=>/\.ya?ml$/.test(name)&&/\bcreateSign\s*\(/.test(workflow(name)));
  assert.deepEqual(signing.sort(),signers.map(s=>s.workflow).sort());
});
