// Turns one reviewed unified diff into a dispatcher repair recipe. The older recipes each pin
// whole files by hash, so any unrelated edit retires them, and each needed its own module.
// Here a hunk applies wherever its exact lines occur once, so a repair survives other merges,
// and adding one is a reviewed data change. Deterministic: no model, network or free command.
import {createHash} from 'node:crypto';
import {execFile,execFileSync} from 'node:child_process';
import {chmodSync,closeSync,constants,fstatSync,lstatSync,mkdtempSync,openSync,readFileSync,readSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';

const MAX_PATCH=65_536,MAX_FILES=6;
const compareNames=(left,right)=>left===right?0:left<right?-1:1;
const GIT=process.platform==='win32'?'C:\\Program Files\\Git\\cmd\\git.exe':'/usr/bin/git';
const gitEnv={GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'};
const git=(cwd,args,input)=>execFileSync(GIT,args,{cwd,env:gitEnv,timeout:10_000,...(input?{input}:{})});
const blob=bytes=>git(undefined,['hash-object','--stdin'],bytes).toString('utf8').trim();
const sha256=value=>createHash('sha256').update(value).digest('hex');
const sourcePath=/^digital-me\/src\/[a-z0-9][a-z0-9-]*\.mjs$/,testPath=/^digital-me\/test\/[a-z0-9][a-z0-9-]*\.test\.mjs$/;
const invalid=()=>{throw Error('REVIEWED_PATCH_INVALID');};
const requireThat=value=>{if(!value)invalid();};

// A recipe operates on an isolated checkout, not a shared working directory. Capture the
// actual regular file and its identity; matching Git bytes alone cannot establish ownership.
const sameStat=(a,b)=>['dev','ino','mode','nlink','size','mtimeNs','ctimeNs'].every(key=>a[key]===b[key]);
function captureFile(cwd,path){
  const root=realpathSync(cwd);
  const target=join(root,path);
  const changed=()=>{throw Error('SOURCE_FILE_CHANGED');};
  if(realpathSync(dirname(target))!==dirname(target))changed();
  const before=lstatSync(target,{bigint:true});
  if(!before.isFile()||before.nlink!==1n||(before.mode&0o7111n)!==0n)changed();
  // O_NOFOLLOW protects the final component on supported platforms; stat checks also
  // refuse a replacement observed between the first path check and the descriptor read.
  const fd=openSync(target,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    const opened=fstatSync(fd,{bigint:true});
    if(!sameStat(before,opened)||opened.size>1_048_576n)changed();
    // Read at most the observed size plus one byte. A concurrent growth must
    // be refused without consuming an unbounded file into memory.
    const buffer=Buffer.alloc(Number(opened.size)+1);
    let length=0;
    while(length<buffer.length){
      const count=readSync(fd,buffer,length,buffer.length-length,null);
      if(count===0)break;
      length+=count;
    }
    if(length!==Number(opened.size))changed();
    const bytes=buffer.subarray(0,length);
    if(!sameStat(opened,fstatSync(fd,{bigint:true}))||
      !sameStat(opened,lstatSync(target,{bigint:true}))||
      realpathSync(dirname(target))!==dirname(target))changed();
    return {bytes,stat:opened};
  }finally{closeSync(fd);}
}
const sameFile=(a,b)=>sameStat(a.stat,b.stat)&&a.bytes.equals(b.bytes);
function assertFile(cwd,path,expected){
  if(!sameFile(captureFile(cwd,path),expected))throw Error('CANDIDATE_BYTES_CHANGED');
}

// Write a complete replacement, never truncate a checkpointed file in place. A foreign
// edit detected before rename or readback is not owned by us and must not be rolled back.
// This is a conflict detector for the disposable worktree, not an OS-level atomic CAS
// against hostile simultaneous writers; exclusive worktree ownership remains required.
function replaceFile(cwd,path,expected,bytes){
  assertFile(cwd,path,expected);
  const target=join(realpathSync(cwd),path);
  const temporary=mkdtempSync(join(dirname(target),'.dm-repair-'));
  try{
    const replacement=join(temporary,'replacement');
    const mode=Number(expected.stat.mode&0o777n);
    writeFileSync(replacement,bytes,{flag:'wx',mode});
    chmodSync(replacement,mode);
    const prepared=lstatSync(replacement,{bigint:true});
    assertFile(cwd,path,expected);
    renameSync(replacement,target);
    const written=captureFile(cwd,path);
    if(written.stat.dev!==prepared.dev||written.stat.ino!==prepared.ino||
      written.stat.mode!==prepared.mode||!written.bytes.equals(bytes))throw Error('CANDIDATE_BYTES_CHANGED');
    return written;
  }finally{rmSync(temporary,{recursive:true,force:true});}
}

/** Only edits to existing files, with every hunk complete. Anything else is refused. */
export function parseReviewedPatch(text){
  requireThat(typeof text==='string'&&text.length>0&&text.length<=MAX_PATCH&&text.endsWith('\n')&&!text.includes('\r'));
  const lines=text.split('\n');lines.pop();
  const files=[];
  let i=0;
  while(i<lines.length){
    requireThat(/^diff --git /.test(lines[i]));i++;
    if(/^index [a-f0-9]+\.\.[a-f0-9]+ 100644$/.test(lines[i]??''))i++;
    const from=/^--- a\/(.+)$/.exec(lines[i++]??''),to=/^\+\+\+ b\/(.+)$/.exec(lines[i++]??'');
    requireThat(from&&to&&from[1]===to[1]&&(sourcePath.test(to[1])||testPath.test(to[1]))&&!files.some(file=>file.path===to[1]));
    const file={path:to[1],hunks:[]};
    while(i<lines.length&&lines[i].startsWith('@@ ')){
      const header=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[i++]);
      requireThat(header);
      let removed=Number(header[1]??1),added=Number(header[2]??1);
      const before=[],after=[];
      while(removed>0||added>0){
        const line=lines[i++],mark=line?.[0];
        requireThat(mark===' '||mark==='+'||mark==='-');
        if(mark!=='+'){before.push(line.slice(1));removed--;}
        if(mark!=='-'){after.push(line.slice(1));added--;}
      }
      requireThat(removed===0&&added===0&&before.length>0);
      const hunk={before:before.join('\n')+'\n',after:after.join('\n')+'\n'};
      requireThat(hunk.before!==hunk.after);
      file.hunks.push(Object.freeze(hunk));
    }
    requireThat(file.hunks.length>0);
    files.push(Object.freeze({path:file.path,hunks:Object.freeze(file.hunks)}));
  }
  requireThat(files.length>0&&files.length<=MAX_FILES);
  return Object.freeze(files);
}

// Whole lines only. Two copies back to back share a line break, so matches may overlap.
function count(text,part){
  const all='\n'+text,wanted='\n'+part;
  let found=0;
  for(let at=all.indexOf(wanted);at>=0;at=all.indexOf(wanted,at+1))found++;
  return found;
}

export function createPatchRecipe(definition,patch){
  const {recipeId,title,test,regressions,companions,...rest}=definition??{};
  requireThat(Object.keys(rest).length===0&&/^[a-z][a-z0-9-]{2,63}$/.test(recipeId??'')&&
    typeof title==='string'&&/^(fix|test|docs|refactor)\([a-z0-9-]+\): [^\r\n]{8,100}$/.test(title)&&
    Array.isArray(regressions)&&regressions.length>0&&regressions.length<=10&&new Set(regressions).size===regressions.length&&
    regressions.every(name=>typeof name==='string'&&/^[A-Za-z][A-Za-z0-9 ,.:;'()/-]{7,159}$/.test(name))&&
    Array.isArray(companions)&&companions.length<=8&&companions.every(path=>testPath.test(path)&&path!==test));
  const files=parseReviewedPatch(patch),recipePaths=Object.freeze(files.map(file=>file.path));
  requireThat(testPath.test(test)&&recipePaths.includes(test)&&recipePaths.some(path=>sourcePath.test(path))&&!companions.some(path=>recipePaths.includes(path)));
  const tests=recipePaths.map(path=>testPath.test(path)),focused=[...recipePaths.filter(path=>testPath.test(path)),...companions];

  const read=bytes=>{const text=bytes.toString('utf8');if(!Buffer.from(text).equals(bytes))throw Error('REPAIR_RULE_DENIED');return text;};
  function repairStatus(sources){
    if(!Array.isArray(sources)||sources.length!==files.length||!sources.every(bytes=>Buffer.isBuffer(bytes)))throw Error('REPAIR_FILES_INVALID');
    const texts=sources.map(read);
    const every=check=>files.every((file,index)=>file.hunks.every(hunk=>check(texts[index],hunk)));
    // An insertion may retain its entire old context inside the new hunk. Any old
    // occurrence outside that unique replacement is an ambiguous, unfixed copy.
    if(every((text,hunk)=>count(text,hunk.after)===1&&
      count(text,hunk.before)===count(hunk.after,hunk.before)))return 'already-applied';
    // A moved anchor, a second match or a half-applied change is never guessed at.
    if(every((text,hunk)=>count(text,hunk.before)===1&&count(text,hunk.after)===0))return 'repair-required';
    throw Error('REPAIR_RULE_DENIED');
  }
  function deriveRepair(sources){
    if(repairStatus(sources)!=='repair-required')throw Error('REPAIR_ALREADY_APPLIED');
    const repaired=sources.map((bytes,index)=>{
      let text='\n'+read(bytes);
      for(const hunk of files[index].hunks){
        const parts=text.split('\n'+hunk.before);
        if(parts.length!==2)throw Error('REPAIR_ANCHOR_CHANGED');
        text=parts.join('\n'+hunk.after);
      }
      return Buffer.from(text.slice(1));
    });
    if(repairStatus(repaired)!=='already-applied')throw Error('REPAIR_OUTPUT_CHANGED');
    const changes=repaired.map((bytes,index)=>({path:recipePaths[index],before:blob(sources[index]),after:blob(bytes),contents:bytes.toString('base64')}));
    return {changes,digest:sha256(JSON.stringify(changes))};
  }
  function readCommitted(cwd,sourceSha,path){
    const entry=/^100644 blob ([a-f0-9]{40})\t/.exec(git(cwd,['ls-tree',sourceSha,'--',path]).toString('utf8'));
    if(!entry)throw Error('SOURCE_FILE_CHANGED');
    const {bytes}=captureFile(cwd,path);
    if(!bytes.equals(git(cwd,['cat-file','blob',entry[1]])))throw Error('SOURCE_FILE_CHANGED');
    return bytes;
  }
  function assertProofInputs(cwd,sourceSha){
    if(!/^[a-f0-9]{40}$/.test(sourceSha??'')||git(cwd,['rev-parse','HEAD']).toString('utf8').trim()!==sourceSha)throw Error('SOURCE_CHANGED');
    for(const path of companions)readCommitted(cwd,sourceSha,path);
    if(readCommitted(cwd,sourceSha,`digital-me/repairs/${recipeId}.patch`).toString('utf8')!==patch)throw Error('SOURCE_FILE_CHANGED');
  }
  function readRepairFiles(cwd,sourceSha){
    assertProofInputs(cwd,sourceSha);
    return recipePaths.map(path=>readCommitted(cwd,sourceSha,path));
  }
  // Resolve imports from the committed checkout via the absolute Node executable.
  // Do not inherit credentials, HOME, NODE_PATH or NODE_OPTIONS from the scheduler.
  const runTests=(cwd,paths)=>new Promise((resolve,reject)=>execFile(process.execPath,['--test','--test-reporter=tap',...paths],
    {cwd,env:{CI:'true'},encoding:'utf8',timeout:90_000,maxBuffer:4*1024*1024},(error,stdout)=>{
      if(error&&(error.killed||error.signal||typeof error.code!=='number'))return reject(Error('REPAIR_TEST_PROCESS_FAILED'));
      resolve({status:error?.code??0,stdout});
    }));
  async function verifyCandidate(cwd,sourceSha){
    const sources=readRepairFiles(cwd,sourceSha),state=repairStatus(sources);
    const originals=recipePaths.map(path=>captureFile(cwd,path));
    if(!originals.every((entry,index)=>entry.bytes.equals(sources[index])))throw Error('SOURCE_FILE_CHANGED');
    const owned=new Map();
    const assertExpected=()=>recipePaths.forEach((path,index)=>assertFile(cwd,path,owned.get(index)??originals[index]));
    if((await runTests(cwd,focused)).status!==0)throw Error('BASELINE_TESTS_FAILED');
    assertProofInputs(cwd,sourceSha);
    assertExpected();
    if(state==='already-applied')return {outcome:'already-applied'};
    const manifest=deriveRepair(sources);
    const apply=wanted=>manifest.changes.forEach((change,index)=>{
      if(tests[index]===wanted){
        const written=replaceFile(cwd,recipePaths[index],originals[index],Buffer.from(change.contents,'base64'));
        owned.set(index,written);
      }
    });
    try{
      // The new tests must fail for want of the repair: exactly the named ones, nothing else.
      apply(true);
      const red=await runTests(cwd,[test]);
      assertProofInputs(cwd,sourceSha);
      assertExpected();
      const failed=[...red.stdout.matchAll(/^not ok \d+ - (.*)$/gm)].map(match=>match[1]).sort(compareNames);
      if(red.status!==1||JSON.stringify(failed)!==JSON.stringify([...regressions].sort(compareNames)))throw Error('EXPECTED_REGRESSION_NOT_REPRODUCED');
      apply(false);
      const green=await runTests(cwd,focused);
      assertProofInputs(cwd,sourceSha);
      if(green.status!==0)throw Error('REPAIRED_TESTS_FAILED');
      git(cwd,['diff','--check','--',...recipePaths]);
      assertExpected();
      return {outcome:'candidate-created',candidateDigest:manifest.digest};
    }finally{
      // Restore only changes we actually wrote and whose exact committed identity still
      // matches our write. A conflict must not erase unknown bytes or stop safe rollback
      // of other files. The caller must treat the whole candidate as unproven.
      let conflict=false;
      for(const [index,written] of owned){
        try{replaceFile(cwd,recipePaths[index],written,originals[index].bytes);}
        catch{conflict=true;}
      }
      if(conflict)throw Error('REPAIR_RESTORE_CONFLICT');
    }
  }
  return Object.freeze({recipeId,title,recipePaths,repairStatus,deriveRepair,readRepairFiles,verifyCandidate});
}

export const readReviewedPatch=recipeId=>readFileSync(new URL(`../repairs/${recipeId}.patch`,import.meta.url),'utf8');
