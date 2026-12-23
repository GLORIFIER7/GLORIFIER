// Deterministic, digest-pinned recipe. The checked-in catalog does not grant
// execution authority; the exact Codex standing grant is checked separately.
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

export const recipeId = 'scheduler-evidence-exact-name';
export const recipePaths = Object.freeze(["scripts/governed-repair-intake.mjs", "scripts/governed-repair-intake.test.mjs"]);
const before = [{"sha256": "b5ca6318dc10cfdf730f00ac4e1b51d929a4957cc9677a3e33758b15891002ee", "blob": "bee314d428f389b5307f2b5c163e4517e268a0df"}, {"sha256": "7080609e6e808b3731f9b93f47f1d7ad61765fafc079940bc929cf2831a7db63", "blob": "520c222afd51b0258811064f918c1d4651ddb60e"}];
const after = [{"sha256": "deac5f3b70b5b33a9e377df0cebb43cdb08facd80e5af3cb8ecba70c7f9b7df3", "blob": "3752c41608eef7d4abe3f1eac2beb8804392dbb4"}, {"sha256": "62804f82e5592601fb4d4a37d986d5ad920bae3c0c29f0d64d1b6e667b680af0", "blob": "116431db4279091abc70ddfc0e776c3679c3b083"}];
const dependencies = {".github/workflows/governed-repair-intake.yml": "9a88cdce51462b9beea6c4d3a7f3a06beffe506f5beade4308bbe4e5d484c203", "digital-me/src/deepsource-finding-sync.js": "709e8dd3ad566aad3a7e4c030f9dd5963df46a38e1a23ece3ae824d0f3e21bf8", "digital-me/src/security-finding-sync.mjs": "4fffc69d7b801e315a494582fcc86d8fbe49db2747d428965f38ce572f34cbce"};
// Exact SHA-256 pins for every non-manifest proof input. package.json is deliberately
// absent: dependency bumps change its bytes on most merges, and the proof needs only its
// module scope, which verifyPackageScope checks and fails closed on.
export const pinnedProofAssets = Object.freeze({...dependencies});
// #1516 changed the proof test and workflow together, not the repair's source.
// Recognize that exact independently reviewed post-repair tuple only as applied.
// Retain the historical before/after and proof inputs for deterministic derivation.
const afterIntakeRetry = [after[0], {sha256:'2e7954bf55e64eeea99aad1ad9a42009065b7fcd4ab021fa913676e88230a966',blob:'2bcf25ede391355069e38819aa67021e4e1feaca'}];
const retryProofAssets = Object.freeze({...dependencies,
  '.github/workflows/governed-repair-intake.yml':'789f2ccfaaf85e56baa4b28ad517e3e293e29116ab787ab2af744f8f5e926389'});

