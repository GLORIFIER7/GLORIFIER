import {appendFileSync, readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {verifyCodingTarget} from '../coding-target.mjs';
import {jobFromCommand} from './command.mjs';

// The permission to do one coding job. Being admitted to the mission ledger is not one: that row
// says so itself. A permission is given in a job of its own, before the model exists, and only when
// the ledger has admitted this very command in this run and GitHub still shows the command of the
// owner unchanged on an open issue and on a signed main. The governed tool gate asks for it before
// every single tool call. Who wants to take it back while the agent works cancels the run.
export const PRINCIPAL = 'agent:glorifier-coder';
const HOURS = 12; // A job can wait for the one before it, and then work for five hours.

const grantFor = (job, {grantId, now}) => ({
  grantId, principal: PRINCIPAL, missionId: job.id, base: job.base,
  expiresAt: `${new Date(now() + HOURS * 3_600_000).toISOString().slice(0, 19)}Z`, revoked: false, evidence: 'VERIFIED', zeroCost: true,
});

export async function issueGrant({env, event, mission, token, now = Date.now, fetcher}) {
  const job = jobFromCommand({env, event});
  if (mission !== job.id) throw Error('The mission ledger has not admitted this command in this run.');
  const target = await verifyCodingTarget({env, event, token, fetcher});
  if (target.status !== 'TARGET_VERIFIED' || target.sourceSnapshotSha !== job.base) throw Error('GitHub does not show this command any more.');
  return grantFor(job, {grantId: target.id, now});
}

/** The permission of a person who starts the agent in a terminal on their own machine: it is for that one job in a second checkout, and Ctrl+C takes it back. */
export const grantLocally = (job, now = Date.now) => grantFor(job, {grantId: `terminal:${job.id}`, now});

/** The permission in the form that the gate checks, for one call on one commit, or null. */
export function grantForCall(grant, {tool, target, base}) {
  if (!grant || grant.base !== base) return null;
  const {grantId, principal, missionId, expiresAt, revoked, evidence, zeroCost} = grant;
  return {grantId, principal, missionId, tool, target, expiresAt, revoked, evidence, zeroCost, humanApproved: false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {env} = process, grant = await issueGrant({env, event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')), mission: env.ADMITTED_MISSION, token: env.GITHUB_TOKEN});
    appendFileSync(env.GITHUB_OUTPUT, `grant=${JSON.stringify(grant)}\n`);
    process.stdout.write(`${JSON.stringify({status: 'EXECUTION_GRANTED', ...grant})}\n`);
  } catch (error) {
    process.stderr.write(`No permission to run: ${error.message}\n`);
    process.exitCode = 1;
  }
}
