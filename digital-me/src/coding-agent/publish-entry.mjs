import {readFileSync, appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {withDispatcherApp} from '../dispatcher-app-transport.mjs';
import {readJob} from './job.mjs';
import {publishCandidate} from './publisher.mjs';
import {openWorkspace} from './workspace.mjs';

// The one place that holds the app key. It runs code of the main branch only, after the approval.
const key = process.env.DIGITAL_ME_APP_PRIVATE_KEY;
delete process.env.DIGITAL_ME_APP_PRIVATE_KEY;
const [jobFile, folder, checkout] = process.argv.slice(2);
let reason = null;
try {
  if (!key) throw Error('The app key is not available to this job.');
  const read = name => JSON.parse(readFileSync(join(folder, name), 'utf8'));
  const job = readJob(JSON.parse(readFileSync(jobFile, 'utf8'))), result = read('result.json');
  if (result.status !== 'ready' || result.job?.id !== job.id) throw Error('The result does not belong to this job.');
  const published = await withDispatcherApp(key, async api => {
    try {
      return await publishCandidate({api, job, result, candidate: read('candidate.json'), expected: process.env.EXPECTED_CANDIDATE, workspace: openWorkspace(checkout)});
    } catch (error) { reason = error.message; throw error; }
  });
  process.stdout.write(`${JSON.stringify({status: 'SIGNED_DRAFT_OPEN', ...published})}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## The draft is open\n\n${published.url}\n\nIt waits for review. Nothing was merged.\n`);
} catch (error) {
  process.stderr.write(`Nothing was published: ${reason ?? error.message}\n`);
  process.exitCode = 1;
}
