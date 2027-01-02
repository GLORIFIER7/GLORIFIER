// The form of an admitted coding job. Anything that does not fit is refused, so the agent never
// has to guess what it is allowed to do.
export const JOB_KINDS = ['fix', 'feature', 'refactor', 'test', 'docs', 'question'];
const CHECK = /^(?:npm run (?:lint|build|typecheck|test(?::[A-Za-z0-9_-]+)?|check(?::[A-Za-z0-9_-]+)?)|node (?:--import tsx\/esm )?--test(?: [A-Za-z0-9_][A-Za-z0-9_./@-]*)+|npx --no-install tsc --noEmit)$/;
const FIELDS = ['id', 'kind', 'goal', 'checks', 'expiresAt', 'base', 'issue'];

export function readJob(value) {
  const refuse = what => { throw Error(`The coding job is not valid: ${what}.`); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse('it has to be an object');
  const extra = Object.keys(value).find(key => !FIELDS.includes(key));
  if (extra) refuse(`${extra} is not a part of a job`);
  const {id, kind, goal, checks = [], expiresAt, base = null, issue = null} = value;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(id)) refuse('id');
  if (!JOB_KINDS.includes(kind)) refuse(`kind has to be one of ${JOB_KINDS.join(', ')}`);
  if (typeof goal !== 'string' || goal.trim().length < 10 || goal.length > 4_000 || /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(goal)) refuse('goal has to be plain text of 10 to 4000 characters');
  if (!Array.isArray(checks) || checks.length > 3 || !checks.every(check => typeof check === 'string' && CHECK.test(check))) refuse('checks may hold up to three test commands');
  if (typeof expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) refuse('expiresAt');
  if (base !== null && !/^[0-9a-f]{40}$/.test(base)) refuse('base has to be a full commit id');
  if (issue !== null && !(Number.isSafeInteger(issue) && issue > 0)) refuse('issue has to be a number');
  return {id, kind, goal: goal.trim(), checks: [...checks], expiresAt, base, issue};
}
