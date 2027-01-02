import {readFileSync, appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {withDispatcherApp} from '../dispatcher-app-transport.mjs';
import {readJob} from './job.mjs';
import {publishCandidate} from './publisher.mjs';
import {plainTitle} from './report.mjs';
import {openWorkspace} from './workspace.mjs';

// The one place that holds the app key. It runs code of the main branch only, after the approval.
const key = process.env.DIGITAL_ME_APP_PRIVATE_KEY;
delete process.env.DIGITAL_ME_APP_PRIVATE_KEY;
const [jobFile, folder, checkout] = process.argv.slice(2);
/** Adds to the page of the run, which stays when the runner is gone. */
const report = text => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text); };
let reason = null;
try {
  if (!key) throw Error('The app key is not available to this job.');
  const read = name => JSON.parse(readFileSync(join(folder, name), 'utf8'));
  const job = readJob(JSON.parse(readFileSync(jobFile, 'utf8'))), result = read('result.json');
  if (result.status !== 'ready' || result.job?.id !== job.id) throw Error('The result does not belong to this job.');
  const candidate = read('candidate.json');
  const published = await withDispatcherApp(key, async api => {
    try {
      return await publishCandidate({api, job, result, candidate, expected: process.env.EXPECTED_CANDIDATE, workspace: openWorkspace(checkout)});
    } catch (error) { reason = error.message; throw error; }
  });
  process.stdout.write(`${JSON.stringify({status: 'SIGNED_DRAFT_OPEN', ...published})}\n`);
  report(`## The draft is open\n\n${published.url}\n\nIt waits for review. Nothing was merged.\n`);
} catch (error) {
  process.stderr.write(`No draft was opened: ${reason ?? error.message}\n`);
  report(`## No draft was opened\n\n${plainTitle(reason ?? error.message)}\n\nNothing was merged. When the publication broke off in the middle, a branch digital-me/code-… without a pull request can be left, and it can be deleted.\n`);
  process.exitCode = 1;
}
