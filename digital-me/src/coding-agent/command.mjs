import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {buildCodingMission} from '../coding-intake.mjs';
import {readJob} from './job.mjs';

// Turns the owner's command on the owner's own issue into a job. The existing intake decides who
// may give a command; the same command gets the same mission number in the ledger and here. The
// words of other people never become a job, because the repository is public.
const OWNER = 32674233, HOURS = 6;

export function jobFromCommand({env, event, now = Date.now}) {
  const mission = buildCodingMission(env, event);
  if (mission.status !== 'PROPOSAL_ONLY' || !['fix', 'plan', 'explain'].includes(mission.intent)) throw Error('There is no coding command from the owner here.');
  if (mission.target.kind !== 'issue') throw Error('A coding job starts from an issue, not from a pull request.');
  const {user, title, body} = event.issue;
  if (user?.id !== OWNER || user.type !== 'User') throw Error('A coding job starts from your own issue, because anyone can write in the others.');

  const options = {kind: mission.intent === 'fix' ? 'fix' : 'question', checks: []};
  const text = (body ?? '').replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?(?:-->|$)/g, '').split('\n').filter(line => {
    const option = /^(Kind|Check): *(.+?) *$/.exec(line);
    if (!option) return true;
    if (option[1] === 'Check') options.checks.push(option[2]);
    else if (mission.intent === 'fix') options.kind = option[2].toLowerCase();
    return false;
  }).join('\n').trim();
  const words = `${title}\n\n${text}`.trim();
  return readJob({
    id: `mission-coding-${createHash('sha256').update(`github:${mission.repository}:comment:${event.comment.id}`).digest('hex')}`,
    kind: options.kind, checks: options.kind === 'question' ? [] : options.checks, base: mission.sourceSnapshotSha, issue: mission.target.number,
    goal: mission.intent === 'plan' ? `Write a plan for this job, with the files to change and the tests to add. Do not do the job.\n\n${words}` : words,
    expiresAt: `${new Date(now() + HOURS * 3_600_000).toISOString().slice(0, 19)}Z`,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const job = jobFromCommand({env: process.env, event: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))});
    writeFileSync(process.argv[2], `${JSON.stringify(job)}\n`, {flag: 'wx'});
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
