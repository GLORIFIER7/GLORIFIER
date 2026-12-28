// Turns one reviewed unified diff into a dispatcher repair recipe. The older recipes each pin
// whole files by hash, so any unrelated edit retires them, and each needed its own module.
// Here a hunk applies wherever its exact lines occur once, so a repair survives other merges,
// and adding one is a reviewed data change. Deterministic: no model, network or free command.
import {createHash} from 'node:crypto';
import {execFile,execFileSync} from 'node:child_process';
import {lstatSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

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
    const entry=/^100644 blob ([a-f0-9]{40})\t/.exec(git(cwd,['ls-tree',sourceSha,'--',path]).toString('utf8')),file=join(cwd,path);
    if(!entry||!lstatSync(file).isFile())throw Error('SOURCE_FILE_CHANGED');
    const bytes=readFileSync(file);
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
    if((await runTests(cwd,focused)).status!==0)throw Error('BASELINE_TESTS_FAILED');
    readRepairFiles(cwd,sourceSha);
    if(state==='already-applied')return {outcome:'already-applied'};
    const manifest=deriveRepair(sources);
    const write=(index,bytes)=>writeFileSync(join(cwd,recipePaths[index]),bytes);
    const apply=wanted=>manifest.changes.forEach((change,index)=>{if(tests[index]===wanted)write(index,Buffer.from(change.contents,'base64'));});
    try{
      // The new tests must fail for want of the repair: exactly the named ones, nothing else.
      apply(true);
      const red=await runTests(cwd,[test]);
      assertProofInputs(cwd,sourceSha);
      const failed=[...red.stdout.matchAll(/^not ok \d+ - (.*)$/gm)].map(match=>match[1]).sort(compareNames);
      if(red.status!==1||JSON.stringify(failed)!==JSON.stringify([...regressions].sort(compareNames)))throw Error('EXPECTED_REGRESSION_NOT_REPRODUCED');
      apply(false);
      const green=await runTests(cwd,focused);
      assertProofInputs(cwd,sourceSha);
      if(green.status!==0)throw Error('REPAIRED_TESTS_FAILED');
      git(cwd,['diff','--check','--',...recipePaths]);
      if(!manifest.changes.every((change,index)=>readFileSync(join(cwd,recipePaths[index])).equals(Buffer.from(change.contents,'base64'))))throw Error('CANDIDATE_BYTES_CHANGED');
      return {outcome:'candidate-created',candidateDigest:manifest.digest};
    }finally{sources.forEach((bytes,index)=>write(index,bytes));}
  }
  return Object.freeze({recipeId,title,recipePaths,repairStatus,deriveRepair,readRepairFiles,verifyCandidate});
}

export const readReviewedPatch=recipeId=>readFileSync(new URL(`../repairs/${recipeId}.patch`,import.meta.url),'utf8');
