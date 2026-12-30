// Public metadata only. Read the exact signed main and selected defensive jobs.
// A GitHub success cannot verify a deployed runtime, a repair or a mission.
import { storeAssuranceEvidence } from './assurance-archive.mjs';

const repository = 'GLORIFIER7/GLORIFIER';
const root = '/repos/' + repository;
const workflows = [
  ['geas-enterprise-controls', 370614250, ['controls']],
  ['digital-me-dispatcher-scheduler', 433709257, ['ruleset-attestation', 'dispatcher']],
];
const id = n => Number.isSafeInteger(n) && n > 0;
const valid = ok => { if (!ok) throw new Error('ASSURANCE_READ_REFUSED'); };
const sameRepo = repo => repo?.id === 1377237797 && repo.full_name === repository;
const scope = { executionAuthorized: false, publicationAuthorized: false, runtimeVerified: false };

// Only paths built below reach this private transport. No credentials, redirects,
// arbitrary URLs, log downloads, retries or workflow dispatch.
async function publicRead(path) {
  const response = await fetch('https://api.github.com' + path, {
    method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'GLORIFIER-read-only' },
  });
  valid(response.ok && response.body);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    valid(size <= 3_000_000);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function selectRuns(page, revision) {
  valid(Array.isArray(page.workflow_runs) && page.total_count === page.workflow_runs.length &&
    page.total_count <= 100);
  return workflows.map(([workflow, workflowId]) => {
    const path = '.github/workflows/' + workflow + '.yml';
    const matches = page.workflow_runs.filter(r => r.path === path || r.workflow_id === workflowId);
    valid(matches.length === 1);
    const [run] = matches;
    valid(run.path === path && run.workflow_id === workflowId && run.head_sha === revision &&
      run.head_branch === 'main' && run.event === 'push' && sameRepo(run.repository) &&
      sameRepo(run.head_repository) && id(run.id) && id(run.run_attempt));
    return { workflow, runId: run.id, attempt: run.run_attempt,
      succeeded: run.status === 'completed' && run.conclusion === 'success' };
  });
}

function selectJobs(page, run, names, revision) {
  valid(Array.isArray(page.jobs) && page.total_count === page.jobs.length && page.total_count <= 100);
  return names.map(name => {
    const matches = page.jobs.filter(j => j.name === name);
    valid(matches.length === 1);
    const [job] = matches;
    valid(id(job.id) && job.run_id === run.runId && job.run_attempt === run.attempt &&
      job.head_sha === revision && job.head_branch === 'main');
    const succeeded = job.status === 'completed' && job.conclusion === 'success' &&
      Array.isArray(job.steps) && job.steps.length > 0 &&
      job.steps.every(step => step.status === 'completed' && step.conclusion === 'success');
    return { name, jobId: job.id, succeeded };
  });
}

// Supply a trusted bounded read-only GitHub API adapter, e.g. githubReadApi.
// Never pass a token, target, callback or archive directory from observed data.
export async function observeAssuranceWorkflows({ api = publicRead, expectedRevision, directory }) {
  try {
    valid(typeof expectedRevision === 'string' && /^[a-f0-9]{40}$/.test(expectedRevision));
    const started = Date.now();
    async function signedHead() {
      const data = await api(root + '/commits/main');
      const v = data.commit?.verification;
      valid(data.sha === expectedRevision && v?.verified === true && v.reason === 'valid');
    }
    const runs = async () => selectRuns(await api(root + '/actions/runs?head_sha=' +
      expectedRevision + '&event=push&per_page=100'), expectedRevision);
    await signedHead();
    const selected = await runs();
    const observations = [];
    for (const [i, run] of selected.entries()) {
      const page = await api(root + '/actions/runs/' + run.runId + '/attempts/' + run.attempt +
        '/jobs?per_page=100');
      observations.push({ ...run, jobs: selectJobs(page, run, workflows[i][2], expectedRevision) });
    }
    valid(JSON.stringify(selected) === JSON.stringify(await runs()));
    await signedHead();
    const observedAtMs = Date.now();
    valid(observedAtMs >= started && observedAtMs - started <= 120_000);
    const ok = observations.every(r => r.succeeded && r.jobs.every(j => j.succeeded));
    const snapshot = { schema: 'glorifier-assurance-workflows/v1', repository,
      revision: expectedRevision, observedAtMs, observations };
    const sha256 = storeAssuranceEvidence(directory, Buffer.from(JSON.stringify(snapshot)));
    return { ...scope, status: ok ? 'JOBS_PASSED' : 'ATTENTION', sha256, snapshot };
  } catch {
    return { ...scope, status: 'UNAVAILABLE' };
  }
}
