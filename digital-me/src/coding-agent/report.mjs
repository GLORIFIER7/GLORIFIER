// Words about a job for people. What the model or the owner wrote is always quoted as plain text.
/** One plain line: no markup, and nothing that GitHub reads as a mention or an issue number. */
export function plainTitle(text) {
  return text.split('\n')[0].replace(/[`*_~<>[\]|\\@]/g, '').replace(/#(?=\d)/g, 'no. ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Change by the coding agent';
}
const quoted = text => `\`\`\`\`text\n${text.replace(/`{4,}/g, '```')}\n\`\`\`\``;
/** A file name or a check as code. Nothing in it can end the span, whatever signs it holds. */
function code(value) {
  const runs = value.match(/`+/g) ?? [], frame = '`'.repeat(Math.max(0, ...runs.map(run => run.length)) + 1);
  return runs.length ? `${frame} ${value} ${frame}` : `\`${value}\``;
}
const listed = checks => checks.map(check => `- ${code(check.name)}: ${check.outcome}`).join('\n');
const LOOK = 'In trials the checks missed some mistakes, mostly in what had to stay as it was. So look at the removed lines first, and at odd input.';
const box = on => on ? '[x]' : '[ ]';

export function describeChange({job, result, candidate}) {
  const verbs = file => file.before === null ? 'new' : file.after === null ? 'deleted' : 'changed';
  return `## Summary

GLORIFIER's coding agent made this change for a job that the owner gave${job.issue ? ` in issue ${job.issue}` : ''}. The job and the agent's own account of the change are quoted as plain text:

${quoted(job.goal)}

${quoted(result.summary)}

Files: ${candidate.files.map(file => `${code(file.path)} (${verbs(file)})`).join(', ')}.

## Scope

- ${box(job.kind === 'fix')} Bug fix
- ${box(job.kind === 'feature')} Feature
- ${box(job.kind === 'docs')} Documentation
- [ ] Security
- [ ] Infrastructure / deployment
- [ ] Governance / verification
- ${box(!['fix', 'feature', 'docs'].includes(job.kind))} Other

## Validation

The harness ran these checks on the finished change, in a sealed box without network:

${listed(result.checks)}

Nobody has reviewed the change yet, and the full CI has not run on it yet. ${LOOK}

## Security and governance

- [x] No owner-only file is touched, and no credential format is in the added lines (checked by the harness)
- [x] The commit is signed through the Digital Me app, and the pull request is a draft
- [x] No merge, deployment or spending is authorized by this pull request

## Operational impact

None before a merge. To undo it after a merge, revert this one commit.

## Evidence

- Base commit: ${candidate.base}
- Digest of the change: ${candidate.sha256}
- Digest of the journal: ${result.journalSha256}
- Model: ${result.model}, ${result.steps} steps, ${Math.round(result.seconds / 60)} minutes, ${result.tokens.written} tokens written, no cost
- Mission: ${job.id}
`;
}

/** The end of a run, for the page of that run. */
export function describeRun({job, result, change = ''}) {
  const states = {ready: 'The change is ready and waits for approval', answered: 'Answer', blocked: 'The job cannot be done here', stopped: 'The job stopped without a finished change'};
  const parts = [`## ${states[result.status]}`, quoted(job.goal)];
  if (result.reason) parts.push(quoted(result.reason));
  if (result.title) parts.push(`**${plainTitle(result.title)}**`, quoted(result.summary));
  if (result.checks.length) parts.push(listed(result.checks));
  if (result.status === 'ready') parts.push(LOOK);
  if (change) parts.push(`<details><summary>${result.status === 'ready' ? 'The change' : 'Unfinished work, not checked'}</summary>\n\n${quoted(change.slice(0, 200_000))}\n\n</details>`);
  parts.push(`${result.model}, ${result.steps} steps, ${Math.round(result.seconds / 60)} minutes, ${result.tokens.written} tokens written, no cost.`);
  return `${parts.join('\n\n')}\n`;
}
