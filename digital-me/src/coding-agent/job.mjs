// The form of an admitted coding job. Anything that does not fit is refused, so the agent never
// has to guess what it is allowed to do.
export const JOB_KINDS = ['fix', 'feature', 'refactor', 'test', 'docs', 'question'];
const CHECK = /^(?:npm run (?:lint|build|typecheck|test(?::[A-Za-z0-9_-]+)?|check(?::[A-Za-z0-9_-]+)?)|node (?:--import tsx\/esm )?--test(?: [A-Za-z0-9_][A-Za-z0-9_./@-]*)+|npx --no-install tsc --noEmit)$/;
const matches = pattern => value => typeof value === 'string' && pattern.test(value);
const printable = text => [...text].every(sign => sign === '\n' || sign === '\t' || sign === '\r' || sign >= ' ' && sign !== '\x7f');

// What each field has to be, in words, and the value of a field that is left out.
const RULES = {
  id: [matches(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/), 'id has to be a plain name'],
  kind: [value => JOB_KINDS.includes(value), `kind has to be one of ${JOB_KINDS.join(', ')}`],
  goal: [value => typeof value === 'string' && value.trim().length >= 10 && value.length <= 4_000 && printable(value), 'goal has to be plain text of 10 to 4000 characters'],
  checks: [value => Array.isArray(value) && value.length <= 3 && value.every(matches(CHECK)), 'checks may hold up to three test commands', []],
  expiresAt: [value => matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)(value) && !Number.isNaN(Date.parse(value)), 'expiresAt has to be a time such as 2027-01-02T12:00:00Z'],
  base: [value => value === null || matches(/^[0-9a-f]{40}$/)(value), 'base has to be a full commit id', null],
  issue: [value => value === null || Number.isSafeInteger(value) && value > 0, 'issue has to be a number', null],
};

export function readJob(value) {
  const refuse = what => { throw Error(`The coding job is not valid: ${what}.`); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse('it has to be an object');
  const extra = Object.keys(value).find(key => !Object.hasOwn(RULES, key));
  if (extra) refuse(`${extra} is not a part of a job`);
  const job = {};
  for (const [field, [fits, words, missing]] of Object.entries(RULES)) {
    job[field] = value[field] ?? missing;
    if (!fits(job[field])) refuse(words);
  }
  return {...job, goal: job.goal.trim(), checks: [...job.checks]};
}