const edits = [["const REPAIR_ROLES = Object.freeze({", "const GOVERNED_SCHEDULER_WORKFLOW = 'GLORIFIER Digital Me — governed mission scheduler';\nconst REPAIR_ROLES = Object.freeze({"], ["function safeId(id) {", "function safeWorkflowName(name) {\n  return name === GOVERNED_SCHEDULER_WORKFLOW ? name : safeName(name);\n}\nfunction safeId(id) {"], ["&& safeName(item.workflowName)).sort(sortNewest);", "&& safeWorkflowName(item.workflowName)).sort(sortNewest);"], ["workflow: safeName(item.workflowName),", "workflow: safeWorkflowName(item.workflowName),"]];
const regression = "\ntest('recognizes only the exact governed scheduler title, preserves evidence controls and respects supersession', () => {\n  const workflowName = 'GLORIFIER Digital Me — governed mission scheduler';\n  const failure = { databaseId: 121, workflowName, headBranch: 'main', status: 'completed',\n    conclusion: 'failure', event: 'schedule', createdAt: '2026-11-21T05:00:00Z' };\n  const similarlyNamed = { ...failure, databaseId: 122, workflowName: workflowName + ' — other' };\n  const pulls = [{ ...sample.pulls[0], statusCheckRollup: [\n    { name: workflowName, status: 'COMPLETED', conclusion: 'FAILURE' },\n  ] }];\n  const report = buildRepairIntake({ ...sample, runs: [failure, similarlyNamed], pulls });\n  const ci = report.candidates.filter(item => item.kind === 'ci-failure');\n  assert.deepEqual(ci.map(item => item.workflow), [workflowName], 'official-scheduler-title-missing');\n  assert.equal(ci[0].reference, '121');\n  assert.equal(ci[0].proposedAction, 'investigate-only');\n  assert.deepEqual(report.candidates.find(item => item.kind === 'pull-request-review').failingChecks, []);\n  assert.equal(report.controls.evidenceOnly, true);\n  assert.equal(report.controls.geasAuthorizedExecution, false);\n  assert.equal(report.controls.signingOrPaymentAuthorized, false);\n  const success = { ...failure, databaseId: 123, conclusion: 'success', createdAt: '2026-11-21T05:30:00Z' };\n  const superseded = buildRepairIntake({ ...sample, runs: [failure, similarlyNamed, success], pulls: [] });\n  assert.equal(superseded.observedCounts.failedMainRuns, 0);\n  assert.equal(superseded.candidates.length, 0);\n});\n";

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const gitExecutable = process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
const gitEnv = { GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null' };
const git = (cwd, ...args) => execFileSync(gitExecutable,args,{cwd,env:gitEnv,timeout:10000});
const blob = bytes => execFileSync(gitExecutable,['hash-object','--stdin'],{input:bytes,env:gitEnv,timeout:10000}).toString().trim();
const match = (files,pins)=>files.every((b,i)=>sha256(b)===pins[i].sha256&&blob(b)===pins[i].blob);

export function repairStatus(files) {
  if (!Array.isArray(files)||files.length!==2||!Object.hasOwn(files,0)||!Object.hasOwn(files,1)||!Buffer.isBuffer(files[0])||!Buffer.isBuffer(files[1])) throw Error('REPAIR_FILES_INVALID');
  if (match(files,after)||match(files,afterIntakeRetry)) return 'already-applied';
  if (match(files,before)) return 'repair-required';
  throw Error('REPAIR_RULE_DENIED');
}
export function pinnedProofAssetsFor(files) {
  repairStatus(files);
  return match(files,afterIntakeRetry) ? retryProofAssets : pinnedProofAssets;
}
export function deriveRepair(files) {
  if (repairStatus(files)!=='repair-required') throw Error('REPAIR_ALREADY_APPLIED');
  let source=files[0].toString('utf8');
  for(const [from,to] of edits){
    if(source.split(from).length!==2)throw Error('REPAIR_ANCHOR_CHANGED');
    source=source.replace(from,to);
  }
  const outputs=[Buffer.from(source),Buffer.concat([files[1],Buffer.from(regression)])];
  if(!match(outputs,after))throw Error('REPAIR_OUTPUT_CHANGED');
  const changes=recipePaths.map((path,i)=>({path,before:before[i].blob,after:after[i].blob,contents:outputs[i].toString('base64')}));
  return {changes,digest:sha256(JSON.stringify(changes))};
}

function readCommitted(cwd,sourceSha,path) {
  const object=/^100644 blob ([a-f0-9]{40})\t/.exec(git(cwd,'ls-tree',sourceSha,'--',path).toString());
  const name=join(cwd,path);
  if(!object||!lstatSync(name).isFile())throw Error('SOURCE_FILE_CHANGED');
  const bytes=readFileSync(name);
  if(!bytes.equals(git(cwd,'cat-file','blob',object[1])))throw Error('SOURCE_FILE_CHANGED');
  return bytes;
}
// The committed manifest is not byte-pinned, so the proof accepts it only while the
// committed scope gives the proof's modules the reviewed semantics: the root manifest
// declares ESM and no nearer package.json overrides it for any proof module. The proof
// then loads those exact committed bytes, so a manifest Node rejects also fails it.
const scopeManifests = [...new Set([...recipePaths,...Object.keys(dependencies)]
  .filter(path=>/\.[cm]?js$/.test(path))
  .flatMap(path=>{const found=[];for(let dir=dirname(path);dir!=='.';dir=dirname(dir))found.push(dir+'/package.json');return found;}))];
function verifyPackageScope(cwd,sourceSha) {
  const bytes=readCommitted(cwd,sourceSha,'package.json');
  let manifest;
  try{manifest=JSON.parse(bytes.toString('utf8'));}catch{throw Error('PACKAGE_SCOPE_CHANGED');}
  if(manifest===null||typeof manifest!=='object'||Array.isArray(manifest)||manifest.type!=='module')throw Error('PACKAGE_SCOPE_CHANGED');
  if(git(cwd,'ls-tree','--name-only',sourceSha,'--',...scopeManifests).toString().trim())throw Error('PACKAGE_SCOPE_CHANGED');
  return bytes;
}
function readInputs(cwd,sourceSha) {
  if(!/^[a-f0-9]{40}$/.test(sourceSha??'')||git(cwd,'rev-parse','HEAD').toString().trim()!==sourceSha)throw Error('SOURCE_CHANGED');
  const files=recipePaths.map(path=>readCommitted(cwd,sourceSha,path));
  const manifest=verifyPackageScope(cwd,sourceSha);
  const assets=Object.entries(pinnedProofAssetsFor(files)).map(([path,hash])=>{
    const bytes=readCommitted(cwd,sourceSha,path);
    if(sha256(bytes)!==hash)throw Error('SOURCE_FILE_CHANGED');
    return [path,bytes];
  });
  return {files,assets:[['package.json',manifest],...assets]};
}
export function readRepairFiles(cwd,sourceSha){return readInputs(cwd,sourceSha).files;}
const runTests = cwd => new Promise((resolve,reject)=>execFile(process.execPath,
  ['--test','--test-reporter=tap',recipePaths[1]],{cwd,env:{CI:'true'},encoding:'utf8',timeout:30000,maxBuffer:1048576},
  (err,out)=>err&&(err.killed||err.signal||typeof err.code!=='number')?reject(Error('REPAIR_TEST_PROCESS_FAILED')):resolve([err?.code??0,out])));
export async function verifyCandidate(cwd,sourceSha) {
  const {files,assets}=readInputs(cwd,sourceSha),state=repairStatus(files);
  const temp=mkdtempSync(join(tmpdir(),'scheduler-evidence-recipe-'));
  function write(path,bytes){const name=join(temp,path);mkdirSync(dirname(name),{recursive:true});writeFileSync(name,bytes,{mode:0o600});}
  try{
    assets.forEach(([path,bytes])=>write(path,bytes));
    files.forEach((bytes,i)=>write(recipePaths[i],bytes));
    if((await runTests(temp))[0]!==0)throw Error('BASELINE_TESTS_FAILED');
    if(state==='already-applied')return {outcome:'already-applied'};
    const manifest=deriveRepair(files);
    write(recipePaths[1],Buffer.from(manifest.changes[1].contents,'base64'));
    const [red,tap]=await runTests(temp);
    if(red!==1||!/^# fail 1$/m.test(tap)||!/^not ok \d+ - recognizes only the exact governed scheduler title/m.test(tap)||
      !tap.includes('official-scheduler-title-missing'))throw Error('EXPECTED_REGRESSION_NOT_REPRODUCED');
    write(recipePaths[0],Buffer.from(manifest.changes[0].contents,'base64'));
    if((await runTests(temp))[0]!==0)throw Error('REPAIRED_TESTS_FAILED');
    if(repairStatus(recipePaths.map(path=>readFileSync(join(temp,path))))!=='already-applied')throw Error('CANDIDATE_BYTES_CHANGED');
    return {outcome:'candidate-created',candidateDigest:manifest.digest};
  }finally{rmSync(temp,{recursive:true,force:true});}
}
