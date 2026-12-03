import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

const workflow = readFileSync(new URL('../../.github/workflows/digital-me-coding-repair.yml', import.meta.url), 'utf8');
const source = workflow.match(/<<'V8_STATUS'\n([\s\S]*?)^          V8_STATUS$/m)?.[1];
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/coding-admission-repair.json', import.meta.url), 'utf8')).files;
const head = 'a'.repeat(40);

function run(t, {edit, omit} = {}) {
  assert.ok(source);
  const dir = mkdtempSync(join(tmpdir(), 'glorifier-v8-status-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const files = new Map();
  fixtures.forEach(({path, contents}, index) => {
    if (index === omit) return;
    const target = join(dir, path);
    mkdirSync(dirname(target), {recursive:true});
    const text = index === edit ? contents+'\n' : contents;
    files.set(target, text);
    writeFileSync(target, text);
  });
  const summary = join(dir, 'summary');
  const before = readdirSync(dir, {recursive:true});
  const result = spawnSync(process.execPath, ['--input-type=module'], {
    cwd:dir, env:{GITHUB_SHA:head, GITHUB_STEP_SUMMARY:summary}, input:source, encoding:'utf8',
  });
  assert.equal(result.status,0,result.stderr);
  for (const [file,text] of files) assert.equal(readFileSync(file,'utf8'),text);
  assert.deepEqual(readdirSync(dir,{recursive:true}).filter(n=>n!=='summary').sort(),before.sort());
  assert.match(readFileSync(summary,'utf8'),/cannot admit missions, change source, publish, or rerun CI/);
  return JSON.parse(result.stdout);
}

test('legacy workflow can only be manually dispatched by the owner on main', () => {
  assert.match(workflow,/^on:\n  workflow_dispatch:\n\npermissions:\n  contents: read\n/m);
  assert.match(workflow,/github\.ref == 'refs\/heads\/main'.+github\.actor_id == '32674233'.+github\.triggering_actor == 'GLORIFIER7'.+github\.run_attempt == 1/);
  assert.match(workflow,/persist-credentials: false/);
  assert.doesNotMatch(workflow,/issue_comment|workflow_run:|pull_request_target|schedule:|\w+: write|secrets\.|environment:|GITHUB_TOKEN|\brevoke\b|fetch\(/);
});

test('the exact applied repair is reported without writing any source or candidate', t => {
  assert.deepEqual(run(t), {status:'REPAIR_ALREADY_APPLIED',sourceSha:head,readOnly:true});
});

test('changed or missing bytes report archive drift without attempting a repair', t => {
  for (const options of [{edit:0},{edit:1},{omit:1}]) {
    assert.deepEqual(run(t,options), {status:'RETIRED_RECIPE_SOURCE_CHANGED',sourceSha:head,readOnly:true});
  }
});
