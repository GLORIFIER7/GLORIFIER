import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const publishingJobs = new Map([
  ['digital-me-coding-agent.yml','publish'],
  ['digital-me-dispatcher-scheduler.yml','publish'],
  ['digital-me.yml','signer-readback'],
  ['digital-me-publish-frontend-repair.yml','publish'],
  ['digital-me-publish-reviewed-patch.yml','publish-reviewed'],
  ['digital-me-publish-reviewer-v3.yml','publish'],
  ['digital-me-reviewed-proposal.yml','publish'],
  ['digital-me-signed-repair-promotion.yml','promote'],
  ['gcef-reviewed-repair.yml','reviewed-gcef'],
]);
const base = new URL('../../.github/workflows/',import.meta.url);
// A called workflow gets an environment secret only when its caller names the secret. This caller
// runs nothing itself and passes the one name to the reviewed publication workflow.
const callers = new Map([['digital-me-coding-intake.yml',{job:'code',calls:'digital-me-coding-agent.yml'}]]);
const handOver = '    secrets:\n(?:      #[^\n]*\n)*      DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY: \\$\\{\\{ secrets\\.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY \\}\\}';
const workflow = f=>readFileSync(new URL(f,base),'utf8');
const readJob = (source,job) => {
  const lines=source.split('\n'), start=lines.indexOf('  '+job+':');
  assert.ok(start>=0,'missing '+job);
  const next=lines.findIndex((line,i)=>i>start&&/^  [a-zA-Z][\w-]*:/.test(line));
  return lines.slice(start,next<0?undefined:next).join('\n');
};
test('only reviewed publication jobs reference the distinct environment secret; no old alias or fallback',()=>{
  const holders=[];
  for(const f of readdirSync(base).filter(f=>/\.ya?ml$/.test(f))) {
    const source=workflow(f);
    assert.doesNotMatch(source,/secrets(?:\s*\.\s*DIGITAL_ME_APP_PRIVATE_KEY\b|\[['"]DIGITAL_ME_APP_PRIVATE_KEY['"]\])/i,f);
    const refs=source.match(/secrets\.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY\b/g)??[];
    if(!refs.length)continue;
    if(callers.has(f)) {
      const {job,calls}=callers.get(f), text=readJob(source,job);
      assert.equal(refs.length,1,f);
      assert.match(text,new RegExp('^    uses: \\./\\.github/workflows/'+calls.replace('.','\\.')+'\n'+handOver,'m'),f);
      assert.doesNotMatch(text,/^    (?:steps|runs-on|environment):/m,f);
      assert.ok(publishingJobs.has(calls),f);
      continue;
    }
    holders.push(f);
    assert.equal(refs.length,1,f);
    assert.ok(publishingJobs.has(f),'unexpected signer workflow '+f);
    const job=readJob(source,publishingJobs.get(f));
    assert.match(job,/^    environment: digital-me-publish$/m,f);
    assert.match(job,/github\.repository == 'GLORIFIER7\/GLORIFIER'/,f);
    assert.match(job,/github\.ref == 'refs\/heads\/main'/,f);
    assert.match(job,/github\.run_attempt\s*\n?\s*== 1/,f);
    assert.match(job,/^\s+ DIGITAL_ME_APP_PRIVATE_KEY: \$\{\{ secrets\.DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY \}\}\s*$/m,f);
    assert.doesNotMatch(source.slice(0,source.indexOf('\njobs:')),/^  pull_request(?:_target)?\s*:/m,f);
    const executable = source.replace(/<<'PUBLISHER_TEST'[\s\S]*?^\s*PUBLISHER_TEST$/gm,'');
    assert.doesNotMatch(executable,/^\s*workflows\s*:\s*['"]?write\b|\bworkflows\s*:\s*['"]write['"]/im,f);
  }
  assert.deepEqual(holders.sort(),[...publishingJobs.keys()].sort());
});
test('operator audit and review preflight cannot receive an App key or publish a signed probe',()=>{
  const operator=workflow('digital-me.yml');
  const audit=readJob(operator,'digital-me');
  const probe=readJob(operator,'signer-readback');
  assert.match(probe,/inputs\.verify_signer == true/);
  assert.match(probe,/node digital-me\/src\/signer-readback\.mjs/);
  const review=workflow('digital-me-review-preflight.yml');
  assert.doesNotMatch(audit,/signed-probe|confirm_signed_probe|DIGITAL_ME_APP_PRIVATE_KEY/);
  assert.match(audit,/DIGITAL_ME_RUN_MODE: audit/);
  assert.doesNotMatch(review,/DIGITAL_ME_APP_PRIVATE_KEY|DIGITAL_ME_APP_ID/);
  assert.match(review,/GITHUB_TOKEN:\s*\$\{\{ github.token \}\}/);
  for(const p of ['contents','pull-requests','checks','statuses'])assert.match(review,new RegExp('^  '+p+': read$','m'));
  assert.doesNotMatch(audit+'\n'+review,/^\s+[\w-]+: write$/m);
});
